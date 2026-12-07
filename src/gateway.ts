import type { Router } from 'express';
import type { Agent } from 'undici';
import { Admission } from './accounting/admission.js';
import { MemoryBudgetStore, type BudgetStore } from './accounting/budget.js';
import { PriceBook } from './accounting/pricing.js';
import { MemoryRateLimiter, type RateLimiter } from './accounting/rateLimiter.js';
import { UsageBuffer, type SpillQueue } from './accounting/usageBuffer.js';
import { Authenticator } from './auth/authenticator.js';
import { CacheService } from './cache/cacheService.js';
import { DEFAULT_EMBEDDING_MODELS, ProviderEmbedder, type Embedder } from './cache/embeddings.js';
import { MemoryExactCache, type ExactCache } from './cache/exactCache.js';
import { MemoryVectorStore, type VectorStore } from './cache/vectorStore.js';
import type { KeyCache } from './auth/keyCache.js';
import type { Config } from './config.js';
import { SecretBox } from './crypto/secretBox.js';
import type { StatsSource } from './accounting/stats.js';
import type { SpendSource, UsageSink } from './db/clickhouse.js';
import { MemoryUsageStore } from './db/memoryUsage.js';
import type { Store } from './db/store.js';
import type { StreamRegistry } from './lifecycle.js';
import type { Logger } from './logger.js';
import { createProviderAgent } from './providers/http.js';
import { createAdapters, ProviderRegistry, type ProviderBaseUrls } from './providers/registry.js';
import { CircuitBreaker } from './reliability/circuitBreaker.js';
import { auditSink } from './accounts/audit.js';
import { accountsRouters, type AccountsKit, type InviteMailer } from './routes/accounts.js';
import type { BillingStore } from './billing/store.js';
import { RazorpayClient, type RazorpayApi } from './billing/razorpay.js';
import { BillingService } from './billing/service.js';
import type { Mailer } from './notify/mailer.js';
import { inviteEmail } from './notify/templates.js';
import type { PiiDeps } from './pii/chat.js';
import { CustomDetectorCache } from './pii/customCache.js';
import { billingRoutes } from './routes/billing.js';
import { contactRoutes } from './routes/contact.js';
import { piiDetectorRoutes } from './routes/piiDetectors.js';
import { ssoRoutes, type TxtResolver } from './routes/sso.js';
import type { Identity } from './accounts/identity.js';
import type { AccountsStore } from './accounts/store.js';
import { adminRouter, catalog } from './routes/admin.js';
import { chatHandler, chatRouter, type ChatDeps } from './routes/chat.js';
import { isRoutingConfigured } from './routing/autoRouter.js';
import { HeuristicClassifier } from './routing/classifier.js';
import { demoRouter } from './routes/demo.js';
import { embeddingsRouter } from './routes/embeddings.js';
import { modelsRouter } from './routes/models.js';

export type GatewayConfig = Pick<
  Config,
  | 'ADMIN_TOKEN'
  | 'FIREBASE_PROJECT_ID'
  | 'WEB_ORIGINS'
  | 'AUTH_RATE_LIMIT_PER_MINUTE'
  | 'INVITES_PER_HOUR'
  | 'DEMO_MODE'
  | 'DEMO_ORG_NAME'
  | 'DEMO_MODELS'
  | 'DEMO_RPM_PER_IP'
  | 'DEMO_DAILY_PER_IP'
  | 'DEMO_MAX_TOKENS'
  | 'DEMO_MAX_PROMPT_CHARS'
  | 'DEMO_MONTHLY_BUDGET_USD'
  | 'MASTER_KEY'
  | 'OPENAI_BASE_URL'
  | 'GROQ_BASE_URL'
  | 'OPENROUTER_BASE_URL'
  | 'GEMINI_BASE_URL'
  | 'MOCK_PROVIDER_URL'
  | 'PROVIDER_TIMEOUT_MS'
  | 'PROVIDER_CONNECT_TIMEOUT_MS'
  | 'STREAM_TTFT_TIMEOUT_MS'
  | 'STREAM_IDLE_TIMEOUT_MS'
  | 'STREAM_HEARTBEAT_MS'
  | 'REQUEST_TIMEOUT_MS'
  | 'RETRY_MAX_RETRIES'
  | 'RETRY_BASE_DELAY_MS'
  | 'RETRY_MAX_DELAY_MS'
  | 'RETRY_AFTER_MAX_MS'
  | 'CIRCUIT_FAILURE_THRESHOLD'
  | 'CIRCUIT_WINDOW_MS'
  | 'CIRCUIT_COOLDOWN_MS'
  | 'CIRCUIT_SUCCESS_THRESHOLD'
  | 'KEY_CACHE_TTL_SECONDS'
  | 'REGISTRY_CACHE_TTL_MS'
  | 'RATE_LIMIT_DEFAULT_RPM'
  | 'RATE_LIMIT_DEFAULT_TPM'
  | 'RATE_LIMIT_WINDOW_MS'
  | 'RATE_LIMIT_FAILURE_MODE'
  | 'DEFAULT_PRICE_INPUT_PER_MTOK'
  | 'DEFAULT_PRICE_OUTPUT_PER_MTOK'
  | 'USAGE_FLUSH_INTERVAL_MS'
  | 'USAGE_BATCH_SIZE'
  | 'USAGE_BUFFER_MAX'
  | 'USAGE_SPILL_MAX'
  | 'CACHE_ENABLED'
  | 'PII_ENABLED'
  | 'ROUTING_CHEAP_MODELS'
  | 'ROUTING_STANDARD_MODELS'
  | 'ROUTING_STRONG_MODELS'
  | 'PII_DETECTORS'
  | 'DEBUG_LOG_PROMPTS'
  | 'CACHE_TTL_SECONDS'
  | 'CACHE_MAX_ENTRIES_PER_TENANT'
  | 'CACHE_MAX_TEMPERATURE'
  | 'CACHE_SIMILARITY_THRESHOLD'
  | 'CACHE_CONTEXT_MESSAGES'
  | 'CACHE_LOCK_TTL_MS'
  | 'CACHE_LOCK_WAIT_MS'
  | 'CACHE_OP_TIMEOUT_MS'
  | 'EMBEDDING_PROVIDER'
  | 'EMBEDDING_MODEL'
  | 'EMBEDDING_TIMEOUT_MS'
  | 'PLAN_TEAM_MONTHLY_PAISE'
  | 'PLAN_TEAM_YEARLY_PAISE'
  | 'RAZORPAY_KEY_ID'
  | 'RAZORPAY_KEY_SECRET'
  | 'RAZORPAY_WEBHOOK_SECRET'
  | 'RAZORPAY_PLAN_TEAM_MONTHLY'
  | 'RAZORPAY_PLAN_TEAM_YEARLY'
  | 'RAZORPAY_API_URL'
  | 'BILLING_LEGAL_NAME'
  | 'BILLING_ADDRESS'
  | 'BILLING_GSTIN'
  | 'SALES_NOTIFY_EMAIL'
  | 'CONTACT_PER_HOUR'
  | 'CONTACT_PER_DAY'
  | 'SSO_ENABLED'
>;

/** Where cached answers live. The server passes Redis/Qdrant; tests use memory. */
export interface CacheBackends {
  exact: ExactCache;
  vectors: VectorStore | null;
  /** Overrides the embedder built from EMBEDDING_PROVIDER (tests). */
  embedder?: Embedder | null;
}

export function memoryCache(now?: () => number): CacheBackends & { exact: MemoryExactCache; vectors: MemoryVectorStore } {
  return { exact: new MemoryExactCache(now), vectors: new MemoryVectorStore() };
}

/** Where limits, budgets and usage live. The server passes Redis/ClickHouse; tests use memory. */
export interface AccountingBackends {
  rateLimiter: RateLimiter;
  budgets: BudgetStore;
  usageSink: UsageSink;
  spend: SpendSource | null;
  spill: SpillQueue | null;
  /** Dashboard queries (/admin/stats); null turns the endpoint into a 503. */
  stats?: StatsSource | null;
}

export function memoryAccounting(now?: () => number): AccountingBackends & { usageStore: MemoryUsageStore } {
  const usageStore = new MemoryUsageStore();
  return { rateLimiter: new MemoryRateLimiter(now), budgets: new MemoryBudgetStore(), usageSink: usageStore, spend: usageStore, stats: usageStore, spill: null, usageStore };
}

export interface Gateway {
  routes: Router[];
  authenticator: Authenticator;
  registry: ProviderRegistry;
  secretBox: SecretBox;
  breaker: CircuitBreaker;
  /** Provider connection pool; close it on shutdown. */
  agent: Agent;
  prices: PriceBook;
  admission: Admission;
  /** Flush it on shutdown, before Redis closes. */
  usage: UsageBuffer;
  cache: CacheService;
  /** Null without accounts + billing store. */
  billing: BillingService | null;
  customPii: CustomDetectorCache | null;
}

export function providerBaseUrls(config: GatewayConfig): ProviderBaseUrls {
  return {
    openai: config.OPENAI_BASE_URL,
    groq: config.GROQ_BASE_URL,
    openrouter: config.OPENROUTER_BASE_URL,
    gemini: config.GEMINI_BASE_URL,
    ...(config.MOCK_PROVIDER_URL ? { mock: config.MOCK_PROVIDER_URL } : {}),
  };
}

export interface GatewayOptions {
  now?: () => number;
  /** Graceful shutdown ends open streams through this (the server passes its lifecycle). */
  streams?: StreamRegistry;
  /** Randomness for retry jitter (tests pass a fixed one). */
  random?: () => number;
  /** Defaults to in-memory backends (tests); the server passes Redis and ClickHouse. */
  accounting?: AccountingBackends;
  /** Defaults to in-memory backends (tests); the server passes Redis and Qdrant. */
  cache?: CacheBackends;
  /** Web-app accounts (Phase 8). Mounted only when FIREBASE_PROJECT_ID is set. */
  accounts?: { identity: Identity; store: AccountsStore; mailer?: InviteMailer | null };
  /** Plans and billing (Phase 11). Mounted with accounts. `razorpay` overrides the client built from config (tests). */
  billing?: { store: BillingStore; razorpay?: RazorpayApi | null };
  /** Outgoing email (Resend). Null = no email: invite links are shown, notices are skipped. */
  mailer?: Mailer | null;
  /** DNS TXT lookup for SSO domain verification (tests pass a fake). */
  resolveTxt?: TxtResolver;
}

/** Wires services and routes. The server passes real Postgres/Redis; tests pass in-memory ones. */
export function createGateway(config: GatewayConfig, store: Store, keyCache: KeyCache, logger: Logger, options: GatewayOptions = {}): Gateway {
  const now = options.now ?? Date.now;
  const secretBox = new SecretBox({ 1: config.MASTER_KEY }, 1);
  const authenticator = new Authenticator(store, keyCache, logger, now);
  const registry = new ProviderRegistry(store, secretBox, providerBaseUrls(config), config.REGISTRY_CACHE_TTL_MS, logger, now);
  const agent = createProviderAgent(config.PROVIDER_CONNECT_TIMEOUT_MS);
  const breaker = new CircuitBreaker(
    {
      failureThreshold: config.CIRCUIT_FAILURE_THRESHOLD,
      windowMs: config.CIRCUIT_WINDOW_MS,
      cooldownMs: config.CIRCUIT_COOLDOWN_MS,
      successThreshold: config.CIRCUIT_SUCCESS_THRESHOLD,
    },
    now,
  );
  const backends = options.accounting ?? memoryAccounting(options.now);
  const priceBook = new PriceBook(
    store,
    config.REGISTRY_CACHE_TTL_MS,
    logger,
    { inputPerMTok: config.DEFAULT_PRICE_INPUT_PER_MTOK, outputPerMTok: config.DEFAULT_PRICE_OUTPUT_PER_MTOK },
    now,
  );
  const admission = new Admission(
    backends.rateLimiter,
    backends.budgets,
    backends.spend,
    {
      defaultRpm: config.RATE_LIMIT_DEFAULT_RPM,
      defaultTpm: config.RATE_LIMIT_DEFAULT_TPM,
      windowMs: config.RATE_LIMIT_WINDOW_MS,
      failureMode: config.RATE_LIMIT_FAILURE_MODE,
    },
    logger,
    now,
  );
  const usage = new UsageBuffer(backends.usageSink, backends.spill, logger, {
    flushIntervalMs: config.USAGE_FLUSH_INTERVAL_MS,
    batchSize: config.USAGE_BATCH_SIZE,
    bufferMax: config.USAGE_BUFFER_MAX,
    spillMax: config.USAGE_SPILL_MAX,
  });
  usage.start();

  const cacheBackends = options.cache ?? memoryCache(now);
  const embedder =
    cacheBackends.embedder !== undefined
      ? cacheBackends.embedder
      : config.EMBEDDING_PROVIDER === 'none'
        ? null
        : new ProviderEmbedder(config.EMBEDDING_PROVIDER, config.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODELS[config.EMBEDDING_PROVIDER], registry, agent);
  const cache = new CacheService(
    cacheBackends.exact,
    cacheBackends.vectors,
    embedder,
    {
      enabled: config.CACHE_ENABLED,
      ttlSeconds: config.CACHE_TTL_SECONDS,
      maxEntriesPerTenant: config.CACHE_MAX_ENTRIES_PER_TENANT,
      maxTemperature: config.CACHE_MAX_TEMPERATURE,
      defaultThreshold: config.CACHE_SIMILARITY_THRESHOLD,
      contextMessages: config.CACHE_CONTEXT_MESSAGES,
      lockTtlMs: config.CACHE_LOCK_TTL_MS,
      lockWaitMs: config.CACHE_LOCK_WAIT_MS,
      embeddingTimeoutMs: config.EMBEDDING_TIMEOUT_MS,
      opTimeoutMs: config.CACHE_OP_TIMEOUT_MS,
    },
    logger,
    now,
  );
  const routingTiers = { cheap: config.ROUTING_CHEAP_MODELS, standard: config.ROUTING_STANDARD_MODELS, strong: config.ROUTING_STRONG_MODELS };
  // With web-app accounts on, admin-token changes are audited too (actor 'admin_token').
  const adminAudit = config.FIREBASE_PROJECT_ID && options.accounts ? auditSink(options.accounts.store, logger) : null;
  const accountsStore = config.FIREBASE_PROJECT_ID ? options.accounts?.store : undefined;
  const customPii = accountsStore ? new CustomDetectorCache((tenantId) => accountsStore.listPiiDetectors(tenantId), 30_000, now) : null;
  const piiDeps: PiiDeps = {
    enabled: config.PII_ENABLED,
    detectors: config.PII_DETECTORS,
    ...(customPii ? { custom: (tenantId: string) => customPii.get(tenantId) } : {}),
  };
  const chatDeps: ChatDeps = {
    authenticator,
    registry,
    adapters: createAdapters(agent),
    breaker,
    retry: {
      maxRetries: config.RETRY_MAX_RETRIES,
      baseDelayMs: config.RETRY_BASE_DELAY_MS,
      maxDelayMs: config.RETRY_MAX_DELAY_MS,
      retryAfterMaxMs: config.RETRY_AFTER_MAX_MS,
    },
    timeouts: {
      attemptMs: config.PROVIDER_TIMEOUT_MS,
      ttftMs: config.STREAM_TTFT_TIMEOUT_MS,
      idleMs: config.STREAM_IDLE_TIMEOUT_MS,
      heartbeatMs: config.STREAM_HEARTBEAT_MS,
      requestMs: config.REQUEST_TIMEOUT_MS,
    },
    random: options.random,
    streams: options.streams,
    accounting: { admission, prices: priceBook, usage },
    cache,
    pii: piiDeps,
    routing: { tiers: routingTiers, classifier: new HeuristicClassifier() },
    logPrompts: config.DEBUG_LOG_PROMPTS,
  };
  const routes = [
    chatRouter(chatDeps),
    embeddingsRouter({
      authenticator,
      registry,
      dispatcher: agent,
      breaker,
      retry: {
        maxRetries: config.RETRY_MAX_RETRIES,
        baseDelayMs: config.RETRY_BASE_DELAY_MS,
        maxDelayMs: config.RETRY_MAX_DELAY_MS,
        retryAfterMaxMs: config.RETRY_AFTER_MAX_MS,
      },
      timeouts: { attemptMs: config.PROVIDER_TIMEOUT_MS, requestMs: config.REQUEST_TIMEOUT_MS },
      random: options.random,
      accounting: { admission, prices: priceBook, usage },
      pii: piiDeps,
    }),
    modelsRouter({ authenticator, registry, routingConfigured: isRoutingConfigured(routingTiers) }),
    adminRouter({
      adminToken: config.ADMIN_TOKEN,
      store,
      keyCache,
      secretBox,
      registry,
      keyCacheTtlSeconds: config.KEY_CACHE_TTL_SECONDS,
      prices: priceBook,
      budgets: backends.budgets,
      spend: backends.spend,
      stats: backends.stats ?? null,
      cache,
      ...(adminAudit ? { audit: adminAudit } : {}),
    }),
  ];
  let billing: BillingService | null = null;
  if (config.FIREBASE_PROJECT_ID && options.accounts) {
    const accounts = options.accounts;
    const webOrigin = config.WEB_ORIGINS[0] ?? '';
    const mailer = options.mailer ?? null;
    const inviteMailer: InviteMailer | null =
      accounts.mailer !== undefined ? accounts.mailer : mailer ? { send: (m) => mailer.send(inviteEmail(m.to, m)) } : null;
    const prices = { monthly: config.PLAN_TEAM_MONTHLY_PAISE, yearly: config.PLAN_TEAM_YEARLY_PAISE };
    const extensions: ((kit: AccountsKit) => void)[] = [
      piiDetectorRoutes({ accounts: accounts.store, invalidate: (id) => customPii?.invalidate(id) }),
      contactRoutes({
        accounts: accounts.store,
        rateLimiter: backends.rateLimiter,
        mailer,
        notifyEmail: config.SALES_NOTIFY_EMAIL ?? null,
        webOrigin,
        perHour: config.CONTACT_PER_HOUR,
        perDay: config.CONTACT_PER_DAY,
        logger,
      }),
    ];
    if (options.billing) {
      const razorpay =
        options.billing.razorpay !== undefined
          ? options.billing.razorpay
          : config.RAZORPAY_KEY_ID && config.RAZORPAY_KEY_SECRET
            ? new RazorpayClient({ keyId: config.RAZORPAY_KEY_ID, keySecret: config.RAZORPAY_KEY_SECRET, baseUrl: config.RAZORPAY_API_URL })
            : null;
      billing = new BillingService({
        store: options.billing.store,
        tenants: store,
        accounts: accounts.store,
        keyCache,
        logger,
        prices,
        razorpay,
        plans: config.RAZORPAY_PLAN_TEAM_MONTHLY && config.RAZORPAY_PLAN_TEAM_YEARLY ? { monthly: config.RAZORPAY_PLAN_TEAM_MONTHLY, yearly: config.RAZORPAY_PLAN_TEAM_YEARLY } : null,
        webhookSecret: config.RAZORPAY_WEBHOOK_SECRET ?? null,
        mailer,
        webOrigin,
        onPlanChange: (id) => customPii?.invalidate(id),
        now,
      });
      extensions.push(
        billingRoutes({
          service: billing,
          billing: options.billing.store,
          accounts: accounts.store,
          store,
          keyCache,
          prices,
          seller: { legalName: config.BILLING_LEGAL_NAME, address: config.BILLING_ADDRESS ?? null, gstin: config.BILLING_GSTIN ?? null },
          logger,
          onPlanChange: (id) => customPii?.invalidate(id),
        }),
      );
    }
    let sso: ReturnType<typeof ssoRoutes> | null = null;
    if (config.SSO_ENABLED) {
      const authDomain = `${config.FIREBASE_PROJECT_ID}.firebaseapp.com`;
      sso = ssoRoutes({
        accounts: accounts.store,
        store,
        identity: accounts.identity,
        logger,
        ...(options.resolveTxt ? { resolveTxt: options.resolveTxt } : {}),
        samlCallbackUrl: `https://${authDomain}/__/auth/handler`,
        samlRpEntityId: `https://${authDomain}`,
      });
      extensions.push(sso.extend);
    }
    routes.push(
      ...accountsRouters({
        identity: accounts.identity,
        accounts: accounts.store,
        mailer: inviteMailer,
        store,
        keyCache,
        secretBox,
        registry,
        rateLimiter: backends.rateLimiter,
        budgets: backends.budgets,
        spend: backends.spend,
        stats: backends.stats ?? null,
        cache,
        logger,
        webOrigins: config.WEB_ORIGINS,
        authRatePerMinute: config.AUTH_RATE_LIMIT_PER_MINUTE,
        invitesPerHour: config.INVITES_PER_HOUR,
        chat: chatHandler(chatDeps),
        routingConfigured: isRoutingConfigured(routingTiers),
        catalog: catalog({ store, registry, prices: priceBook, stats: backends.stats ?? null, now: options.now }),
        extensions,
        ...(sso ? { checkSignIn: sso.checkSignIn, afterSignIn: sso.afterSignIn } : {}),
        now: options.now,
      }),
    );
  } else if (config.FIREBASE_PROJECT_ID) {
    throw new Error('FIREBASE_PROJECT_ID is set but no accounts backend was given');
  }
  if (config.DEMO_MODE) {
    routes.push(
      demoRouter({
        store,
        rateLimiter: backends.rateLimiter,
        chat: chatHandler(chatDeps),
        logger,
        webOrigins: config.WEB_ORIGINS,
        limits: {
          orgName: config.DEMO_ORG_NAME,
          models: config.DEMO_MODELS,
          rpmPerIp: config.DEMO_RPM_PER_IP,
          dailyPerIp: config.DEMO_DAILY_PER_IP,
          maxTokens: config.DEMO_MAX_TOKENS,
          maxPromptChars: config.DEMO_MAX_PROMPT_CHARS,
          monthlyBudgetUsd: config.DEMO_MONTHLY_BUDGET_USD,
        },
      }),
    );
  }
  return { routes, authenticator, registry, secretBox, breaker, agent, prices: priceBook, admission, usage, cache, billing, customPii };
}
