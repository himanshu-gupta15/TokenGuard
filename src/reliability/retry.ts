/**
 * Which provider failures are retried, and how long to wait first.
 * Retried: network errors, timeouts, 429 and 5xx. Never: 400, 401, 403, 404 (and other 4xx),
 * malformed bodies (they move to the next route instead) and client aborts.
 */
import type { ProviderError } from '../providers/types.js';

export interface RetryPolicy {
  /** Retries per route after the first attempt. */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** A Retry-After longer than this is not waited for: the route is given up instead. */
  retryAfterMaxMs: number;
}

export function isRetryable(err: ProviderError): boolean {
  switch (err.kind) {
    case 'network':
    case 'timeout':
      return true;
    case 'http':
      return err.status === 429 || (err.status !== undefined && err.status >= 500);
    case 'malformed':
    case 'aborted':
      return false;
  }
}

/** Exponential backoff with full jitter: uniform in [0, min(max, base * 2^retry)]. */
export function backoffDelay(retry: number, policy: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>, random = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** retry);
  return Math.floor(random() * ceiling);
}

/**
 * How long to wait before retry number `retry` (0-based), or null if the failure must not be
 * retried. Retry-After from the provider wins over backoff when present.
 */
export function retryDelay(err: ProviderError, retry: number, policy: RetryPolicy, random = Math.random): number | null {
  if (retry >= policy.maxRetries || !isRetryable(err)) return null;
  if (err.retryAfter !== undefined) {
    const ms = Math.ceil(err.retryAfter * 1000);
    return ms > policy.retryAfterMaxMs ? null : ms;
  }
  return backoffDelay(retry, policy, random);
}
