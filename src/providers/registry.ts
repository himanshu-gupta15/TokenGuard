import type { Dispatcher } from 'undici';
import { credentialContext, type SecretBox } from '../crypto/secretBox.js';
import type { ModelRecord, ModelRoute, ProviderCredentialRecord, ProviderName, Store } from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import type { Logger } from '../logger.js';
import { createGeminiAdapter } from './gemini.js';
import { createOpenAICompatibleAdapter } from './openaiCompatible.js';
import type { ProviderAdapter, ProviderTarget } from './types.js';

/** One circuit per provider credential: the gateway-wide key, or one tenant's own key. */
export const circuitKey = (provider: ProviderName, credentialTenantId: string | null): string =>
  credentialTenantId === null ? `${provider}:global` : `${provider}:tenant:${credentialTenantId}`;

export type ProviderBaseUrls = Partial<Record<ProviderName, string>>;
export type Adapters = Record<ProviderName, ProviderAdapter>;

/** One adapter per provider, all sharing the given HTTP dispatcher (connection pool). */
export function createAdapters(dispatcher: Dispatcher): Adapters {
  const openAICompatible = createOpenAICompatibleAdapter(dispatcher);
  return {
    openai: openAICompatible,
    groq: openAICompatible,
    openrouter: openAICompatible,
    mock: openAICompatible,
    gemini: createGeminiAdapter(dispatcher),
  };
}

interface Snapshot {
  models: Map<string, ModelRecord>;
  credentials: ProviderCredentialRecord[];
  loadedAt: number;
}

/**
 * Models and provider credentials, cached in process memory (REGISTRY_CACHE_TTL_MS) so requests
 * do not query Postgres. If Postgres is down the last good snapshot keeps serving.
 * Credentials stay encrypted in the cache and are decrypted per request.
 */
export class ProviderRegistry {
  private snapshot: Snapshot | null = null;
  private loading: Promise<Snapshot> | null = null;

  constructor(
    private readonly store: Store,
    private readonly secretBox: SecretBox,
    private readonly baseUrls: ProviderBaseUrls,
    private readonly ttlMs: number,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** Forget the snapshot (after admin changes). Other instances refresh within the TTL. */
  invalidate(): void {
    this.snapshot = null;
  }

  isConfigured(provider: ProviderName): boolean {
    return this.baseUrls[provider] !== undefined;
  }

  /** The provider's API base URL, if it is configured. */
  baseUrlOf(provider: ProviderName): string | undefined {
    return this.baseUrls[provider];
  }

  async getModel(id: string): Promise<ModelRecord | null> {
    const model = (await this.load()).models.get(id);
    return model?.enabled ? model : null;
  }

  async listModels(): Promise<ModelRecord[]> {
    return [...(await this.load()).models.values()].filter((m) => m.enabled);
  }

  /**
   * Where to send one route of a model. The tenant's own credential wins over the gateway-wide
   * one. Throws a 502 ApiError if the provider has no base URL or credential, or the credential
   * cannot be decrypted; a fallback chain skips such routes.
   */
  async resolveTarget(modelId: string, route: ModelRoute, tenantId: string): Promise<ProviderTarget> {
    const { credentials } = await this.load();
    const baseUrl = this.baseUrls[route.provider];
    const credential =
      credentials.find((c) => c.provider === route.provider && c.tenantId === tenantId) ??
      credentials.find((c) => c.provider === route.provider && c.tenantId === null);
    if (!baseUrl || !credential) {
      throw new ApiError(502, `No credentials are configured for provider ${route.provider}.`, 'server_error', 'provider_not_configured');
    }
    let apiKey: string;
    try {
      apiKey = this.secretBox.open(credential, credentialContext(credential.provider, credential.tenantId));
    } catch {
      this.logger.error({ provider: credential.provider, keyVersion: credential.keyVersion }, 'provider credential failed to decrypt');
      throw new ApiError(502, `The credentials for provider ${route.provider} could not be read.`, 'server_error', 'provider_credential_invalid');
    }
    return {
      provider: route.provider,
      modelId,
      upstreamModel: route.upstreamModel,
      baseUrl,
      apiKey,
      circuitKey: circuitKey(route.provider, credential.tenantId),
    };
  }

  private async load(): Promise<Snapshot> {
    if (this.snapshot && this.now() - this.snapshot.loadedAt < this.ttlMs) return this.snapshot;
    this.loading ??= this.fetch().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async fetch(): Promise<Snapshot> {
    try {
      const [models, credentials] = await Promise.all([this.store.listModels(), this.store.listProviderCredentials()]);
      this.snapshot = { models: new Map(models.map((m) => [m.id, m])), credentials, loadedAt: this.now() };
      return this.snapshot;
    } catch (err) {
      this.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'model registry refresh failed');
      if (this.snapshot) {
        // Keep serving the last good data; try again in ~5 s.
        this.snapshot.loadedAt = this.now() - this.ttlMs + 5_000;
        return this.snapshot;
      }
      throw errors.unavailable('Model configuration is temporarily unavailable. Please retry.', 'registry_unavailable');
    }
  }
}
