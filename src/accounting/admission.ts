/**
 * Admission: the rate-limit and budget checks a request passes once (never per retry) before
 * any provider is called, and the settlement after it ends.
 *
 * admit() → Ticket. The ticket is settled exactly once:
 *   - settle(tokens, cost): the request produced tokens. The token window gets the actual count
 *     and the budget counters move from the reservation to the actual cost, even if that is
 *     higher (no max_tokens given: see README, Known limitations).
 *   - release(): nothing was generated (all providers failed, a 4xx before any token, cancelled
 *     before any token). Tokens and money go back; the request still counts toward the
 *     request limit, so failing requests cannot be used to bypass it.
 *
 * Redis or the spend source unreachable → RATE_LIMIT_FAILURE_MODE: fail_open serves the request
 * (with a loud, throttled warning); fail_closed answers 503.
 */
import type { AuthContext } from '../auth/authenticator.js';
import type { SpendSource } from '../db/clickhouse.js';
import { ApiError } from '../errors.js';
import type { Logger } from '../logger.js';
import { budgetMonth, monthRange, type BudgetScope, type BudgetStore } from './budget.js';
import { usdToMicros } from './pricing.js';
import type { RateDecision, RateLimiter, RateLimits } from './rateLimiter.js';

export type FailureMode = 'fail_open' | 'fail_closed';

export interface AdmissionConfig {
  defaultRpm: number;
  defaultTpm: number;
  windowMs: number;
  failureMode: FailureMode;
}

export interface AdmitInput {
  auth: AuthContext;
  /** Unique per request (request id plus a random suffix). */
  member: string;
  /** Prompt estimate plus the requested maximum output. */
  tokens: number;
  /** Worst-case cost in micro-dollars (0 for a cache hit). */
  reserveMicros: number;
}

const WARNING_INTERVAL_MS = 10_000;
const MAX_REBUILDS = 3;

export function rateLimitHeaders(d: RateDecision): Record<string, string> {
  return {
    'x-ratelimit-limit-requests': String(d.limitRequests),
    'x-ratelimit-remaining-requests': String(d.remainingRequests),
    'x-ratelimit-limit-tokens': String(d.limitTokens),
    'x-ratelimit-remaining-tokens': String(d.remainingTokens),
  };
}

const retryAfter = (ms: number) => String(Math.max(1, Math.ceil(ms / 1000)));

function rateLimitError(d: RateDecision, tokens: number): ApiError {
  const headers = { ...rateLimitHeaders(d), 'Retry-After': retryAfter(d.retryAfterMs) };
  if (d.rejection === 'too_large') {
    return new ApiError(
      429,
      `This request needs about ${tokens} tokens, more than this key's limit of ${d.limitTokens} tokens per minute. Lower max_tokens or shorten the prompt.`,
      'rate_limit_error',
      'request_too_large',
      null,
      headers,
    );
  }
  const what = d.rejection === 'tokens' ? `tokens per minute (limit ${d.limitTokens})` : `requests per minute (limit ${d.limitRequests})`;
  return new ApiError(429, `Rate limit reached for ${what}. Retry after ${headers['Retry-After']} s.`, 'rate_limit_error', 'rate_limit_exceeded', null, headers);
}

function budgetError(scope: BudgetScope, now: number): ApiError {
  const { end } = monthRange(budgetMonth(now));
  const owner = scope.kind === 'key' ? 'This API key' : 'This account';
  return new ApiError(429, `${owner} has reached its monthly budget. It resets at the start of next month (UTC).`, 'rate_limit_error', 'budget_exceeded', null, {
    'Retry-After': retryAfter(end - now),
  });
}

const unavailable = (what: string) =>
  new ApiError(503, `${what} is temporarily unavailable. Please retry.`, 'service_unavailable_error', 'rate_limit_unavailable', null, { 'Retry-After': '1' });

interface Reservation {
  month: string;
  scopes: BudgetScope[];
  micros: number;
}

export class Ticket {
  private settled = false;

  constructor(
    private readonly admission: Admission,
    private readonly keyId: string,
    private readonly member: string,
    /** False when the rate limiter was skipped (fail_open). */
    private readonly rateRecorded: boolean,
    private readonly reservation: Reservation | null,
    readonly headers: Record<string, string>,
  ) {}

  /** Records actual usage. Never throws. */
  settle(tokens: number, costMicros: number): Promise<void> {
    if (this.settled) return Promise.resolve();
    this.settled = true;
    return this.admission.settle(this.keyId, this.member, this.rateRecorded, this.reservation, tokens, costMicros);
  }

  /** Nothing was generated: give back tokens and money. Never throws. */
  release(): Promise<void> {
    return this.settle(0, 0);
  }
}

export class Admission {
  private readonly lastWarning = new Map<string, number>();

  constructor(
    private readonly limiter: RateLimiter,
    private readonly budgets: BudgetStore,
    private readonly spend: SpendSource | null,
    private readonly config: AdmissionConfig,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  limitsFor(auth: AuthContext): RateLimits {
    return { rpm: auth.rpmLimit ?? this.config.defaultRpm, tpm: auth.tpmLimit ?? this.config.defaultTpm, windowMs: this.config.windowMs };
  }

  /** Throws a 429 (rate limit or budget) or, with fail_closed, a 503. */
  async admit(input: AdmitInput): Promise<Ticket> {
    const { auth, member } = input;
    let decision: RateDecision | null = null;
    try {
      decision = await this.limiter.acquire(auth.keyId, member, input.tokens, this.limitsFor(auth));
    } catch (err) {
      this.failure('rate limiter', err);
    }
    if (decision && !decision.allowed) throw rateLimitError(decision, Math.ceil(input.tokens));
    const headers = decision ? rateLimitHeaders(decision) : {};

    let reservation: Reservation | null;
    try {
      reservation = await this.reserve(auth, input.reserveMicros);
    } catch (err) {
      if (decision) await this.reconcileTokens(auth.keyId, member, 0);
      throw err;
    }
    return new Ticket(this, auth.keyId, member, decision !== null, reservation, headers);
  }

  /** Called through Ticket. */
  async settle(keyId: string, member: string, rateRecorded: boolean, reservation: Reservation | null, tokens: number, costMicros: number): Promise<void> {
    if (rateRecorded) await this.reconcileTokens(keyId, member, tokens);
    if (reservation) {
      try {
        await this.budgets.adjust(reservation.month, reservation.scopes, costMicros - reservation.micros);
      } catch (err) {
        this.warn('budget counter could not be updated; it is rebuilt from ClickHouse when it expires', err);
      }
    }
  }

  private async reconcileTokens(keyId: string, member: string, tokens: number): Promise<void> {
    try {
      await this.limiter.reconcile(keyId, member, tokens);
    } catch (err) {
      this.warn('rate limit window could not be updated', err);
    }
  }

  /** Reserves on every budget the key and tenant have. null = nothing to reserve (or skipped). */
  private async reserve(auth: AuthContext, micros: number): Promise<Reservation | null> {
    const scopes: BudgetScope[] = [];
    if (auth.keyBudgetUsd !== null) scopes.push({ kind: 'key', id: auth.keyId, limitMicros: usdToMicros(auth.keyBudgetUsd) });
    if (auth.tenantBudgetUsd !== null) scopes.push({ kind: 'tenant', id: auth.tenantId, limitMicros: usdToMicros(auth.tenantBudgetUsd) });
    if (scopes.length === 0) return null;

    const now = this.now();
    const month = budgetMonth(now);
    for (let attempt = 0; attempt < MAX_REBUILDS; attempt++) {
      let result;
      try {
        result = await this.budgets.reserve(month, scopes, micros);
      } catch (err) {
        this.failure('budget store', err);
        return null;
      }
      if (result.kind === 'reserved') return { month, scopes, micros: Math.ceil(micros) };
      if (result.kind === 'exceeded') throw budgetError(result.scope, now);
      if (!(await this.rebuild(month, result.scope))) return null;
    }
    // Counters keep disappearing (e.g. Redis evicting them): treat like an outage.
    this.failure('budget store', new Error('budget counter missing after rebuild'));
    return null;
  }

  /** Recreates a missing counter from ClickHouse. False = skipped under fail_open. */
  private async rebuild(month: string, scope: BudgetScope): Promise<boolean> {
    try {
      if (!this.spend) throw new Error('no spend source configured');
      const { start, end } = monthRange(month);
      const spent = await this.spend.spendMicros(scope.kind, scope.id, start, end);
      await this.budgets.seed(month, scope, spent);
      this.logger.info({ scope: scope.kind, month }, 'budget counter rebuilt from recorded spend');
      return true;
    } catch (err) {
      this.failure('budget accounting', err);
      return false;
    }
  }

  /** fail_open: warn loudly and continue. fail_closed: throw 503. */
  private failure(what: string, err: unknown): void {
    if (this.config.failureMode === 'fail_closed') {
      this.logger.error({ component: what, error: err instanceof Error ? err.message : String(err) }, 'admission check unavailable; rejecting request (fail_closed)');
      throw unavailable(what === 'rate limiter' ? 'Rate limiting' : 'Budget checking');
    }
    this.warn(`${what} unavailable; serving WITHOUT this check (RATE_LIMIT_FAILURE_MODE=fail_open)`, err);
  }

  private warn(message: string, err: unknown): void {
    const now = Date.now();
    if (now - (this.lastWarning.get(message) ?? -Infinity) < WARNING_INTERVAL_MS) return;
    this.lastWarning.set(message, now);
    this.logger.warn({ error: err instanceof Error ? err.message : String(err) }, message);
  }
}
