import { isIP } from 'node:net';
import { z } from 'zod';
import { DEFAULT_TEAM_PRICES } from './billing/plans.js';
import { PII_TYPES } from './pii/detectors.js';

/** Parses sizes like "2mb", "512kb", "100" (bytes) into a byte count. */
export function parseByteSize(value: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(value);
  if (!match || match[1] === undefined) return null;
  const units: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
  const unit = (match[2] ?? 'b').toLowerCase();
  const multiplier = units[unit];
  if (multiplier === undefined) return null;
  return Math.floor(Number(match[1]) * multiplier);
}

/** Accepts a 32-byte key as 64 hex chars or base64. Returns the raw bytes. */
export function decodeMasterKey(value: string): Buffer | null {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) {
    const buf = Buffer.from(value, 'base64');
    return buf.length === 32 ? buf : null;
  }
  return null;
}

const csv = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );

const TRUST_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Express "trust proxy": false, a hop count ("1" = one load balancer in front), or a list of
 * proxy addresses / CIDRs / keywords. "true" (trust every hop) is accepted but refused in
 * production: with it, the client address is whatever the client writes in X-Forwarded-For.
 */
const trustProxy = z
  .string()
  .trim()
  .default('false')
  .transform((raw, ctx): boolean | number | string[] => {
    const v = raw.toLowerCase();
    if (v === 'false' || v === '' || v === '0') return false;
    if (v === 'true') return true;
    if (/^[1-9]\d?$/.test(v)) return Number(v);
    const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
    const valid = parts.every((p) => {
      if (TRUST_KEYWORDS.has(p.toLowerCase())) return true;
      const [ip = '', bits, extra] = p.split('/');
      if (extra !== undefined || isIP(ip) === 0) return false;
      if (bits === undefined) return true;
      const max = isIP(ip) === 4 ? 32 : 128;
      return /^\d{1,3}$/.test(bits) && Number(bits) <= max;
    });
    if (!valid || parts.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'must be false, true, a hop count (1-99), or comma-separated IPs/CIDRs (loopback, linklocal, uniquelocal allowed)' });
      return z.NEVER;
    }
    return parts;
  });

const positiveMs = (def: number) => z.coerce.number().int().positive().default(def);

const modelList = z
  .string()
  .default('')
  .transform((s) => [...new Set(s.split(',').map((m) => m.trim()).filter(Boolean))]);

const READY_COMPONENTS = ['redis', 'postgres', 'qdrant', 'clickhouse'] as const;
const price = z.coerce.number().min(0).max(1_000_000);

/** Default semantic cache hit threshold (cosine similarity). */
export const DEFAULT_SIMILARITY_THRESHOLD = 0.95;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: z.stringbool().default(false),
  /** Debug mode for prompt logging. Even when on, prompts must be PII-redacted before logging. */
  DEBUG_LOG_PROMPTS: z.stringbool().default(false),
  TRUST_PROXY: trustProxy,

  BODY_LIMIT: z
    .string()
    .default('2mb')
    .transform((value, ctx) => {
      const bytes = parseByteSize(value);
      if (bytes === null || bytes <= 0) {
        ctx.addIssue({ code: 'custom', message: 'must be a size like "2mb", "512kb" or a byte count' });
        return z.NEVER;
      }
      return bytes;
    }),
  CORS_ORIGINS: csv,

  SHUTDOWN_TIMEOUT_MS: positiveMs(30_000),
  READY_CHECK_TIMEOUT_MS: positiveMs(2_000),
  READY_CRITICAL_COMPONENTS: csv.pipe(z.array(z.enum(READY_COMPONENTS))).default(['postgres']),

  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  QDRANT_URL: z.url({ protocol: /^https?$/ }),
  QDRANT_API_KEY: z.string().min(1).optional(),
  CLICKHOUSE_URL: z.url({ protocol: /^https?$/ }),
  CLICKHOUSE_USER: z.string().min(1).default('default'),
  CLICKHOUSE_PASSWORD: z.string().default(''),
  CLICKHOUSE_DATABASE: z.string().regex(/^[A-Za-z0-9_]{1,64}$/, 'must be a plain identifier').default('default'),

  // --- Providers ---
  OPENAI_BASE_URL: z.url().default('https://api.openai.com/v1'),
  GROQ_BASE_URL: z.url().default('https://api.groq.com/openai/v1'),
  OPENROUTER_BASE_URL: z.url().default('https://openrouter.ai/api/v1'),
  GEMINI_BASE_URL: z.url().default('https://generativelanguage.googleapis.com'),
  /** Enables the "mock" provider (tests, benchmarks, local dev). Leave unset in production. */
  MOCK_PROVIDER_URL: z.url().optional(),
  /** One non-streaming attempt (connect + full response). Streams use the TTFT/idle timeouts. */
  PROVIDER_TIMEOUT_MS: positiveMs(60_000),
  /** TCP/TLS connect to a provider. */
  PROVIDER_CONNECT_TIMEOUT_MS: positiveMs(10_000),
  /** Streaming: from sending the request until the first chunk arrives. */
  STREAM_TTFT_TIMEOUT_MS: positiveMs(60_000),
  /** Streaming: longest silence allowed between two upstream chunks. */
  STREAM_IDLE_TIMEOUT_MS: positiveMs(30_000),
  /** Streaming: send an SSE comment (": ping") after this long without writing to the client. */
  STREAM_HEARTBEAT_MS: positiveMs(15_000),
  /** Whole request, including every retry and fallback (and the full stream). */
  REQUEST_TIMEOUT_MS: positiveMs(300_000),

  // --- Retries & circuit breaker ---
  /** Retries per provider route after the first attempt (0 = no retries). */
  RETRY_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(2),
  RETRY_BASE_DELAY_MS: positiveMs(200),
  RETRY_MAX_DELAY_MS: positiveMs(5_000),
  /** Longest Retry-After the gateway will wait; a longer one moves straight to the next route. */
  RETRY_AFTER_MAX_MS: positiveMs(10_000),
  /** Failures within CIRCUIT_WINDOW_MS that open a provider's circuit. */
  CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CIRCUIT_WINDOW_MS: positiveMs(60_000),
  /** How long an open circuit skips the provider before letting a probe through (half-open). */
  CIRCUIT_COOLDOWN_MS: positiveMs(30_000),
  /** Successful probes needed to close a half-open circuit. */
  CIRCUIT_SUCCESS_THRESHOLD: z.coerce.number().int().positive().default(2),

  // --- Rate limits, budgets, pricing ---
  /** Requests per minute for keys without their own limit. */
  RATE_LIMIT_DEFAULT_RPM: z.coerce.number().int().positive().default(60),
  /** Tokens per minute for keys without their own limit. */
  RATE_LIMIT_DEFAULT_TPM: z.coerce.number().int().positive().default(200_000),
  RATE_LIMIT_WINDOW_MS: positiveMs(60_000),
  /** What happens when Redis (or the spend source for budgets) is unreachable. */
  RATE_LIMIT_FAILURE_MODE: z.enum(['fail_open', 'fail_closed']).default('fail_open'),
  /** Price used for models with no price row. Unset = the highest price in the table. */
  DEFAULT_PRICE_INPUT_PER_MTOK: price.optional(),
  DEFAULT_PRICE_OUTPUT_PER_MTOK: price.optional(),

  // --- Cache ---
  CACHE_ENABLED: z.stringbool().default(true),
  CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  CACHE_MAX_ENTRIES_PER_TENANT: z.coerce.number().int().positive().default(10_000),
  /** Requests with a higher temperature are not cached (absent = cacheable). */
  CACHE_MAX_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.3),
  /** Semantic hit threshold (cosine similarity) for tenants without their own. */
  CACHE_SIMILARITY_THRESHOLD: z.coerce.number().min(0).max(1).default(DEFAULT_SIMILARITY_THRESHOLD),
  /** Earlier messages embedded together with the last user message. */
  CACHE_CONTEXT_MESSAGES: z.coerce.number().int().min(0).max(20).default(2),
  /** Single-flight: how long the first request holds the lock, and how long others wait. */
  CACHE_LOCK_TTL_MS: positiveMs(30_000),
  CACHE_LOCK_WAIT_MS: positiveMs(5_000),
  /** A Redis or Qdrant cache call slower than this is treated as a miss (fail open). */
  CACHE_OP_TIMEOUT_MS: positiveMs(1_000),
  /** Semantic cache embeddings, with the provider's gateway-wide credential. none = exact cache only. */
  EMBEDDING_PROVIDER: z.enum(['none', 'openai', 'gemini', 'mock']).default('none'),
  /** Defaults: openai text-embedding-3-small, gemini text-embedding-004, mock mock-embed. */
  EMBEDDING_MODEL: z.string().min(1).max(256).optional(),
  EMBEDDING_TIMEOUT_MS: positiveMs(2_000),
  QDRANT_COLLECTION: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be letters, digits, _ or -').default('tokenguard_cache'),
  QDRANT_TIMEOUT_MS: positiveMs(1_000),

  /**
   * Cost routing (model: "auto"): model ids per tier, comma-separated, tried in order. All
   * empty = "auto" answers 400 auto_routing_not_configured.
   */
  ROUTING_CHEAP_MODELS: modelList,
  ROUTING_STANDARD_MODELS: modelList,
  ROUTING_STRONG_MODELS: modelList,

  /** PII redaction before requests leave the gateway (per tenant: PATCH /admin/tenants/:id). */
  PII_ENABLED: z.stringbool().default(true),
  /** Comma-separated: email, phone, aadhaar, pan, card. */
  PII_DETECTORS: z
    .string()
    .default('email,phone,aadhaar,pan,card')
    .transform((s) => [...new Set(s.split(',').map((d) => d.trim().toUpperCase()).filter(Boolean))])
    .pipe(z.array(z.enum(PII_TYPES))),

  // --- Usage pipeline (ClickHouse) ---
  USAGE_FLUSH_INTERVAL_MS: positiveMs(1_000),
  USAGE_BATCH_SIZE: z.coerce.number().int().positive().max(100_000).default(500),
  /** Events kept in memory while ClickHouse is down, before spilling to Redis. */
  USAGE_BUFFER_MAX: z.coerce.number().int().positive().default(50_000),
  /** Events kept in the Redis spill list; beyond this the oldest are dropped (and counted). */
  USAGE_SPILL_MAX: z.coerce.number().int().positive().default(500_000),

  // --- Auth caches ---
  KEY_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  KEY_NEGATIVE_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(10),
  /** How long models and provider credentials are cached in process memory. */
  REGISTRY_CACHE_TTL_MS: positiveMs(30_000),

  ADMIN_TOKEN: z.string().min(32, 'must be at least 32 characters'),
  MASTER_KEY: z
    .string()
    .transform((value, ctx) => {
      const key = decodeMasterKey(value);
      if (!key) {
        ctx.addIssue({ code: 'custom', message: 'must be 32 bytes encoded as 64 hex chars or base64' });
        return z.NEVER;
      }
      return key;
    }),

  // --- Accounts (Phase 8): web app sign-in with Firebase Authentication ---
  /** Turns on /api/auth and /api/app. Unset = no accounts (the API-key gateway works alone). */
  FIREBASE_PROJECT_ID: z.string().regex(/^[a-z0-9-]{4,40}$/, 'must be a Firebase project id').optional(),
  /** Service account JSON for firebase-admin (production). Not needed with the Auth Emulator. */
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  /** host:port of the Firebase Auth Emulator (development and tests only). */
  FIREBASE_AUTH_EMULATOR_HOST: z.string().optional(),
  /** Browser origins of the web app (CSRF Origin check, invite links use the first). */
  WEB_ORIGINS: z
    .string()
    .default('')
    .transform((s, ctx) => {
      const list = [...new Set(s.split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean))];
      for (const origin of list) {
        try {
          if (new URL(origin).origin !== origin) throw new Error('not an origin');
        } catch {
          ctx.addIssue({ code: 'custom', message: 'must be comma-separated origins like https://app.example.com' });
          return z.NEVER;
        }
      }
      return list;
    }),
  /**
   * Shared with the web app's server: lets its /api proxy pass on the browser's IP (per-IP limits
   * would otherwise see only the web server). At least 32 characters; unset = not trusted.
   */
  WEB_PROXY_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
  /** Sentry error reporting (off when unset). Events are scrubbed of secrets and personal data. */
  SENTRY_DSN: z.url({ protocol: /^https$/ }).optional(),
  SENTRY_ENVIRONMENT: z.string().trim().min(1).max(64).optional(),
  /** Sign-in and session requests per IP per minute. */
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
  /** Invitations one user can send per hour (also per organization). */
  INVITES_PER_HOUR: z.coerce.number().int().positive().default(20),

  // --- Public demo (Phase 10): a playground without sign-in, on one demo org ---
  DEMO_MODE: z.stringbool().default(false),
  /** The demo organization (created on first use; disable it in /admin to stop the demo). */
  DEMO_ORG_NAME: z.string().trim().min(1).max(100).default('Public demo'),
  /** Models the demo may use. */
  DEMO_MODELS: csv.default(['auto']).pipe(z.array(z.string().min(1).max(128)).min(1)),
  DEMO_RPM_PER_IP: z.coerce.number().int().positive().max(600).default(5),
  DEMO_DAILY_PER_IP: z.coerce.number().int().positive().max(10_000).default(30),
  DEMO_MAX_TOKENS: z.coerce.number().int().positive().max(4096).default(256),
  DEMO_MAX_PROMPT_CHARS: z.coerce.number().int().positive().max(32_000).default(2000),
  /** Monthly spend cap of the demo org, in USD. */
  DEMO_MONTHLY_BUDGET_USD: z.coerce.number().positive().max(10_000).default(5),

  // --- Plans and billing (Phase 11): Razorpay Subscriptions ---
  /** Team plan prices in paise (₹1 = 100 paise). Razorpay plans must charge the same. */
  PLAN_TEAM_MONTHLY_PAISE: z.coerce.number().int().positive().max(100_000_000).default(DEFAULT_TEAM_PRICES.monthly),
  PLAN_TEAM_YEARLY_PAISE: z.coerce.number().int().positive().max(1_000_000_000).default(DEFAULT_TEAM_PRICES.yearly),
  /** rzp_test_… (test mode) or rzp_live_…. All Razorpay settings unset = billing off. */
  RAZORPAY_KEY_ID: z.string().regex(/^rzp_(test|live)_[A-Za-z0-9]{6,40}$/, 'must look like rzp_test_… or rzp_live_…').optional(),
  RAZORPAY_KEY_SECRET: z.string().min(8, 'must be at least 8 characters').optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(8, 'must be at least 8 characters').optional(),
  RAZORPAY_PLAN_TEAM_MONTHLY: z.string().regex(/^plan_[A-Za-z0-9]{6,40}$/, 'must be a Razorpay plan id (plan_…)').optional(),
  RAZORPAY_PLAN_TEAM_YEARLY: z.string().regex(/^plan_[A-Za-z0-9]{6,40}$/, 'must be a Razorpay plan id (plan_…)').optional(),
  RAZORPAY_API_URL: z.url({ protocol: /^https?$/ }).default('https://api.razorpay.com/v1'),
  /** Live keys (rzp_live_…) take real money: refused unless this is set on purpose. */
  RAZORPAY_LIVE_MODE: z.stringbool().default(false),
  /** Printed on invoices. With a GSTIN the invoice shows the 18% GST breakup. */
  BILLING_LEGAL_NAME: z.string().trim().min(1).max(200).default('TokenGuard'),
  BILLING_ADDRESS: z.string().trim().max(500).optional(),
  BILLING_GSTIN: z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'must be a 15-character GSTIN').optional(),
  /** Runs the billing reconcile (hourly) and usage retention (daily) jobs in this process. */
  JOBS_ENABLED: z.stringbool().default(true),

  // --- Email (Resend). Unset = no email; links are shown instead and nothing fails. ---
  RESEND_API_KEY: z.string().regex(/^re_[A-Za-z0-9_]{8,}$/, 'must be a Resend API key (re_…)').optional(),
  RESEND_API_URL: z.url({ protocol: /^https?$/ }).default('https://api.resend.com'),
  /** Sender, e.g. "TokenGuard <noreply@example.com>" (the domain must be verified in Resend). */
  EMAIL_FROM: z.string().trim().min(3).max(200).optional(),
  /** Where Enterprise contact requests are sent. */
  SALES_NOTIFY_EMAIL: z.email().optional(),

  // --- Enterprise contact form ---
  CONTACT_PER_HOUR: z.coerce.number().int().positive().max(100).default(3),
  CONTACT_PER_DAY: z.coerce.number().int().positive().max(1000).default(10),

  // --- SSO (Identity Platform OIDC/SAML), off by default ---
  SSO_ENABLED: z.stringbool().default(false),
}).superRefine((env, ctx) => {
  const razorpay = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'RAZORPAY_PLAN_TEAM_MONTHLY', 'RAZORPAY_PLAN_TEAM_YEARLY'] as const;
  const set = razorpay.filter((k) => env[k] !== undefined);
  if (set.length > 0 && set.length < razorpay.length) {
    for (const k of razorpay.filter((name) => env[name] === undefined)) ctx.addIssue({ code: 'custom', path: [k], message: 'is required when any RAZORPAY_* setting is set' });
  }
  if (set.length === razorpay.length && env.RAZORPAY_PLAN_TEAM_MONTHLY === env.RAZORPAY_PLAN_TEAM_YEARLY) {
    ctx.addIssue({ code: 'custom', path: ['RAZORPAY_PLAN_TEAM_YEARLY'], message: 'must differ from RAZORPAY_PLAN_TEAM_MONTHLY' });
  }
  const live = env.RAZORPAY_KEY_ID?.startsWith('rzp_live_') ?? false;
  if (live && !env.RAZORPAY_LIVE_MODE) {
    ctx.addIssue({ code: 'custom', path: ['RAZORPAY_KEY_ID'], message: 'is a live key; set RAZORPAY_LIVE_MODE=true to charge real payments' });
  }
  if (!live && env.RAZORPAY_LIVE_MODE) {
    ctx.addIssue({ code: 'custom', path: ['RAZORPAY_LIVE_MODE'], message: 'needs a live RAZORPAY_KEY_ID (rzp_live_…)' });
  }
  if (set.length > 0 && !env.FIREBASE_PROJECT_ID) {
    ctx.addIssue({ code: 'custom', path: ['FIREBASE_PROJECT_ID'], message: 'is required for billing (only signed-in org owners can subscribe)' });
  }
  if (env.RESEND_API_KEY && !env.EMAIL_FROM) ctx.addIssue({ code: 'custom', path: ['EMAIL_FROM'], message: 'is required when RESEND_API_KEY is set' });
  if (env.SSO_ENABLED && !env.FIREBASE_PROJECT_ID) ctx.addIssue({ code: 'custom', path: ['FIREBASE_PROJECT_ID'], message: 'is required when SSO_ENABLED is on' });
  if (env.DEMO_MODE && env.WEB_ORIGINS.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['WEB_ORIGINS'], message: 'is required when DEMO_MODE is on (the demo only answers the web app)' });
  }
  if (env.FIREBASE_PROJECT_ID && env.WEB_ORIGINS.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['WEB_ORIGINS'], message: 'is required when FIREBASE_PROJECT_ID is set' });
  }
  if (env.NODE_ENV === 'production') {
    if (env.TRUST_PROXY === true) {
      ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY'], message: 'must be a hop count or proxy addresses in production (true lets any client choose its IP)' });
    }
    for (const [name, list] of [['CORS_ORIGINS', env.CORS_ORIGINS], ['WEB_ORIGINS', env.WEB_ORIGINS]] as const) {
      if (list.some((o) => o === '*' || !o.startsWith('https://'))) ctx.addIssue({ code: 'custom', path: [name], message: 'must list https:// origins only in production' });
    }
  }
  if (env.NODE_ENV === 'production' && env.FIREBASE_AUTH_EMULATOR_HOST) {
    ctx.addIssue({ code: 'custom', path: ['FIREBASE_AUTH_EMULATOR_HOST'], message: 'must not be set in production (it accepts unsigned tokens)' });
  }
  if (env.NODE_ENV === 'production' && (env.FIREBASE_PROJECT_ID || env.DEMO_MODE) && !env.WEB_PROXY_SECRET) {
    ctx.addIssue({ code: 'custom', path: ['WEB_PROXY_SECRET'], message: "is required in production with the web app (otherwise per-IP limits see only the web server's address)" });
  }
  if (env.NODE_ENV === 'production' && env.FIREBASE_PROJECT_ID && !env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    ctx.addIssue({ code: 'custom', path: ['FIREBASE_SERVICE_ACCOUNT_JSON'], message: 'is required in production when FIREBASE_PROJECT_ID is set' });
  }
});

export type Config = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Validates the environment. Throws ConfigError listing every problem.
 * Issue messages only name the variable and the rule, never the value, so secrets are not echoed.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const name = issue.path.join('.') || '(root)';
      const missing = issue.code === 'invalid_type' && issue.message.includes('received undefined');
      const message = missing ? 'is required' : issue.message;
      return `${name}: ${message}`;
    });
    throw new ConfigError(issues);
  }
  return result.data;
}
