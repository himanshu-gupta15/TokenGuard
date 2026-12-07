/**
 * Runs one request against a model's routes in order: retries per route (backoff with full
 * jitter, or Retry-After), circuit breaker per provider credential, then the next route.
 *
 * - Client errors (provider 400/413/422) stop everything: another provider would reject the
 *   same request, and the client needs to see why.
 * - Retries and waits never go past the request deadline.
 * - An attempt "succeeds" when the caller's `attempt` resolves. For streams that is the first
 *   chunk: after that the response is committed and no fallback is possible.
 */
import type { ModelRoute } from '../db/store.js';
import { ApiError } from '../errors.js';
import type { Logger } from '../logger.js';
import { toClientError } from '../providers/errors.js';
import { ProviderError, type ProviderTarget } from '../providers/types.js';
import type { CircuitBreaker } from './circuitBreaker.js';
import { retryDelay, type RetryPolicy } from './retry.js';
import { abortCause, sleep } from './timeouts.js';

export interface CandidateRoute {
  route: ModelRoute;
  /** Position in the model's chain (0 = primary). */
  position: number;
}

/** What happened on one route. Safe to log: no keys, no prompts. */
export interface RouteLog {
  provider: string;
  upstreamModel: string;
  position: number;
  outcome: 'ok' | 'failed' | 'skipped';
  reason: string;
  attempts: number;
}

/**
 * The provider of the last route that was actually called (not skipped), or '' if none was.
 * A failed request is charged to it in usage events, so per-provider error rates see failures.
 */
export function lastCalledProvider(routes: RouteLog[]): string {
  for (let i = routes.length - 1; i >= 0; i--) {
    const r = routes[i];
    if (r && r.attempts > 0) return r.provider;
  }
  return '';
}

export interface FallbackOptions<T> {
  modelId: string;
  candidates: CandidateRoute[];
  resolve: (route: ModelRoute) => Promise<ProviderTarget>;
  attempt: (target: ProviderTarget, signal: AbortSignal) => Promise<T>;
  /** Aborts on client disconnect (any reason) or the request deadline (GatewayTimeout 'request'). */
  signal: AbortSignal;
  deadlineAt: number;
  breaker: CircuitBreaker;
  retry: RetryPolicy;
  logger: Logger;
  random?: () => number;
  now?: () => number;
}

export interface FallbackSuccess<T> {
  value: T;
  target: ProviderTarget;
  position: number;
  retries: number;
  routes: RouteLog[];
}

export class FallbackError extends Error {
  constructor(
    public readonly apiError: ApiError,
    public readonly routes: RouteLog[],
    public readonly retries: number,
    /** True when the client went away (nothing to send). */
    public readonly cancelled: boolean,
  ) {
    super(apiError.message);
    this.name = 'FallbackError';
  }
}

const isClientError = (err: ProviderError) => err.kind === 'http' && (err.status === 400 || err.status === 413 || err.status === 422);

/** Failures that say something about the provider's health (and count for its circuit). */
function countsAgainstProvider(err: ProviderError): boolean {
  switch (err.kind) {
    case 'network':
    case 'malformed':
      return true;
    case 'timeout':
      return err.timeoutPhase !== 'request';
    case 'http':
      return err.status === 429 || (err.status !== undefined && err.status >= 500);
    case 'aborted':
      return false;
  }
}

function describe(err: ProviderError): string {
  switch (err.kind) {
    case 'http':
      return `HTTP ${err.status ?? 'error'}`;
    case 'timeout':
      return `timeout (${err.timeoutPhase ?? 'attempt'})`;
    case 'network':
      return 'network error';
    case 'malformed':
      return 'malformed response';
    case 'aborted':
      return 'cancelled';
  }
}

function summary(routes: RouteLog[]): string {
  return routes
    .map((r) => {
      const where = `${r.provider}/${r.upstreamModel}`;
      if (r.outcome === 'skipped') return `${where} (skipped: ${r.reason})`;
      return `${where} (${r.reason}${r.attempts > 1 ? ` after ${r.attempts} attempts` : ''})`;
    })
    .join(', ');
}

export async function runWithFallback<T>(options: FallbackOptions<T>): Promise<FallbackSuccess<T>> {
  const { breaker, signal, logger } = options;
  const now = options.now ?? Date.now;
  const routes: RouteLog[] = [];
  let retries = 0;
  let last: ProviderError | ApiError | undefined;
  const circuitWaits: number[] = [];

  const fail = (apiError: ApiError, cancelled = false) => new FallbackError(apiError, routes, retries, cancelled);
  const stopped = (provider: ProviderError['provider']) => {
    const cause = abortCause(signal);
    if (cause === 'aborted') return fail(toClientError(new ProviderError(provider, 'aborted', 'request aborted')), true);
    return fail(
      new ApiError(504, `The request did not complete in time. Tried: ${summary(routes)}.`, 'server_error', 'request_timeout'),
    );
  };

  for (const { route, position } of options.candidates) {
    if (signal.aborted) throw stopped(route.provider);
    const log: RouteLog = { provider: route.provider, upstreamModel: route.upstreamModel, position, outcome: 'skipped', reason: '', attempts: 0 };
    routes.push(log);

    let target: ProviderTarget;
    try {
      target = await options.resolve(route);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      log.reason = err.code ?? 'unavailable';
      last = err;
      continue;
    }

    for (let retry = 0; ; retry++) {
      const decision = breaker.acquire(target.circuitKey);
      if (!decision.allowed) {
        if (log.attempts === 0) {
          log.reason = 'circuit open';
          circuitWaits.push(decision.retryAfterMs);
        }
        break;
      }
      log.attempts++;
      try {
        const value = await options.attempt(target, signal);
        breaker.success(decision.permit);
        log.outcome = 'ok';
        log.reason = 'ok';
        return { value, target, position, retries, routes };
      } catch (raw) {
        if (!(raw instanceof ProviderError)) {
          breaker.release(decision.permit);
          throw raw;
        }
        const err = raw;
        if (countsAgainstProvider(err)) breaker.failure(decision.permit);
        else breaker.release(decision.permit);
        log.outcome = 'failed';
        log.reason = describe(err);
        last = err;

        if (err.kind === 'aborted' || (err.kind === 'timeout' && err.timeoutPhase === 'request') || signal.aborted) {
          throw stopped(route.provider);
        }
        if (isClientError(err)) throw fail(toClientError(err));

        const delay = retryDelay(err, retry, options.retry, options.random);
        if (delay === null || now() + delay >= options.deadlineAt) break;
        logger.info({ provider: route.provider, upstreamModel: route.upstreamModel, retry: retry + 1, delayMs: delay, reason: log.reason }, 'retrying provider');
        await sleep(delay, signal);
        if (signal.aborted) throw stopped(route.provider);
        retries++;
      }
    }
  }

  // Every route failed or was skipped.
  if (routes.length > 0 && routes.every((r) => r.reason === 'circuit open')) {
    const wait = Math.max(1, Math.ceil(Math.min(...circuitWaits) / 1000));
    throw fail(
      new ApiError(
        503,
        `Every provider for model '${options.modelId}' is temporarily unavailable (circuit open). Tried: ${summary(routes)}.`,
        'service_unavailable_error',
        'providers_unavailable',
        null,
        { 'Retry-After': String(wait) },
      ),
    );
  }
  if (routes.length === 1 && last) throw fail(last instanceof ApiError ? last : toClientError(last));
  throw fail(new ApiError(502, `All providers failed for model '${options.modelId}'. Tried: ${summary(routes)}.`, 'server_error', 'all_providers_failed'));
}
