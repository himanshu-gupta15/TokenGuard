/**
 * Seeds a development setup: a "dev" tenant with one API key, the model catalog, and (when
 * MOCK_PROVIDER_URL is set) mock models with a dummy credential so requests work end to end.
 * Prints the new API key once. Run: npm run db:seed (or node dist/cli/seed.js in the container).
 */
import { loadConfig } from '../config.js';
import { generateApiKey } from '../crypto/apiKeys.js';
import { credentialContext, SecretBox } from '../crypto/secretBox.js';
import { createPgPool } from '../db/postgres.js';
import { createPrisma } from '../db/prisma.js';
import { PrismaStore } from '../db/prismaStore.js';
import type { ModelInput, ModelRoute, ProviderName } from '../db/store.js';
import { createLogger } from '../logger.js';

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
const CATALOG: ModelInput[] = [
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

const MOCK_MODELS: ModelInput[] = [
  { id: 'mock-small', enabled: true, routes: [route('mock', 'mock-small', 8_192, 2_048, ALL)] },
  { id: 'mock-large', enabled: true, routes: [route('mock', 'mock-large', 128_000, 8_192, ALL)] },
  // Falls back from mock-small to mock-large (try it with "mock": {"scenario": "error", "target_models": ["mock-small"]}).
  { id: 'mock-fallback', enabled: true, routes: [route('mock', 'mock-small', 8_192, 2_048, ALL), route('mock', 'mock-large', 128_000, 8_192, ALL)] },
];

const config = loadConfig();
const logger = createLogger({ level: 'warn' });
const pool = createPgPool(config.DATABASE_URL, logger);
const prisma = createPrisma(pool);
const store = new PrismaStore(prisma);

try {
  const models = config.MOCK_PROVIDER_URL ? [...CATALOG, ...MOCK_MODELS] : CATALOG;
  for (const model of models) await store.upsertModel(model);

  if (config.MOCK_PROVIDER_URL) {
    const box = new SecretBox({ 1: config.MASTER_KEY }, 1);
    await store.upsertProviderCredential({ provider: 'mock', tenantId: null, ...box.seal('mock-key', credentialContext('mock', null)) });
  }

  const tenant = await store.createTenant('dev');
  const key = generateApiKey();
  await store.createApiKey({ tenantId: tenant.id, name: 'dev key', prefix: key.prefix, keyHash: key.hash, allowedModels: [], expiresAt: null });

  process.stdout.write(
    [
      `Seeded ${models.length} models.`,
      `Tenant: ${tenant.id}`,
      `API key (shown once, store it now): ${key.plaintext}`,
      '',
    ].join('\n'),
  );
} finally {
  await prisma.$disconnect();
  await pool.end();
}
