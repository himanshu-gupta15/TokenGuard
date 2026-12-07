/**
 * Embeddings for the semantic cache. Uses the provider's gateway-wide credential (a tenant's own
 * key is never used for gateway infrastructure). Callers bound every call with a timeout and
 * treat any failure as a cache miss.
 */
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import type { ModelRoute, ProviderName } from '../db/store.js';
import { postJson } from '../providers/http.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { ProviderError } from '../providers/types.js';

export type EmbeddingProvider = 'openai' | 'gemini' | 'mock';

export interface Embedder {
  readonly model: string;
  embed(text: string, signal: AbortSignal): Promise<number[]>;
}

export const DEFAULT_EMBEDDING_MODELS: Record<EmbeddingProvider, string> = {
  openai: 'text-embedding-3-small',
  gemini: 'text-embedding-004',
  mock: 'mock-embed',
};

const vector = z.array(z.number()).min(1);
const openAiResponse = z.object({ data: z.array(z.object({ embedding: vector })).min(1) });
const geminiResponse = z.object({ embedding: z.object({ values: vector }) });

/** A tenant id that matches no tenant credential, so resolveTarget picks the gateway-wide key. */
const GATEWAY_WIDE = '';

export class ProviderEmbedder implements Embedder {
  constructor(
    private readonly provider: EmbeddingProvider,
    readonly model: string,
    private readonly registry: ProviderRegistry,
    private readonly dispatcher: Dispatcher,
  ) {}

  async embed(text: string, signal: AbortSignal): Promise<number[]> {
    const route: ModelRoute = {
      provider: this.provider satisfies ProviderName,
      upstreamModel: this.model,
      contextWindow: 8192,
      maxOutputTokens: null,
      supportsTools: false,
      supportsVision: false,
      supportsJsonMode: false,
    };
    const target = await this.registry.resolveTarget('(embeddings)', route, GATEWAY_WIDE);
    const base = target.baseUrl.replace(/\/+$/, '');
    if (this.provider === 'gemini') {
      const body = await postJson({
        provider: 'gemini',
        url: `${base}/v1beta/models/${encodeURIComponent(this.model)}:embedContent`,
        headers: { 'x-goog-api-key': target.apiKey },
        body: { content: { parts: [{ text }] } },
        signal,
        dispatcher: this.dispatcher,
      });
      const parsed = geminiResponse.safeParse(body);
      if (!parsed.success) throw new ProviderError('gemini', 'malformed', 'embedding response has no vector', 200);
      return parsed.data.embedding.values;
    }
    const body = await postJson({
      provider: this.provider,
      url: `${base}/embeddings`,
      headers: { authorization: `Bearer ${target.apiKey}` },
      body: { model: this.model, input: text },
      signal,
      dispatcher: this.dispatcher,
    });
    const parsed = openAiResponse.safeParse(body);
    if (!parsed.success) throw new ProviderError(this.provider, 'malformed', 'embedding response has no vector', 200);
    return parsed.data.data[0]?.embedding ?? [];
  }
}
