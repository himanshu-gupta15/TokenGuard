import { RedisBudgetStore } from './accounting/budget.js';
import { RedisRateLimiter } from './accounting/rateLimiter.js';
import { RedisSpillQueue } from './accounting/usageBuffer.js';
import { createApp } from './app.js';
import { RedisExactCache } from './cache/exactCache.js';
import { QdrantVectorStore } from './cache/vectorStore.js';
import { ClickHouseUsageStore, clickhouseCheck, createClickHouse, ensureClickHouseSchema } from './db/clickhouse.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { createPgPool, postgresCheck } from './db/postgres.js';
import { qdrantCheck } from './db/qdrant.js';
import { createRedis, redisCheck } from './db/redis.js';
import { DEFAULT_BLOCK_SECONDS, RedisKeyCache } from './auth/keyCache.js';
import { createPrisma } from './db/prisma.js';
import { PrismaStore } from './db/prismaStore.js';
import { createGateway } from './gateway.js';
import { FirebaseIdentity } from './accounts/identity.js';
import { PrismaAccountsStore } from './accounts/prismaStore.js';
import { createLifecycle, gracefulShutdown } from './lifecycle.js';
import { createLogger } from './logger.js';
import { initSentry } from './observability/sentry.js';
import { PrismaBillingStore } from './billing/prismaStore.js';
import { RedisJobLock, runRetention, Scheduler, type Job } from './jobs/scheduler.js';
import { ResendMailer } from './notify/mailer.js';

function readConfig(): Config {
  try {
    return loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      // The logger is not configured yet; write straight to stderr and refuse to start.
      process.stderr.write(`${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

function main(): void {
  const config = readConfig();
  const logger = createLogger({ level: config.LOG_LEVEL, pretty: config.LOG_PRETTY });
  const critical = new Set(config.READY_CRITICAL_COMPONENTS);
  const sentry = initSentry(
    {
      dsn: config.SENTRY_DSN,
      environment: config.SENTRY_ENVIRONMENT ?? config.NODE_ENV,
      // Render and Railway expose the deployed commit.
      release: process.env.RENDER_GIT_COMMIT ?? process.env.RAILWAY_GIT_COMMIT_SHA,
    },
    logger,
  );

  const redis = createRedis(config.REDIS_URL, logger);
  const pgPool = createPgPool(config.DATABASE_URL, logger);
  const lifecycle = createLifecycle();
  const prisma = createPrisma(pgPool);
  const keyCache = new RedisKeyCache(redis, {
    positiveSeconds: config.KEY_CACHE_TTL_SECONDS,
    negativeSeconds: config.KEY_NEGATIVE_CACHE_TTL_SECONDS,
    blockSeconds: DEFAULT_BLOCK_SECONDS,
  });
  const clickhouseOptions = {
    url: config.CLICKHOUSE_URL,
    username: config.CLICKHOUSE_USER,
    password: config.CLICKHOUSE_PASSWORD,
    database: config.CLICKHOUSE_DATABASE,
  };
  const clickhouse = createClickHouse(clickhouseOptions);
  const usageStore = new ClickHouseUsageStore(clickhouse, clickhouseOptions);
  // Create the table now if ClickHouse is up; otherwise the first insert creates it. Never blocks startup.
  ensureClickHouseSchema(clickhouseOptions).catch((err: unknown) => {
    logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'clickhouse schema not created yet; usage events are buffered');
  });
  const accounts = config.FIREBASE_PROJECT_ID
    ? {
        identity: new FirebaseIdentity({ projectId: config.FIREBASE_PROJECT_ID, serviceAccountJson: config.FIREBASE_SERVICE_ACCOUNT_JSON }),
        store: new PrismaAccountsStore(prisma),
      }
    : undefined;
  const mailer = config.RESEND_API_KEY && config.EMAIL_FROM ? new ResendMailer({ apiKey: config.RESEND_API_KEY, from: config.EMAIL_FROM, baseUrl: config.RESEND_API_URL }) : null;
  if (!mailer && config.FIREBASE_PROJECT_ID) logger.warn('RESEND_API_KEY is not set: invitation, billing and contact emails are not sent');
  if (config.RAZORPAY_KEY_ID) logger.info({ mode: config.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'live' : 'test' }, 'razorpay billing configured');
  if (config.FIREBASE_AUTH_EMULATOR_HOST) logger.warn({ host: config.FIREBASE_AUTH_EMULATOR_HOST }, 'using the Firebase Auth Emulator (development only)');
  const tenantStore = new PrismaStore(prisma);
  const gateway = createGateway(config, tenantStore, keyCache, logger, {
    accounts,
    billing: accounts ? { store: new PrismaBillingStore(prisma) } : undefined,
    mailer,
    streams: lifecycle,
    accounting: {
      rateLimiter: new RedisRateLimiter(redis),
      budgets: new RedisBudgetStore(redis),
      usageSink: usageStore,
      spend: usageStore,
      stats: usageStore,
      spill: new RedisSpillQueue(redis),
    },
    cache: {
      exact: new RedisExactCache(redis),
      vectors: new QdrantVectorStore({
        url: config.QDRANT_URL,
        apiKey: config.QDRANT_API_KEY,
        collection: config.QDRANT_COLLECTION,
        timeoutMs: config.QDRANT_TIMEOUT_MS,
      }),
    },
  });

  const app = createApp({
    config,
    logger,
    drain: lifecycle,
    routes: gateway.routes,
    reportError: sentry?.report,
    checks: [
      redisCheck(redis, critical.has('redis')),
      postgresCheck(pgPool, critical.has('postgres')),
      qdrantCheck(config.QDRANT_URL, config.QDRANT_API_KEY, critical.has('qdrant')),
      clickhouseCheck(clickhouse, critical.has('clickhouse')),
    ],
  });

  // Billing reconcile (hourly) and usage retention (daily): one instance runs each, via a Redis lock.
  const jobs: Job[] = [];
  const billing = gateway.billing;
  if (billing) jobs.push({ name: 'billing-reconcile', intervalMs: 3600_000, run: () => billing.reconcileAll() });
  // Plan retention applies to the web app's orgs; a gateway without accounts keeps everything.
  if (config.FIREBASE_PROJECT_ID) jobs.push({ name: 'usage-retention', intervalMs: 24 * 3600_000, run: () => runRetention(tenantStore, usageStore, Date.now()) });
  const scheduler = new Scheduler(jobs, new RedisJobLock(redis), logger);
  if (config.JOBS_ENABLED && jobs.length > 0) scheduler.start();

  const server = app.listen(config.PORT, config.HOST, () => {
    logger.info({ host: config.HOST, port: config.PORT, env: config.NODE_ENV }, 'tokenguard listening');
  });
  // Long LLM streams must not be cut by Node's default request timeout; our own timeouts handle that.
  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'received shutdown signal');
    // Backstop in case a hook hangs.
    setTimeout(() => {
      logger.error('shutdown did not finish in time; exiting');
      process.exit(1);
    }, config.SHUTDOWN_TIMEOUT_MS + 10_000).unref();

    gracefulShutdown({
      server,
      lifecycle,
      logger,
      timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
      hooks: [
        { name: 'jobs', run: async () => scheduler.stop() },
        // Runs after the HTTP server drained, so no stream still needs a provider connection.
        { name: 'provider-connections', run: () => gateway.agent.close() },
        // Writes buffered usage to ClickHouse, spilling the rest to Redis: must run before Redis closes.
        { name: 'usage-buffer', run: () => gateway.usage.close(Date.now() + 5_000) },
        { name: 'clickhouse', run: () => clickhouse.close() },
        { name: 'sentry', run: () => sentry?.flush() ?? Promise.resolve() },
        {
          name: 'redis',
          // quit() waits for pending replies but rejects when disconnected; then just drop the socket.
          run: async () => {
            if (redis.status === 'ready') await redis.quit();
            else redis.disconnect();
          },
        },
        { name: 'postgres', run: async () => {
          await prisma.$disconnect();
          await pgPool.end();
        } },
      ],
    })
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ error: err instanceof Error ? err.message : String(err) }, 'shutdown failed');
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
