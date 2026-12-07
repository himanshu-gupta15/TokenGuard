/** Turns a cached answer back into an OpenAI chat.completion or a stream of chunks. */
import { randomUUID } from 'node:crypto';
import type { ChatChunk, ChatCompletion } from '../providers/types.js';
import type { CacheEntry } from './exactCache.js';

const newId = () => `chatcmpl-cache-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
const usageOf = (e: CacheEntry) => ({ prompt_tokens: e.promptTokens, completion_tokens: e.completionTokens, total_tokens: e.promptTokens + e.completionTokens });

export function completionFromCache(entry: CacheEntry, now = Date.now()): ChatCompletion {
  return {
    id: newId(),
    object: 'chat.completion',
    created: Math.floor(now / 1000),
    model: entry.model,
    choices: [{ index: 0, message: { role: 'assistant', content: entry.content, refusal: null }, finish_reason: 'stop', logprobs: null }],
    usage: usageOf(entry),
  };
}

/** Splits text into pieces of a few words, keeping every character (whitespace included). */
export function splitForReplay(text: string, wordsPerChunk = 4): string[] {
  const tokens = text.match(/\s*\S+/g) ?? [];
  const trailing = text.slice(tokens.join('').length);
  const pieces: string[] = [];
  for (let i = 0; i < tokens.length; i += wordsPerChunk) pieces.push(tokens.slice(i, i + wordsPerChunk).join(''));
  if (trailing) pieces.push(trailing);
  return pieces;
}

/** role chunk, content chunks, finish chunk, and the usage chunk if the client asked for it. */
export function chunksFromCache(entry: CacheEntry, includeUsage: boolean, now = Date.now()): ChatChunk[] {
  const base = { id: newId(), object: 'chat.completion.chunk', created: Math.floor(now / 1000), model: entry.model };
  const chunks: ChatChunk[] = [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }];
  for (const piece of splitForReplay(entry.content)) chunks.push({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
  chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  if (includeUsage) chunks.push({ ...base, choices: [], usage: usageOf(entry) });
  return chunks;
}
