/**
 * Gemini adapter: translates OpenAI chat requests to Gemini generateContent and back.
 * Params Gemini cannot express are left out and reported in droppedParams (names only).
 */
import { randomUUID } from 'node:crypto';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { parseJsonEvent, sseEvents, throwIfStreamError } from '../streaming/upstream.js';
import type { ChatMessage, ChatRequest } from '../validation/chatRequest.js';
import { postJson, send } from './http.js';
import {
  ProviderError,
  type ChatChunk,
  type ChatCompletion,
  type ChatResult,
  type ChatStream,
  type ProviderAdapter,
  type ProviderTarget,
} from './types.js';

/** Request fields the translation understands. Everything else is dropped. */
const TRANSLATED = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'n',
  'seed',
  'response_format',
  'tools',
  'tool_choice',
  'presence_penalty',
  'frequency_penalty',
]);

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiRequest {
  contents: GeminiContent[];
  systemInstruction?: { parts: { text: string }[] };
  generationConfig?: Record<string, unknown>;
  tools?: { functionDeclarations: Record<string, unknown>[] }[];
  toolConfig?: { functionCallingConfig: { mode: 'AUTO' | 'ANY' | 'NONE'; allowedFunctionNames?: string[] } };
}

const badRequest = (message: string, param: string) =>
  new ApiError(400, message, 'invalid_request_error', 'unsupported_for_provider', param);

const DATA_URL = /^data:([^;,]+);base64,(.+)$/s;

function textOf(content: string | { type: string; text?: string; refusal?: string }[] | null | undefined): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  return content.map((p) => p.text ?? p.refusal ?? '').join('');
}

function userParts(message: Extract<ChatMessage, { role: 'user' }>, i: number): GeminiPart[] {
  if (typeof message.content === 'string') return [{ text: message.content }];
  return message.content.map((part, j): GeminiPart => {
    const param = `messages[${i}].content[${j}]`;
    switch (part.type) {
      case 'text':
        return { text: part.text };
      case 'image_url': {
        const match = DATA_URL.exec(part.image_url.url);
        if (!match?.[1] || !match[2]) {
          throw badRequest('Gemini models accept images only as base64 data URLs (data:image/...;base64,...).', `${param}.image_url.url`);
        }
        return { inlineData: { mimeType: match[1], data: match[2] } };
      }
      case 'input_audio':
        return { inlineData: { mimeType: `audio/${part.input_audio.format}`, data: part.input_audio.data } };
      case 'file': {
        const fileData = (part.file as { file_data?: unknown }).file_data;
        const match = typeof fileData === 'string' ? DATA_URL.exec(fileData) : null;
        if (!match?.[1] || !match[2]) throw badRequest('Gemini models accept files only as base64 data URLs in file_data.', `${param}.file`);
        return { inlineData: { mimeType: match[1], data: match[2] } };
      }
    }
  });
}

function parseArgs(raw: string, param: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw || '{}');
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // handled below
  }
  throw badRequest('Tool call arguments must be a JSON object.', param);
}

function toolResponse(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    return { result: value };
  } catch {
    return { result: text };
  }
}

/** Translates an OpenAI chat request. Throws a 400 ApiError for inputs Gemini cannot take. */
export function toGeminiRequest(req: ChatRequest): { body: GeminiRequest; droppedParams: string[] } {
  const system: string[] = [];
  const contents: GeminiContent[] = [];
  const toolNames = new Map<string, string>();

  const push = (role: GeminiContent['role'], parts: GeminiPart[]) => {
    if (parts.length === 0) return;
    const last = contents.at(-1);
    // Gemini expects alternating turns; merge consecutive messages from the same side.
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  req.messages.forEach((message, i) => {
    switch (message.role) {
      case 'system':
      case 'developer':
        system.push(textOf(message.content));
        break;
      case 'user':
        push('user', userParts(message, i));
        break;
      case 'assistant': {
        const parts: GeminiPart[] = [];
        const text = textOf(message.content);
        if (text) parts.push({ text });
        message.tool_calls?.forEach((call, j) => {
          toolNames.set(call.id, call.function.name);
          parts.push({
            functionCall: {
              name: call.function.name,
              args: parseArgs(call.function.arguments, `messages[${i}].tool_calls[${j}].function.arguments`),
            },
          });
        });
        push('model', parts);
        break;
      }
      case 'tool': {
        const name = toolNames.get(message.tool_call_id);
        if (!name) throw badRequest('tool_call_id does not match any earlier assistant tool call.', `messages[${i}].tool_call_id`);
        push('user', [{ functionResponse: { name, response: toolResponse(textOf(message.content)) } }]);
        break;
      }
    }
  });

  if (contents.length === 0) {
    throw badRequest('Gemini models need at least one user or assistant message.', 'messages');
  }

  const generationConfig: Record<string, unknown> = {};
  const set = (key: string, value: unknown) => {
    if (value !== undefined && value !== null) generationConfig[key] = value;
  };
  set('temperature', req.temperature);
  set('topP', req.top_p);
  set('maxOutputTokens', req.max_completion_tokens ?? req.max_tokens);
  set('stopSequences', typeof req.stop === 'string' ? [req.stop] : req.stop);
  set('candidateCount', req.n);
  set('seed', req.seed);
  set('presencePenalty', req.presence_penalty);
  set('frequencyPenalty', req.frequency_penalty);
  if (req.response_format?.type === 'json_object') set('responseMimeType', 'application/json');
  if (req.response_format?.type === 'json_schema') {
    set('responseMimeType', 'application/json');
    set('responseJsonSchema', (req.response_format.json_schema as { schema?: unknown }).schema);
  }

  const body: GeminiRequest = { contents };
  if (system.length > 0) body.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
  if (req.tools && req.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => ({
          name: t.function.name,
          ...(t.function.description ? { description: t.function.description } : {}),
          ...(t.function.parameters ? { parametersJsonSchema: t.function.parameters } : {}),
        })),
      },
    ];
  }
  if (req.tool_choice !== undefined) {
    const choice = req.tool_choice;
    body.toolConfig =
      typeof choice === 'string'
        ? { functionCallingConfig: { mode: choice === 'none' ? 'NONE' : choice === 'required' ? 'ANY' : 'AUTO' } }
        : { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.function.name] } };
  }

  const droppedParams = Object.keys(req)
    .filter((key) => !TRANSLATED.has(key) && (req as Record<string, unknown>)[key] !== undefined)
    .sort();
  return { body, droppedParams };
}

const geminiResponseSchema = z.looseObject({
  candidates: z
    .array(
      z.looseObject({
        index: z.number().optional(),
        content: z
          .looseObject({
            parts: z
              .array(
                z.looseObject({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                  functionCall: z.looseObject({ name: z.string(), args: z.record(z.string(), z.unknown()).optional() }).optional(),
                }),
              )
              .optional(),
          })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.looseObject({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z
    .looseObject({
      promptTokenCount: z.number().optional(),
      candidatesTokenCount: z.number().optional(),
      thoughtsTokenCount: z.number().optional(),
      totalTokenCount: z.number().optional(),
    })
    .optional(),
  modelVersion: z.string().optional(),
});

const FILTERED = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY']);

export function mapFinishReason(reason: string | undefined, hasToolCalls: boolean): string {
  if (hasToolCalls) return 'tool_calls';
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason && FILTERED.has(reason)) return 'content_filter';
  return 'stop';
}

/** Translates a Gemini response into an OpenAI chat.completion. Returns null if malformed. */
export function fromGeminiResponse(json: unknown, model: string): ChatCompletion | null {
  const parsed = geminiResponseSchema.safeParse(json);
  if (!parsed.success) return null;
  const { candidates, promptFeedback, usageMetadata } = parsed.data;

  let choices: ChatCompletion['choices'];
  if (candidates && candidates.length > 0) {
    choices = candidates.map((candidate, i) => {
      const parts = (candidate.content?.parts ?? []).filter((p) => !p.thought);
      const text = parts.map((p) => p.text ?? '').join('');
      const toolCalls = parts
        .filter((p) => p.functionCall)
        .map((p) => ({
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          type: 'function' as const,
          function: { name: p.functionCall!.name, arguments: JSON.stringify(p.functionCall!.args ?? {}) },
        }));
      return {
        index: candidate.index ?? i,
        message: {
          role: 'assistant',
          content: text || (toolCalls.length > 0 ? null : ''),
          refusal: null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        logprobs: null,
        finish_reason: mapFinishReason(candidate.finishReason, toolCalls.length > 0),
      };
    });
  } else if (promptFeedback?.blockReason) {
    // The prompt itself was blocked: report it the way OpenAI reports filtered output.
    choices = [{ index: 0, message: { role: 'assistant', content: null, refusal: null }, logprobs: null, finish_reason: 'content_filter' }];
  } else {
    return null;
  }

  const prompt = usageMetadata?.promptTokenCount ?? 0;
  const completion = (usageMetadata?.candidatesTokenCount ?? 0) + (usageMetadata?.thoughtsTokenCount ?? 0);
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: parsed.data.modelVersion ?? model,
    choices,
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: usageMetadata?.totalTokenCount ?? prompt + completion },
  };
}

const toolCallId = () => `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

/**
 * Turns Gemini streamGenerateContent events into OpenAI chat.completion.chunk objects:
 * the first chunk per choice carries the role, text and function calls become deltas, and
 * finishReason becomes a final chunk with the mapped finish_reason. Usage comes last.
 */
export class GeminiStreamTranslator {
  private readonly id = `chatcmpl-${randomUUID()}`;
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly started = new Set<number>();
  private readonly toolCalls = new Map<number, number>();
  private usage: ChatChunk['usage'] = undefined;
  /** True once the provider said the answer is complete (finishReason or a blocked prompt). */
  finished = false;

  constructor(private model: string) {}

  /** Returns the chunks for one Gemini event, or null if the event is malformed. */
  push(json: unknown): ChatChunk[] | null {
    const parsed = geminiResponseSchema.safeParse(json);
    if (!parsed.success) return null;
    const { candidates, promptFeedback, usageMetadata, modelVersion } = parsed.data;
    if (modelVersion) this.model = modelVersion;
    if (usageMetadata) {
      const prompt = usageMetadata.promptTokenCount ?? 0;
      const completion = (usageMetadata.candidatesTokenCount ?? 0) + (usageMetadata.thoughtsTokenCount ?? 0);
      this.usage = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: usageMetadata.totalTokenCount ?? prompt + completion };
    }

    const chunks: ChatChunk[] = [];
    if ((!candidates || candidates.length === 0) && promptFeedback?.blockReason) {
      chunks.push(this.chunk([{ index: 0, delta: { role: 'assistant', content: null }, logprobs: null, finish_reason: 'content_filter' }]));
      this.finished = true;
      return chunks;
    }

    (candidates ?? []).forEach((candidate, i) => {
      const index = candidate.index ?? i;
      const parts = (candidate.content?.parts ?? []).filter((p) => !p.thought);
      const text = parts.map((p) => p.text ?? '').join('');
      const calls = parts
        .filter((p) => p.functionCall)
        .map((p) => {
          const n = this.toolCalls.get(index) ?? 0;
          this.toolCalls.set(index, n + 1);
          return {
            index: n,
            id: toolCallId(),
            type: 'function',
            function: { name: p.functionCall!.name, arguments: JSON.stringify(p.functionCall!.args ?? {}) },
          };
        });
      const first = !this.started.has(index);
      if (first || text || calls.length > 0) {
        this.started.add(index);
        const delta: Record<string, unknown> = first ? { role: 'assistant', content: text } : { content: text };
        if (calls.length > 0) delta.tool_calls = calls;
        chunks.push(this.chunk([{ index, delta, logprobs: null, finish_reason: null }]));
      }
      if (candidate.finishReason) {
        const reason = mapFinishReason(candidate.finishReason, (this.toolCalls.get(index) ?? 0) > 0);
        chunks.push(this.chunk([{ index, delta: {}, logprobs: null, finish_reason: reason }]));
        this.finished = true;
      }
    });
    return chunks;
  }

  usageChunk(): ChatChunk | null {
    return this.usage ? { ...this.chunk([]), usage: this.usage } : null;
  }

  private chunk(choices: ChatChunk['choices']): ChatChunk {
    return { id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices };
  }
}

async function* geminiChunks(target: ProviderTarget, body: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<ChatChunk, void, undefined> {
  const translator = new GeminiStreamTranslator(target.upstreamModel);
  for await (const event of sseEvents(target.provider, body, signal)) {
    const json = parseJsonEvent(target.provider, event.data);
    throwIfStreamError(target.provider, json);
    const chunks = translator.push(json);
    if (!chunks) throw new ProviderError(target.provider, 'malformed', 'Gemini sent an invalid stream event', 200);
    yield* chunks;
  }
  // Gemini ends the stream by closing it; without a finishReason the answer was cut off.
  if (!translator.finished) throw new ProviderError(target.provider, 'network', 'stream ended before the response was complete');
  const usage = translator.usageChunk();
  if (usage) yield usage;
}

export function createGeminiAdapter(dispatcher: Dispatcher): ProviderAdapter {
  const url = (target: ProviderTarget, method: string) =>
    `${target.baseUrl.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(target.upstreamModel)}:${method}`;
  return {
    async chat(request: ChatRequest, target: ProviderTarget, signal: AbortSignal): Promise<ChatResult> {
      const { body, droppedParams } = toGeminiRequest(request);
      const json = await postJson({
        provider: target.provider,
        url: url(target, 'generateContent'),
        headers: { 'x-goog-api-key': target.apiKey },
        body,
        signal,
        dispatcher,
      });
      const completion = fromGeminiResponse(json, target.upstreamModel);
      if (!completion) throw new ProviderError(target.provider, 'malformed', 'Gemini response has no candidates', 200);
      return { body: completion, droppedParams };
    },

    async stream(request: ChatRequest, target: ProviderTarget, signal: AbortSignal): Promise<ChatStream> {
      const { body, droppedParams } = toGeminiRequest(request);
      const res = await send({
        provider: target.provider,
        url: `${url(target, 'streamGenerateContent')}?alt=sse`,
        headers: { 'x-goog-api-key': target.apiKey },
        body,
        signal,
        dispatcher,
        accept: 'text/event-stream',
      });
      return { droppedParams, chunks: geminiChunks(target, res.body, signal) };
    },
  };
}
