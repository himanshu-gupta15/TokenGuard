import { z } from 'zod';
import type { ProviderName } from '../db/store.js';
import type { TimeoutPhase } from '../reliability/timeouts.js';
import type { ChatRequest } from '../validation/chatRequest.js';

/**
 * One concrete place to send a request: provider + upstream model + credentials.
 * Adapters are stateless and get the target per call, so Phase 2 can try an ordered list of
 * targets (fallback chain) without changing adapters.
 */
export interface ProviderTarget {
  provider: ProviderName;
  /** Public model id the client asked for (or was routed to). */
  modelId: string;
  upstreamModel: string;
  baseUrl: string;
  /** Decrypted provider key. Lives only in memory for this call; never logged. */
  apiKey: string;
  /**
   * Circuit breaker key: provider + which credential ("mock:global" or "mock:tenant:<id>").
   * A tenant's own key failing (e.g. its own rate limit) must not open the circuit for others.
   */
  circuitKey: string;
}

/** Minimal shape every chat completion must have; anything less is a malformed response. */
export const chatCompletionSchema = z.looseObject({
  id: z.string(),
  object: z.string().optional(),
  created: z.number(),
  model: z.string(),
  choices: z
    .array(
      z.looseObject({
        index: z.number(),
        message: z.looseObject({
          role: z.string(),
          content: z.string().nullable().optional(),
          tool_calls: z.array(z.looseObject({})).optional(),
        }),
        finish_reason: z.string().nullable(),
      }),
    )
    .min(1),
  usage: z
    .looseObject({ prompt_tokens: z.number(), completion_tokens: z.number(), total_tokens: z.number() })
    .optional(),
});
export type ChatCompletion = z.infer<typeof chatCompletionSchema>;

export interface ChatResult {
  body: ChatCompletion;
  /** Request params the provider cannot express and that were left out (names only). */
  droppedParams: string[];
}

/** Minimal shape of an OpenAI chat.completion.chunk; other fields pass through untouched. */
export const chatChunkSchema = z.looseObject({
  choices: z.array(
    z.looseObject({
      index: z.number().optional(),
      delta: z
        .looseObject({
          content: z.string().nullable().optional(),
          refusal: z.string().nullable().optional(),
          tool_calls: z.array(z.looseObject({ function: z.looseObject({ arguments: z.string().optional() }).optional() })).optional(),
        })
        .optional(),
      finish_reason: z.string().nullable().optional(),
    }),
  ),
  usage: z
    .looseObject({ prompt_tokens: z.number(), completion_tokens: z.number(), total_tokens: z.number().optional() })
    .nullable()
    .optional(),
});
export type ChatChunk = z.infer<typeof chatChunkSchema>;

export interface ChatStream {
  droppedParams: string[];
  /**
   * OpenAI-format chunks, ending after the provider's end marker. Iteration throws a
   * ProviderError on any failure (including a stream that ends early). Call `return()` to stop
   * early; that releases the upstream connection.
   */
  chunks: AsyncGenerator<ChatChunk, void, undefined>;
}

/**
 * Adapters are stateless and get the target per call, so one adapter serves every route of a
 * fallback chain. `stream()` resolves once the provider accepted the request (2xx); errors
 * before that (HTTP status, network) reject it, so they can still be retried or fall back.
 */
export interface ProviderAdapter {
  chat(request: ChatRequest, target: ProviderTarget, signal: AbortSignal): Promise<ChatResult>;
  stream(request: ChatRequest, target: ProviderTarget, signal: AbortSignal): Promise<ChatStream>;
}

export type ProviderErrorKind = 'http' | 'network' | 'timeout' | 'malformed' | 'aborted';

/** A failed provider call. Messages never include credentials. */
export class ProviderError extends Error {
  constructor(
    public readonly provider: ProviderName,
    public readonly kind: ProviderErrorKind,
    message: string,
    public readonly status?: number,
    /** Seconds, from the provider's Retry-After header. */
    public readonly retryAfter?: number,
    /** The provider's own error message, for 4xx responses the client caused. */
    public readonly upstreamMessage?: string,
    /** For timeouts: which of the gateway's timeouts fired. */
    public readonly timeoutPhase?: TimeoutPhase,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
