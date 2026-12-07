import { describe, expect, it, vi } from 'vitest';
import type { ModelRoute } from '../../src/db/store.js';
import type { ApiError } from '../../src/errors.js';
import { createLogger } from '../../src/logger.js';
import { ProviderError, type ProviderTarget } from '../../src/providers/types.js';
import { CircuitBreaker } from '../../src/reliability/circuitBreaker.js';
import { FallbackError, runWithFallback, type FallbackOptions } from '../../src/reliability/fallback.js';
import { backoffDelay, isRetryable, retryDelay, type RetryPolicy } from '../../src/reliability/retry.js';
import { GatewayTimeout } from '../../src/reliability/timeouts.js';

const policy: RetryPolicy = { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 1000, retryAfterMaxMs: 5000 };
const http = (status: number, retryAfter?: number) => new ProviderError('mock', 'http', `HTTP ${status}`, status, retryAfter);

describe('retry policy', () => {
  it('retries only network errors, timeouts, 429 and 5xx', () => {
    expect(isRetryable(new ProviderError('mock', 'network', 'x'))).toBe(true);
    expect(isRetryable(new ProviderError('mock', 'timeout', 'x'))).toBe(true);
    for (const s of [429, 500, 502, 503, 504]) expect(isRetryable(http(s)), String(s)).toBe(true);
    for (const s of [400, 401, 403, 404, 409, 413, 422]) expect(isRetryable(http(s)), String(s)).toBe(false);
    expect(isRetryable(new ProviderError('mock', 'malformed', 'x'))).toBe(false);
    expect(isRetryable(new ProviderError('mock', 'aborted', 'x'))).toBe(false);
  });

  it('exponential backoff with full jitter stays within [0, min(max, base * 2^n)]', () => {
    for (let n = 0; n < 8; n++) {
      const ceiling = Math.min(1000, 100 * 2 ** n);
      expect(backoffDelay(n, policy, () => 0)).toBe(0);
      expect(backoffDelay(n, policy, () => 0.999999)).toBe(ceiling - 1);
      for (let i = 0; i < 50; i++) {
        const d = backoffDelay(n, policy);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThan(ceiling);
      }
    }
  });

  it('Retry-After wins over backoff, and a Retry-After above the cap means "do not retry"', () => {
    expect(retryDelay(http(429, 2), 0, policy, () => 0)).toBe(2000);
    expect(retryDelay(http(503, 0.5), 1, policy, () => 0)).toBe(500);
    expect(retryDelay(http(429, 6), 0, policy)).toBeNull();
  });

  it('stops after maxRetries', () => {
    expect(retryDelay(http(500), 0, policy, () => 0.5)).toBe(50);
    expect(retryDelay(http(500), 1, policy, () => 0.5)).toBe(100);
    expect(retryDelay(http(500), 2, policy, () => 0.5)).toBeNull();
    expect(retryDelay(http(400), 0, policy)).toBeNull();
  });
});

describe('circuit breaker', () => {
  const options = { failureThreshold: 3, windowMs: 1000, cooldownMs: 5000, successThreshold: 2 };
  const setup = () => {
    let t = 0;
    const breaker = new CircuitBreaker(options, () => t);
    return { breaker, advance: (ms: number) => (t += ms) };
  };
  const fail = (b: CircuitBreaker) => {
    const d = b.acquire('p');
    if (!d.allowed) throw new Error('denied');
    b.failure(d.permit);
  };

  it('opens after N failures within the window and then skips the provider immediately', () => {
    const { breaker } = setup();
    fail(breaker);
    fail(breaker);
    expect(breaker.state('p')).toBe('closed');
    fail(breaker);
    expect(breaker.state('p')).toBe('open');
    const decision = breaker.acquire('p');
    expect(decision).toEqual({ allowed: false, retryAfterMs: 5000 });
    expect(breaker.state('other')).toBe('closed'); // per provider
  });

  it('failures older than the window do not count', () => {
    const { breaker, advance } = setup();
    fail(breaker);
    fail(breaker);
    advance(1500);
    fail(breaker);
    expect(breaker.state('p')).toBe('closed');
  });

  it('half-open after the cooldown: one probe at a time; enough successes close it', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) fail(breaker);
    advance(5000);
    expect(breaker.state('p')).toBe('half_open');
    const probe = breaker.acquire('p');
    expect(probe).toMatchObject({ allowed: true, permit: { probe: true } });
    expect(breaker.acquire('p').allowed).toBe(false); // a second request while the probe is out
    if (!probe.allowed) throw new Error();
    breaker.success(probe.permit);
    expect(breaker.state('p')).toBe('half_open');
    const second = breaker.acquire('p');
    if (!second.allowed) throw new Error();
    breaker.success(second.permit);
    expect(breaker.state('p')).toBe('closed');
  });

  it('a failed probe opens the circuit again for a full cooldown', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) fail(breaker);
    advance(5000);
    fail(breaker);
    expect(breaker.state('p')).toBe('open');
    advance(4999);
    expect(breaker.acquire('p').allowed).toBe(false);
    advance(1);
    expect(breaker.acquire('p').allowed).toBe(true);
  });

  it('a released probe (client left) lets the next request probe', () => {
    const { breaker, advance } = setup();
    for (let i = 0; i < 3; i++) fail(breaker);
    advance(5000);
    const probe = breaker.acquire('p');
    if (!probe.allowed) throw new Error();
    breaker.release(probe.permit);
    expect(breaker.acquire('p').allowed).toBe(true);
  });
});

describe('runWithFallback', () => {
  const route = (provider: ModelRoute['provider'], upstreamModel: string): ModelRoute => ({
    provider,
    upstreamModel,
    contextWindow: 8192,
    maxOutputTokens: null,
    supportsTools: true,
    supportsVision: true,
    supportsJsonMode: true,
  });
  const target = (r: ModelRoute): ProviderTarget => ({
    provider: r.provider,
    modelId: 'm',
    upstreamModel: r.upstreamModel,
    baseUrl: 'http://x',
    apiKey: 'sk-secret-key',
    circuitKey: r.provider,
  });
  const silent = createLogger({ level: 'silent' });

  function options(
    attempt: (t: ProviderTarget) => Promise<string>,
    overrides: Partial<FallbackOptions<string>> = {},
  ): FallbackOptions<string> {
    const routes = [route('groq', 'llama'), route('openrouter', 'meta-llama/llama'), route('gemini', 'gemini-2.5-flash')];
    return {
      modelId: 'llama',
      candidates: routes.map((r, position) => ({ route: r, position })),
      resolve: async (r) => target(r),
      attempt: (t) => attempt(t),
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 60_000,
      breaker: new CircuitBreaker({ failureThreshold: 100, windowMs: 1000, cooldownMs: 1000, successThreshold: 1 }),
      retry: { ...policy, baseDelayMs: 1, maxDelayMs: 1 },
      logger: silent,
      random: () => 0,
      ...overrides,
    };
  }

  const fallbackError = async (p: Promise<unknown>): Promise<FallbackError> => {
    const err = await p.catch((e: unknown) => e);
    if (!(err instanceof FallbackError)) throw new Error(`expected FallbackError, got ${String(err)}`);
    return err;
  };

  it('first route succeeds: no retries, no fallback', async () => {
    const result = await runWithFallback(options(async (t) => t.provider));
    expect(result).toMatchObject({ value: 'groq', position: 0, retries: 0 });
  });

  it('retries a 5xx on the same route, then succeeds', async () => {
    const calls: string[] = [];
    const result = await runWithFallback(
      options(async (t) => {
        calls.push(t.provider);
        if (calls.length < 3) throw http(503);
        return 'ok';
      }),
    );
    expect(calls).toEqual(['groq', 'groq', 'groq']);
    expect(result).toMatchObject({ position: 0, retries: 2 });
  });

  it('moves to the next route after retries run out, and reports the fallback position', async () => {
    const calls: string[] = [];
    const result = await runWithFallback(
      options(async (t) => {
        calls.push(t.provider);
        if (t.provider === 'groq') throw http(500);
        return t.provider;
      }),
    );
    expect(calls).toEqual(['groq', 'groq', 'groq', 'openrouter']);
    expect(result).toMatchObject({ value: 'openrouter', position: 1, retries: 2 });
  });

  it('401/403/404 and malformed bodies are not retried but do fall back', async () => {
    for (const err of [http(401), http(403), http(404), new ProviderError('groq', 'malformed', 'bad', 200)]) {
      const calls: string[] = [];
      const result = await runWithFallback(
        options(async (t) => {
          calls.push(t.provider);
          if (t.provider === 'groq') throw err;
          return t.provider;
        }),
      );
      expect(calls).toEqual(['groq', 'openrouter']);
      expect(result.value).toBe('openrouter');
    }
  });

  it('a provider 400 stops everything: no retry, no fallback, the client sees a 400', async () => {
    const calls: string[] = [];
    const err = await fallbackError(
      runWithFallback(
        options(async (t) => {
          calls.push(t.provider);
          throw http(400);
        }),
      ),
    );
    expect(calls).toEqual(['groq']);
    expect(err.apiError.status).toBe(400);
    expect(err.apiError.code).toBe('provider_invalid_request');
  });

  it('all providers fail -> 502 listing every provider tried, without secrets', async () => {
    const err = await fallbackError(
      runWithFallback(
        options(async (t) => {
          if (t.provider === 'gemini') throw new ProviderError('gemini', 'timeout', 'timed out', undefined, undefined, undefined, 'ttft');
          throw http(503);
        }),
      ),
    );
    expect(err.apiError.status).toBe(502);
    expect(err.apiError.code).toBe('all_providers_failed');
    expect(err.apiError.message).toContain('groq/llama (HTTP 503 after 3 attempts)');
    expect(err.apiError.message).toContain('openrouter/meta-llama/llama (HTTP 503 after 3 attempts)');
    expect(err.apiError.message).toContain('gemini/gemini-2.5-flash (timeout (ttft) after 3 attempts)');
    expect(err.apiError.message).not.toContain('sk-secret-key');
    expect(err.routes.map((r) => r.outcome)).toEqual(['failed', 'failed', 'failed']);
  });

  it('skips a route whose credentials are missing and records why', async () => {
    const { ApiError } = await import('../../src/errors.js');
    const result = await runWithFallback(
      options(async (t) => t.provider, {
        resolve: async (r) => {
          if (r.provider === 'groq') throw new ApiError(502, 'no creds', 'server_error', 'provider_not_configured');
          return target(r);
        },
      }),
    );
    expect(result.value).toBe('openrouter');
    expect(result.routes[0]).toMatchObject({ provider: 'groq', outcome: 'skipped', reason: 'provider_not_configured' });
  });

  it('skips a provider whose circuit is open, without calling it', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, windowMs: 1000, cooldownMs: 60_000, successThreshold: 1 });
    const d = breaker.acquire('groq');
    if (d.allowed) breaker.failure(d.permit);
    const attempt = vi.fn(async (t: ProviderTarget) => t.provider);
    const result = await runWithFallback(options(attempt, { breaker }));
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ value: 'openrouter', position: 1 });
    expect(result.routes[0]).toMatchObject({ outcome: 'skipped', reason: 'circuit open' });
  });

  it('every circuit open -> 503 providers_unavailable with Retry-After', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, windowMs: 1000, cooldownMs: 30_000, successThreshold: 1 });
    for (const p of ['groq', 'openrouter', 'gemini']) {
      const d = breaker.acquire(p);
      if (d.allowed) breaker.failure(d.permit);
    }
    const err = await fallbackError(runWithFallback(options(async () => 'never', { breaker })));
    expect(err.apiError.status).toBe(503);
    expect(err.apiError.code).toBe('providers_unavailable');
    expect(err.apiError.headers).toEqual({ 'Retry-After': '30' });
  });

  it('respects Retry-After before retrying (and does not retry past the deadline)', async () => {
    const times: number[] = [];
    const start = Date.now();
    await runWithFallback(
      options(async () => {
        times.push(Date.now() - start);
        if (times.length === 1) throw http(429, 0.3);
        return 'ok';
      }),
    );
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(290);

    // Retry-After of 2 s with only 1 s left: no retry on this route; next route right away.
    const calls: string[] = [];
    const t0 = Date.now();
    const result = await runWithFallback(
      options(
        async (t) => {
          calls.push(t.provider);
          if (t.provider === 'groq') throw http(429, 2);
          return t.provider;
        },
        { deadlineAt: Date.now() + 1000 },
      ),
    );
    expect(calls).toEqual(['groq', 'openrouter']);
    expect(result.value).toBe('openrouter');
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('a Retry-After above the cap skips straight to the next route', async () => {
    const calls: string[] = [];
    await runWithFallback(
      options(async (t) => {
        calls.push(t.provider);
        if (t.provider === 'groq') throw http(429, 60);
        return t.provider;
      }),
    );
    expect(calls).toEqual(['groq', 'openrouter']);
  });

  it('client abort ends the run as cancelled; the request deadline ends it as a 504', async () => {
    const client = new AbortController();
    const cancelled = await fallbackError(
      runWithFallback(
        options(
          async (t) => {
            client.abort();
            throw new ProviderError(t.provider, 'aborted', 'aborted');
          },
          { signal: client.signal },
        ),
      ),
    );
    expect(cancelled.cancelled).toBe(true);

    const deadline = new AbortController();
    const timedOut = await fallbackError(
      runWithFallback(
        options(
          async (t) => {
            deadline.abort(new GatewayTimeout('request'));
            throw new ProviderError(t.provider, 'timeout', 'out of time', undefined, undefined, undefined, 'request');
          },
          { signal: deadline.signal },
        ),
      ),
    );
    expect(timedOut.cancelled).toBe(false);
    expect((timedOut.apiError as ApiError).status).toBe(504);
    expect(timedOut.apiError.code).toBe('request_timeout');
  });

  it('a single route keeps its specific error code', async () => {
    const one = options(async () => {
      throw http(429);
    });
    one.candidates = one.candidates.slice(0, 1);
    const err = await fallbackError(runWithFallback(one));
    expect(err.apiError.code).toBe('provider_rate_limited');
  });
});
