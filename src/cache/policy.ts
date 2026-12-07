/**
 * What may be cached, and under which keys.
 *
 * - Exact key: SHA-256 of canonical JSON of {tenant, model, messages, every param that can change
 *   the answer}. Params that only change delivery (stream, stream_options, user, metadata, store)
 *   are left out, so a streamed and a non-streamed request share an entry. Unknown params are
 *   kept: if the gateway does not know a param, it cannot know it is harmless.
 * - Namespace (semantic cache): SHA-256 of {model, system prompts, the same params}. A different
 *   system prompt or different params is a different cache space.
 * - Embedded text: the last user message plus a short window of earlier messages, so a
 *   follow-up like "and in Python?" is matched with its context, not on its own.
 */
import { createHash } from 'node:crypto';
import type { ChatMessage, ChatRequest } from '../validation/chatRequest.js';

export type BypassReason =
  | 'disabled'
  | 'client_skip'
  | 'temperature'
  | 'n'
  | 'tools'
  | 'images'
  | 'non_text_content'
  | 'seed'
  | 'logprobs';

export interface CachePolicyOptions {
  enabled: boolean;
  maxTemperature: number;
}

/** Params that change how the answer is delivered, not what it says. */
const DELIVERY_PARAMS = new Set(['stream', 'stream_options', 'user', 'metadata', 'store', 'messages', 'model']);

/** Returns why the request must not use the cache, or null if it may. */
export function bypassReason(request: ChatRequest, headers: Record<string, string | string[] | undefined>, options: CachePolicyOptions): BypassReason | null {
  if (!options.enabled) return 'disabled';
  const skip = headers['x-tokenguard-cache'];
  if (typeof skip === 'string' && skip.trim().toLowerCase() === 'skip') return 'client_skip';
  const cacheControl = headers['cache-control'];
  if (typeof cacheControl === 'string' && /\bno-(cache|store)\b/i.test(cacheControl)) return 'client_skip';
  if (request.temperature !== undefined && request.temperature > options.maxTemperature) return 'temperature';
  if ((request.n ?? 1) > 1) return 'n';
  const raw = request as Record<string, unknown>;
  if ((request.tools?.length ?? 0) > 0 || request.tool_choice !== undefined || raw.functions !== undefined || raw.function_call !== undefined) {
    return 'tools';
  }
  for (const m of request.messages) {
    if (m.role === 'tool' || (m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0)) return 'tools';
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part.type === 'image_url') return 'images';
        if (part.type !== 'text' && part.type !== 'refusal') return 'non_text_content';
      }
    }
  }
  if (request.seed !== undefined) return 'seed';
  if (request.logprobs === true || request.top_logprobs !== undefined) return 'logprobs';
  return null;
}

/** JSON with sorted object keys, so equal values always serialize the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Text of a message: a string, or its text parts joined. Line endings normalized. */
export function messageText(message: ChatMessage): string {
  const content: unknown = message.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((p: { text?: unknown; refusal?: unknown }) => (typeof p.text === 'string' ? p.text : typeof p.refusal === 'string' ? p.refusal : ''))
      .join('\n');
  }
  return text.replace(/\r\n?/g, '\n');
}

function answerParams(request: ChatRequest): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) if (!DELIVERY_PARAMS.has(key)) params[key] = value;
  return params;
}

const normalizedMessages = (request: ChatRequest) =>
  request.messages.map((m) => ({ role: m.role, name: 'name' in m ? m.name : undefined, content: messageText(m) }));

export function exactKey(tenantId: string, modelId: string, request: ChatRequest): string {
  return sha256(canonicalJson({ v: 1, tenant: tenantId, model: modelId, messages: normalizedMessages(request), params: answerParams(request) }));
}

export function cacheNamespace(modelId: string, request: ChatRequest): string {
  const system = request.messages.filter((m) => m.role === 'system' || m.role === 'developer').map(messageText);
  return sha256(canonicalJson({ v: 1, model: modelId, system, params: answerParams(request) }));
}

const MAX_MESSAGE_CHARS = 2_000;

/** Last user message plus up to `contextMessages` earlier user/assistant messages. */
export function embeddingText(request: ChatRequest, contextMessages: number): string | null {
  const turns = request.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  let last = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]?.role === 'user') {
      last = i;
      break;
    }
  }
  if (last < 0) return null;
  const window = turns.slice(Math.max(0, last - contextMessages), last + 1);
  const text = window.map((m) => `${m.role}: ${messageText(m).trim().slice(0, MAX_MESSAGE_CHARS)}`).join('\n');
  return text.trim().length > 0 ? text : null;
}
