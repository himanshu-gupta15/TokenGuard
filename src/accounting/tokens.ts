/**
 * Token estimates with the o200k_base tokenizer (gpt-tokenizer). Providers use different
 * tokenizers, so these are estimates: good for context-window checks and for usage when a
 * provider reports none (marked usage_estimated). Phase 3 uses them for limit checks.
 */
import { countTokens } from 'gpt-tokenizer';
import type { ChatRequest } from '../validation/chatRequest.js';

/** OpenAI's per-message framing overhead (role markers etc.). */
const PER_MESSAGE = 3;
const PER_REPLY = 3;
/** Flat estimate per image part; real cost depends on size and detail. */
const PER_IMAGE = 85;

export function countTextTokens(text: string): number {
  return text.length === 0 ? 0 : countTokens(text);
}

function contentTokens(content: unknown): number {
  if (typeof content === 'string') return countTextTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content as { type?: string; text?: unknown; refusal?: unknown }[]) {
    if (typeof part.text === 'string') total += countTextTokens(part.text);
    else if (typeof part.refusal === 'string') total += countTextTokens(part.refusal);
    else if (part.type === 'image_url') total += PER_IMAGE;
  }
  return total;
}

/** Estimated prompt tokens: messages, tool calls, tool definitions and response schema. */
export function estimatePromptTokens(request: ChatRequest): number {
  let total = PER_REPLY;
  for (const message of request.messages) {
    total += PER_MESSAGE + contentTokens(message.content);
    if (message.role === 'assistant' && message.tool_calls) {
      for (const call of message.tool_calls) total += countTextTokens(call.function.name) + countTextTokens(call.function.arguments);
    }
  }
  if (request.tools && request.tools.length > 0) total += countTextTokens(JSON.stringify(request.tools));
  if (request.response_format?.type === 'json_schema') total += countTextTokens(JSON.stringify(request.response_format));
  return total;
}
