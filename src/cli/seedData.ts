/**
 * What `npm run db:seed` creates, as a function so it can be tested. Idempotent: models and the
 * mock credential are upserted, the tenant is found by name, and a key is only created when the
 * tenant has no usable "dev key" (a plaintext key cannot be shown again, so an existing one is
 * kept and only its prefix is reported).
 */
import { generateApiKey } from '../crypto/apiKeys.js';
import { credentialContext, type SecretBox } from '../crypto/secretBox.js';
import type { ModelInput, ModelRoute, ProviderName, Store } from '../db/store.js';

type RouteInput = ModelRoute;
const route = (provider: ProviderName, upstreamModel: string, contextWindow: number, maxOutputTokens: number, caps: { tools: boolean; vision: boolean; json: boolean }): RouteInput => ({
  provider,
  upstreamModel,
  contextWindow,
  maxOutputTokens,
  supportsTools: caps.tools,
  supportsVision: caps.vision,
  supportsJsonMode: caps.json,
});
const ALL = { tools: true, vision: true, json: true };
const NO_VISION = { tools: true, vision: false, json: true };

const GEMINI_FLASH = route('gemini', 'gemini-2.5-flash', 1_048_576, 65_536, ALL);

/** Each model's routes are its fallback chain, tried in order. */
export const CATALOG: ModelInput[] = [
  { id: 'gpt-4o-mini', enabled: true, routes: [route('openai', 'gpt-4o-mini', 128_000, 16_384, ALL)] },
  { id: 'gpt-4o', enabled: true, routes: [route('openai', 'gpt-4o', 128_000, 16_384, ALL)] },
  {
    id: 'llama-3.3-70b',
    enabled: true,
    routes: [
      route('groq', 'llama-3.3-70b-versatile', 131_072, 32_768, NO_VISION),
      route('openrouter', 'meta-llama/llama-3.3-70b-instruct', 131_072, 16_384, NO_VISION),
      GEMINI_FLASH,
    ],
  },
  { id: 'llama-3.1-8b', enabled: true, routes: [route('groq', 'llama-3.1-8b-instant', 131_072, 131_072, NO_VISION)] },
  { id: 'gemini-2.5-flash', enabled: true, routes: [GEMINI_FLASH] },
  // OpenRouter-style id with a slash.
  { id: 'meta-llama/llama-3.3-70b-instruct', enabled: true, routes: [route('openrouter', 'meta-llama/llama-3.3-70b-instruct', 131_072, 16_384, NO_VISION)] },
];

export const MOCK_MODELS: ModelInput[] = [
  { id: 'mock-small', enabled: true, routes: [route('mock', 'mock-small', 8_192, 2_048, ALL)] },
  { id: 'mock-large', enabled: true, routes: [route('mock', 'mock-large', 128_000, 8_192, ALL)] },
  // Falls back from mock-small to mock-large (try it with "mock": {"scenario": "error", "target_models": ["mock-small"]}).
  { id: 'mock-fallback', enabled: true, routes: [route('mock', 'mock-small', 8_192, 2_048, ALL), route('mock', 'mock-large', 128_000, 8_192, ALL)] },
];

/**
 * Reference prices in USD per million tokens (input, output). Providers change prices: check
 * them and add new rows with POST /admin/prices (append-only). Mock prices mirror gpt-4o-mini
 * and gpt-4o so benchmarks show realistic costs.
 */
export const SEED_PRICES: { provider: ProviderName; upstreamModel: string; input: number; output: number }[] = [
  { provider: 'openai', upstreamModel: 'gpt-4o-mini', input: 0.15, output: 0.6 },
  { provider: 'openai', upstreamModel: 'gpt-4o', input: 2.5, output: 10 },
  { provider: 'groq', upstreamModel: 'llama-3.3-70b-versatile', input: 0.59, output: 0.79 },
  { provider: 'groq', upstreamModel: 'llama-3.1-8b-instant', input: 0.05, output: 0.08 },
  { provider: 'openrouter', upstreamModel: 'meta-llama/llama-3.3-70b-instruct', input: 0.13, output: 0.4 },
  { provider: 'gemini', upstreamModel: 'gemini-2.5-flash', input: 0.3, output: 2.5 },
  { provider: 'mock', upstreamModel: 'mock-small', input: 0.15, output: 0.6 },
  { provider: 'mock', upstreamModel: 'mock-large', input: 2.5, output: 10 },
];
/** Fixed, so re-running the seed recognizes its own rows. */
export const SEED_PRICES_FROM = new Date('2025-01-01T00:00:00Z');

export const DEV_TENANT = 'dev';
export const DEV_KEY_NAME = 'dev key';

export interface SeedResult {
  models: number;
  /** Price rows added this run (models that had no price yet). */
  prices: number;
  tenantId: string;
  tenantCreated: boolean;
  tenantDisabled: boolean;
  /** Set only when a new key was created this run. */
  newKey: string | null;
  /** Prefix of the key kept from an earlier run, if any. */
  existingKeyPrefix: string | null;
}

/**
 * What `db:seed` may do in this environment. Production gets the model catalog and reference
 * prices only (`--catalog-only`): never the dev tenant, a printed API key or mock models.
 */
export function seedMode(nodeEnv: string, args: string[]): { mode: 'full' | 'catalog' } | { error: string } {
  const catalogOnly = args.includes('--catalog-only');
  if (nodeEnv === 'production' && !catalogOnly) {
    return { error: 'db:seed creates a dev tenant and key and is for development only. In production use --catalog-only (models and reference prices).' };
  }
  return { mode: catalogOnly ? 'catalog' : 'full' };
}

/** Upserts the model catalog and adds reference prices for models that have none. */
export async function seedCatalog(store: Store, options: { mock: boolean }): Promise<{ models: number; prices: number }> {
  const models = options.mock ? [...CATALOG, ...MOCK_MODELS] : CATALOG;
  for (const model of models) await store.upsertModel(model);

  // Only models without any price get the reference price: never touch prices an admin set.
  const priced = new Set((await store.listModelPrices()).map((p) => `${p.provider}/${p.upstreamModel}`));
  let prices = 0;
  for (const p of SEED_PRICES) {
    if (p.provider === 'mock' && !options.mock) continue;
    if (priced.has(`${p.provider}/${p.upstreamModel}`)) continue;
    await store.addModelPrice({ provider: p.provider, upstreamModel: p.upstreamModel, inputPerMTok: p.input, outputPerMTok: p.output, effectiveFrom: SEED_PRICES_FROM });
    prices++;
  }
  return { models: models.length, prices };
}

export async function seed(store: Store, options: { secretBox: SecretBox; mock: boolean; now?: () => Date }): Promise<SeedResult> {
  const now = options.now ?? (() => new Date());
  const { models, prices } = await seedCatalog(store, { mock: options.mock });

  if (options.mock) {
    await store.upsertProviderCredential({
      provider: 'mock',
      tenantId: null,
      ...options.secretBox.seal('mock-key', credentialContext('mock', null)),
    });
  }

  const existing = await store.findTenantByName(DEV_TENANT);
  const tenant = existing ?? (await store.createTenant(DEV_TENANT));
  const base = { models, prices, tenantId: tenant.id, tenantCreated: !existing, tenantDisabled: tenant.status !== 'active' };
  if (base.tenantDisabled) return { ...base, newKey: null, existingKeyPrefix: null };

  const usable = (await store.listApiKeys(tenant.id)).find(
    (k) => k.name === DEV_KEY_NAME && k.revokedAt === null && (k.expiresAt === null || k.expiresAt > now()),
  );
  if (usable) return { ...base, newKey: null, existingKeyPrefix: usable.prefix };

  const key = generateApiKey();
  await store.createApiKey({ tenantId: tenant.id, name: DEV_KEY_NAME, prefix: key.prefix, keyHash: key.hash, allowedModels: [], expiresAt: null });
  return { ...base, newKey: key.plaintext, existingKeyPrefix: null };
}
