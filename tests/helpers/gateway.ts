import { vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/app.js';
import { MemoryKeyCache } from '../../src/auth/keyCache.js';
import { generateApiKey } from '../../src/crypto/apiKeys.js';
import { credentialContext } from '../../src/crypto/secretBox.js';
import { MemoryStore } from '../../src/db/memoryStore.js';
import type { UsageEvent } from '../../src/accounting/usageEvent.js';
import type { ModelInput, ModelRoute, ProviderName, Store } from '../../src/db/store.js';
import { createGateway, memoryAccounting, memoryCache, type AccountingBackends, type CacheBackends, type Gateway, type GatewayOptions } from '../../src/gateway.js';
import { createLifecycle, type Lifecycle } from '../../src/lifecycle.js';
import { captureLogger, TEST_ENV, testConfig, upCheck } from './app.js';

export const ADMIN_TOKEN = TEST_ENV.ADMIN_TOKEN;

/** A route with every capability and an 8k context window, unless overridden. */
export const route = (provider: ProviderName, upstreamModel: string, overrides: Partial<ModelRoute> = {}): ModelRoute => ({
  provider,
  upstreamModel,
  contextWindow: 8192,
  maxOutputTokens: 1024,
  supportsTools: true,
  supportsVision: true,
  supportsJsonMode: true,
  ...overrides,
});

const base = (id: string, provider: ProviderName, upstreamModel: string): ModelInput => ({
  id,
  enabled: true,
  routes: [route(provider, upstreamModel)],
});

const NO_CAPS = { supportsTools: false, supportsVision: false, supportsJsonMode: false };

/** Models seeded into every test gateway. Gemini models point at the mock's Gemini endpoint. */
export const TEST_MODELS: ModelInput[] = [
  base('mock-small', 'mock', 'mock-small-upstream'),
  base('mock-large', 'mock', 'mock-large-upstream'),
  { ...base('mock-disabled', 'mock', 'mock-disabled'), enabled: false },
  base('gemini-mock', 'gemini', 'gemini-mock'),
  base('gemini-mock-malformed', 'gemini', 'gemini-mock-malformed'),
  base('gemini-mock-blocked', 'gemini', 'gemini-mock-blocked'),
  base('gemini-mock-error-429', 'gemini', 'gemini-mock-error-429'),
  base('gemini-mock-error-400', 'gemini', 'gemini-mock-error-400'),
  base('gemini-mock-midstream-fail', 'gemini', 'gemini-mock-midstream-fail'),
  base('gpt-unconfigured', 'openai', 'gpt-4o-mini'), // no OpenAI credential is seeded
  // Routing tiers (model: "auto"). Cheap is on Gemini so its circuit can open on its own.
  { id: 'tier-cheap', enabled: true, routes: [route('gemini', 'gemini-mock', { ...NO_CAPS, contextWindow: 300, maxOutputTokens: 256 })] },
  { id: 'tier-standard', enabled: true, routes: [route('mock', 'mock-standard-upstream', { supportsVision: false })] },
  { id: 'tier-strong', enabled: true, routes: [route('mock', 'mock-strong-upstream', { contextWindow: 128_000 })] },
  // Embeddings (/v1/embeddings).
  base('mock-embed', 'mock', 'mock-embed-upstream'),
  base('gemini-embed', 'gemini', 'text-embedding-004'),
  { id: 'embed-chain', enabled: true, routes: [route('mock', 'mock-embed-error'), route('mock', 'mock-embed-upstream')] },
  // Fallback chains.
  { id: 'chain', enabled: true, routes: [route('mock', 'mock-a'), route('mock', 'mock-b')] },
  { id: 'chain-to-gemini', enabled: true, routes: [route('mock', 'mock-a'), route('gemini', 'gemini-mock')] },
  { id: 'chain-unconfigured-first', enabled: true, routes: [route('openai', 'gpt-4o-mini'), route('mock', 'mock-b')] },
  {
    id: 'chain-caps',
    enabled: true,
    routes: [
      route('mock', 'mock-plain', NO_CAPS),
      route('mock', 'mock-tools', { ...NO_CAPS, supportsTools: true }),
      route('mock', 'mock-big', { contextWindow: 128_000, maxOutputTokens: 8192 }),
    ],
  },
  { id: 'tiny', enabled: true, routes: [route('mock', 'mock-tiny', { ...NO_CAPS, contextWindow: 60, maxOutputTokens: 10 })] },
  // OpenRouter-style ids contain "/".
  base('meta-llama/llama-3.3-70b-instruct', 'mock', 'meta-llama/llama-3.3-70b-instruct'),
  base('openrouter/anthropic/claude-x:beta', 'mock', 'claude-x-upstream'),
];

export const MOCK_PROVIDER_KEY = 'sk-mock-gateway-wide-secret';
export const GEMINI_PROVIDER_KEY = 'AIza-mock-gemini-secret';

export interface TestGateway {
  app: ReturnType<typeof createApp>;
  lifecycle: Lifecycle;
  gateway: Gateway;
  store: MemoryStore;
  cache: MemoryKeyCache;
  tenantId: string;
  /** A key that may use every model. */
  apiKey: string;
  /** Creates another key for the default tenant. */
  newKey: (opts?: {
    allowedModels?: string[];
    expiresAt?: Date | null;
    tenantId?: string;
    rpmLimit?: number | null;
    tpmLimit?: number | null;
    monthlyBudgetUsd?: number | null;
  }) => Promise<{ plaintext: string; id: string }>;
  lines: () => string[];
  accounting: AccountingBackends;
  cacheBackends: CacheBackends;
  /**
   * Waits until the memory usage store has at least `atLeast` events (usage is recorded just
   * after the response is sent), then returns them all.
   */
  usageEvents: (atLeast?: number) => Promise<UsageEvent[]>;
  sealCredential: (provider: ProviderName, apiKey: string, tenantId: string | null) => Promise<void>;
}

export interface BuildOptions {
  mockUrl?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Retry jitter source; defaults to 0 (no waiting) so retries are fast and deterministic. */
  random?: () => number;
  /** Defaults to in-memory backends. */
  accounting?: AccountingBackends;
  cache?: CacheBackends;
  /** Web-app accounts: given the gateway's store, returns the identity and accounts store. */
  accounts?: (store: MemoryStore) => GatewayOptions['accounts'];
  /** Use this store instead of a fresh MemoryStore (e.g. PrismaStore in the db suite). */
  store?: Store;
  /** More gateway options (billing, mailer, DNS), built after `accounts`. */
  extra?: (store: MemoryStore) => Partial<GatewayOptions>;
}

export async function buildGateway(options: BuildOptions = {}): Promise<TestGateway> {
  const config = testConfig({
    PROVIDER_TIMEOUT_MS: '1500',
    STREAM_TTFT_TIMEOUT_MS: '1500',
    STREAM_IDLE_TIMEOUT_MS: '1500',
    ...(options.mockUrl ? { MOCK_PROVIDER_URL: `${options.mockUrl}/v1`, GEMINI_BASE_URL: options.mockUrl } : {}),
    ...options.env,
  });
  const { logger, lines } = captureLogger();
  const memoryStore = new MemoryStore();
  const store = (options.store ?? memoryStore) as MemoryStore;
  const cache = new MemoryKeyCache({ positiveSeconds: 60, negativeSeconds: 10, blockSeconds: 30 });
  const lifecycle = createLifecycle();
  const memory = memoryAccounting(options.now);
  const accounting = options.accounting ?? memory;
  const cacheBackends = options.cache ?? memoryCache(options.now);
  const gateway = createGateway(config, store, cache, logger, {
    now: options.now,
    random: options.random ?? (() => 0),
    streams: lifecycle,
    accounting,
    cache: cacheBackends,
    accounts: options.accounts?.(memoryStore),
    ...options.extra?.(memoryStore),
  });
  const app = createApp({ config, logger, checks: [upCheck('redis')], drain: lifecycle, routes: gateway.routes });

  for (const model of TEST_MODELS) await store.upsertModel(model);
  const sealCredential = async (provider: ProviderName, apiKey: string, tenantId: string | null) => {
    await store.upsertProviderCredential({ provider, tenantId, ...gateway.secretBox.seal(apiKey, credentialContext(provider, tenantId)) });
    gateway.registry.invalidate();
  };
  await sealCredential('mock', MOCK_PROVIDER_KEY, null);
  await sealCredential('gemini', GEMINI_PROVIDER_KEY, null);

  const tenant = await store.createTenant('test-tenant');
  const newKey: TestGateway['newKey'] = async (opts = {}) => {
    const key = generateApiKey();
    const record = await store.createApiKey({
      tenantId: opts.tenantId ?? tenant.id,
      name: 'test',
      prefix: key.prefix,
      keyHash: key.hash,
      allowedModels: opts.allowedModels ?? [],
      expiresAt: opts.expiresAt ?? null,
      rpmLimit: opts.rpmLimit ?? null,
      tpmLimit: opts.tpmLimit ?? null,
      monthlyBudgetUsd: opts.monthlyBudgetUsd ?? null,
    });
    return { plaintext: key.plaintext, id: record.id };
  };
  const { plaintext } = await newKey();
  const usageEvents = async (atLeast = 1) => {
    await vi.waitFor(
      async () => {
        await gateway.usage.flush();
        if (memory.usageStore.events.length < atLeast) throw new Error(`only ${memory.usageStore.events.length} usage events`);
      },
      { timeout: 3000, interval: 10 },
    );
    return memory.usageStore.events;
  };
  return { app, lifecycle, gateway, store, cache, tenantId: tenant.id, apiKey: plaintext, newKey, lines, sealCredential, accounting, cacheBackends, usageEvents };
}

/** Starts an app on a random local port (for clients that need a real URL, like the OpenAI SDK). */
export async function listen(app: ReturnType<typeof createApp>): Promise<{ url: string; server: Server; close: () => Promise<void> }> {
  const server: Server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
