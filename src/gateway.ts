import type { Router } from 'express';
import type { Agent } from 'undici';
import { Authenticator } from './auth/authenticator.js';
import type { KeyCache } from './auth/keyCache.js';
import type { Config } from './config.js';
import { SecretBox } from './crypto/secretBox.js';
import type { Store } from './db/store.js';
import type { StreamRegistry } from './lifecycle.js';
import type { Logger } from './logger.js';
import { createProviderAgent } from './providers/http.js';
import { createAdapters, ProviderRegistry, type ProviderBaseUrls } from './providers/registry.js';
import { CircuitBreaker } from './reliability/circuitBreaker.js';
import { adminRouter } from './routes/admin.js';
import { chatRouter } from './routes/chat.js';
import { modelsRouter } from './routes/models.js';

export type GatewayConfig = Pick<
  Config,
  | 'ADMIN_TOKEN'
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
>;

export interface Gateway {
  routes: Router[];
  authenticator: Authenticator;
  registry: ProviderRegistry;
  secretBox: SecretBox;
  breaker: CircuitBreaker;
  /** Provider connection pool; close it on shutdown. */
  agent: Agent;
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
  const routes = [
    chatRouter({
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
    }),
    modelsRouter({ authenticator, registry }),
    adminRouter({
      adminToken: config.ADMIN_TOKEN,
      store,
      keyCache,
      secretBox,
      registry,
      keyCacheTtlSeconds: config.KEY_CACHE_TTL_SECONDS,
    }),
  ];
  return { routes, authenticator, registry, secretBox, breaker, agent };
}
