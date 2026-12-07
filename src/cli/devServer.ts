/**
 * Everything-in-one-process development server: the mock provider plus a gateway with in-memory
 * stores (no Postgres, Redis, ClickHouse or Qdrant), the seeded catalog and web-app accounts on
 * the Firebase Auth Emulator. Data is lost on exit. Used by the web app's e2e tests and for trying
 * the web app without Docker:
 *
 *   npm run emulators            # terminal 1 (Firebase Auth Emulator on 127.0.0.1:9099)
 *   npm run dev:memory           # terminal 2 (gateway on :8787, mock provider on :9091)
 *
 * Billing uses an in-process mock of Razorpay (test keys that exist nowhere else). To pay for a
 * checkout, POST http://127.0.0.1:<MOCK_RAZORPAY_PORT>/__mock/subscriptions/<sub_id>/pay: the
 * mock sends the signed webhooks Razorpay would. Also /fail (renewal fails) and /renew.
 *
 * DEV_RAZORPAY=real uses your Razorpay *test* account instead (RAZORPAY_KEY_ID, _KEY_SECRET,
 * _WEBHOOK_SECRET, _PLAN_TEAM_MONTHLY, _PLAN_TEAM_YEARLY from the environment; live keys are
 * refused). Razorpay's webhooks must reach this server: expose it with a tunnel.
 *
 * It refuses to run with NODE_ENV=production or without the emulator.
 */
import { MemoryAccountsStore } from '../accounts/memoryStore.js';
import { MemoryBillingStore } from '../billing/memoryStore.js';
import { MockRazorpay } from '../billing/mockRazorpay.js';
import { DEFAULT_TEAM_PRICES } from '../billing/plans.js';
import { FirebaseIdentity } from '../accounts/identity.js';
import { createApp } from '../app.js';
import { MemoryKeyCache } from '../auth/keyCache.js';
import { loadConfig } from '../config.js';
import { SecretBox } from '../crypto/secretBox.js';
import { MemoryStore } from '../db/memoryStore.js';
import { createGateway } from '../gateway.js';
import { createLifecycle } from '../lifecycle.js';
import { createLogger } from '../logger.js';
import { startMockProvider } from '../providers/mock/server.js';
import { seed } from './seedData.js';

const env = process.env;
if (env.NODE_ENV === 'production') throw new Error('dev:memory is for development and tests only');
const emulator = env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099';
if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(emulator)) throw new Error('FIREBASE_AUTH_EMULATOR_HOST must be a local address');
// firebase-admin reads the emulator host from the environment.
process.env.FIREBASE_AUTH_EMULATOR_HOST = emulator;

const port = Number(env.PORT ?? 8787);
const mock = await startMockProvider(Number(env.MOCK_PORT ?? 9091), '127.0.0.1');
// Dev-only Razorpay credentials: valid only against the mock below.
const razorpayDev = { keyId: 'rzp_test_devmemory01', keySecret: 'dev-memory-razorpay-secret', webhookSecret: 'dev-memory-webhook-secret', monthly: 'plan_devmonthly01', yearly: 'plan_devyearly001' };
const razorpay = new MockRazorpay({
  keyId: razorpayDev.keyId,
  keySecret: razorpayDev.keySecret,
  webhookSecret: razorpayDev.webhookSecret,
  plans: [
    { id: razorpayDev.monthly, period: 'monthly', amount: DEFAULT_TEAM_PRICES.monthly },
    { id: razorpayDev.yearly, period: 'yearly', amount: DEFAULT_TEAM_PRICES.yearly },
  ],
  webhookUrl: `http://127.0.0.1:${port}/api/billing/razorpay/webhook`,
});
const realRazorpay = env.DEV_RAZORPAY === 'real';
if (realRazorpay) {
  const missing = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_PLAN_TEAM_MONTHLY', 'RAZORPAY_PLAN_TEAM_YEARLY'].filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`DEV_RAZORPAY=real needs ${missing.join(', ')}`);
  if (!env.RAZORPAY_KEY_ID?.startsWith('rzp_test_')) throw new Error('DEV_RAZORPAY=real only takes test keys (rzp_test_…)');
}
const razorpayServer = realRazorpay ? null : await razorpay.listen(Number(env.MOCK_RAZORPAY_PORT ?? 9092));
const razorpayEnv = realRazorpay
  ? {
      RAZORPAY_KEY_ID: env.RAZORPAY_KEY_ID,
      RAZORPAY_KEY_SECRET: env.RAZORPAY_KEY_SECRET,
      RAZORPAY_WEBHOOK_SECRET: env.RAZORPAY_WEBHOOK_SECRET,
      RAZORPAY_PLAN_TEAM_MONTHLY: env.RAZORPAY_PLAN_TEAM_MONTHLY,
      RAZORPAY_PLAN_TEAM_YEARLY: env.RAZORPAY_PLAN_TEAM_YEARLY,
    }
  : {
      RAZORPAY_KEY_ID: razorpayDev.keyId,
      RAZORPAY_KEY_SECRET: razorpayDev.keySecret,
      RAZORPAY_WEBHOOK_SECRET: razorpayDev.webhookSecret,
      RAZORPAY_PLAN_TEAM_MONTHLY: razorpayDev.monthly,
      RAZORPAY_PLAN_TEAM_YEARLY: razorpayDev.yearly,
      RAZORPAY_API_URL: razorpayServer?.url,
    };
const config = loadConfig({
  NODE_ENV: 'development',
  LOG_LEVEL: env.LOG_LEVEL ?? 'warn',
  HOST: '127.0.0.1',
  PORT: String(port),
  // Never contacted: every backend below is in memory.
  REDIS_URL: 'redis://127.0.0.1:1',
  DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
  QDRANT_URL: 'http://127.0.0.1:1',
  CLICKHOUSE_URL: 'http://127.0.0.1:1',
  ADMIN_TOKEN: env.ADMIN_TOKEN ?? 'dev-memory-admin-token-0000000000000000',
  MASTER_KEY: env.MASTER_KEY ?? '22'.repeat(32),
  MOCK_PROVIDER_URL: `${mock.url}/v1`,
  // "OpenAI" is the mock too, so the provider-key test button has something to call.
  OPENAI_BASE_URL: `${mock.url}/v1`,
  GEMINI_BASE_URL: mock.url,
  FIREBASE_PROJECT_ID: env.FIREBASE_PROJECT_ID ?? 'demo-tokenguard',
  FIREBASE_AUTH_EMULATOR_HOST: emulator,
  WEB_ORIGINS: env.WEB_ORIGINS ?? 'http://localhost:3000',
  ROUTING_CHEAP_MODELS: 'mock-small',
  ROUTING_STANDARD_MODELS: 'mock-large',
  ROUTING_STRONG_MODELS: 'mock-large',
  EMBEDDING_PROVIDER: 'mock',
  AUTH_RATE_LIMIT_PER_MINUTE: env.AUTH_RATE_LIMIT_PER_MINUTE ?? '600',
  // The public demo is on, with limits loose enough for the e2e suite (all from 127.0.0.1).
  DEMO_MODE: env.DEMO_MODE ?? 'true',
  DEMO_MODELS: env.DEMO_MODELS ?? 'auto,mock-small',
  DEMO_RPM_PER_IP: env.DEMO_RPM_PER_IP ?? '300',
  DEMO_DAILY_PER_IP: env.DEMO_DAILY_PER_IP ?? '5000',
  ...razorpayEnv,
  SSO_ENABLED: env.SSO_ENABLED ?? 'false',
});
const logger = createLogger({ level: config.LOG_LEVEL, pretty: false });
const store = new MemoryStore();
await seed(store, { secretBox: new SecretBox({ 1: config.MASTER_KEY }, 1), mock: true });
const lifecycle = createLifecycle();
const accountsStore = new MemoryAccountsStore(store);
const gateway = createGateway(config, store, new MemoryKeyCache({ positiveSeconds: 60, negativeSeconds: 10, blockSeconds: 30 }), logger, {
  streams: lifecycle,
  accounts: { identity: new FirebaseIdentity({ projectId: config.FIREBASE_PROJECT_ID ?? 'demo-tokenguard' }), store: accountsStore },
  billing: { store: new MemoryBillingStore(store, accountsStore) },
});
const app = createApp({ config, logger, drain: lifecycle, routes: gateway.routes, checks: [] });
const server = app.listen(port, '127.0.0.1', () => {
  process.stdout.write(`dev:memory gateway on http://127.0.0.1:${port} (mock provider ${mock.url}, ${razorpayServer ? `mock Razorpay ${razorpayServer.url}` : 'real Razorpay (test mode)'}, Auth Emulator ${emulator})\n`);
});
server.requestTimeout = 0;

const stop = () => {
  server.closeAllConnections();
  server.close(() => void Promise.all([mock.close(), razorpayServer?.close()]).then(() => process.exit(0)));
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
