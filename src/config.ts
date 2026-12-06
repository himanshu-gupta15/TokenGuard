import { z } from 'zod';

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

const positiveMs = (def: number) => z.coerce.number().int().positive().default(def);

const READY_COMPONENTS = ['redis', 'postgres', 'qdrant'] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: z.stringbool().default(false),
  /** Debug mode for prompt logging. Even when on, prompts must be PII-redacted before logging. */
  DEBUG_LOG_PROMPTS: z.stringbool().default(false),
  TRUST_PROXY: z.stringbool().default(false),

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
