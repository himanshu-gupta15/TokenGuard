/**
 * Stream transformers for upstream responses: bytes -> SSE events -> OpenAI chunks.
 * Every failure surfaces as a ProviderError, including a stream that just stops early.
 */
import type { ProviderName } from '../db/store.js';
import { toProviderError } from '../providers/http.js';
import { chatChunkSchema, ProviderError, type ChatChunk } from '../providers/types.js';
import { SseParser, type SseEvent } from './sseParser.js';

/** Parses an upstream body into SSE events. Network failures become ProviderErrors. */
export async function* sseEvents(provider: ProviderName, body: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<SseEvent> {
  const parser = new SseParser();
  try {
    for await (const chunk of body) {
      yield* parser.push(typeof chunk === 'string' ? chunk : (chunk as Uint8Array));
    }
    yield* parser.end();
  } catch (err) {
    throw toProviderError(provider, err, signal, 'connection to provider dropped mid-stream');
  }
}

/** Throws the error an upstream reported inside the stream (`data: {"error": {...}}`). */
export function throwIfStreamError(provider: ProviderName, json: unknown): void {
  const error = (json as { error?: unknown } | null)?.error;
  if (error === undefined || error === null) return;
  const detail = typeof error === 'object' ? (error as { message?: unknown; code?: unknown; status?: unknown }) : { message: error };
  const status = typeof detail.code === 'number' ? detail.code : typeof detail.status === 'number' ? detail.status : 502;
  throw new ProviderError(
    provider,
    'http',
    `provider reported an error mid-stream (HTTP ${status})`,
    status,
    undefined,
    typeof detail.message === 'string' ? detail.message : undefined,
  );
}

export function parseJsonEvent(provider: ProviderName, data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    throw new ProviderError(provider, 'malformed', 'provider sent a stream event that is not valid JSON', 200);
  }
}

/** OpenAI-compatible stream: `data: {chunk}` events ending with `data: [DONE]`. */
export async function* openAIChunks(provider: ProviderName, body: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<ChatChunk, void, undefined> {
  let sawDone = false;
  let sawFinish = false;
  for await (const event of sseEvents(provider, body, signal)) {
    if (event.data.trim() === '[DONE]') {
      sawDone = true;
      break;
    }
    const json = parseJsonEvent(provider, event.data);
    throwIfStreamError(provider, json);
    const parsed = chatChunkSchema.safeParse(json);
    if (!parsed.success) throw new ProviderError(provider, 'malformed', 'provider sent an invalid stream chunk', 200);
    if (parsed.data.choices.some((c) => c.finish_reason)) sawFinish = true;
    yield parsed.data;
  }
  // A stream that stops without [DONE] and without a finish_reason was cut off.
  if (!sawDone && !sawFinish) throw new ProviderError(provider, 'network', 'stream ended before the response was complete');
}

/** Text generated in a chunk (content, refusal and tool-call arguments), for token estimates. */
export function chunkText(chunk: ChatChunk): string {
  let text = '';
  for (const choice of chunk.choices) {
    const delta = choice.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string') text += delta.content;
    if (typeof delta.refusal === 'string') text += delta.refusal;
    for (const call of delta.tool_calls ?? []) text += call.function?.arguments ?? '';
  }
  return text;
}
