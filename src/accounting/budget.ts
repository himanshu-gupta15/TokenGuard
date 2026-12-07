/**
 * Monthly USD budgets per key and per tenant (UTC calendar month).
 *
 * Spend is kept in Redis as integer micro-dollars, one counter per scope and month:
 *   tg:budget:{key|tenant}:<id>:<YYYY-MM>
 *
 * - A budget is exceeded once spend reaches it, or when the reservation would take it over.
 * - reserve() checks every scope and adds the reservation to all of them in one Lua script, so
 *   concurrent requests cannot overshoot a budget with their reservations.
 * - adjust() moves a counter by the difference between actual cost and reservation (or takes
 *   the whole reservation back). It never creates a counter: that is rebuild's job.
 * - A missing counter (new month, Redis restart, eviction) is rebuilt from the spend recorded in
 *   ClickHouse with SET NX, then the reservation is tried again.
 */
import type { Redis } from 'ioredis';

export type BudgetScopeKind = 'key' | 'tenant';

export interface BudgetScope {
  kind: BudgetScopeKind;
  id: string;
  limitMicros: number;
}

export type ReserveResult =
  | { kind: 'reserved' }
  | { kind: 'missing'; scope: BudgetScope }
  | { kind: 'exceeded'; scope: BudgetScope; spentMicros: number };

export interface BudgetStore {
  reserve(month: string, scopes: BudgetScope[], amountMicros: number): Promise<ReserveResult>;
  /** Adds `deltaMicros` (may be negative) to each existing counter. */
  adjust(month: string, scopes: Pick<BudgetScope, 'kind' | 'id'>[], deltaMicros: number): Promise<void>;
  /** Creates the counter if it does not exist yet. */
  seed(month: string, scope: Pick<BudgetScope, 'kind' | 'id'>, spentMicros: number): Promise<void>;
  /** Current counter value, or null if there is none. */
  get(month: string, scope: Pick<BudgetScope, 'kind' | 'id'>): Promise<number | null>;
}

/** "2026-12" for any time in December 2026 (UTC). */
export function budgetMonth(at: number): string {
  return new Date(at).toISOString().slice(0, 7);
}

/** [start, end) of the UTC month `month` ("YYYY-MM"), in epoch ms. */
export function monthRange(month: string): { start: number; end: number } {
  const [year, mon] = month.split('-').map(Number);
  const y = year ?? 1970;
  const m = (mon ?? 1) - 1;
  return { start: Date.UTC(y, m, 1), end: Date.UTC(y, m + 1, 1) };
}

/** Counters outlive their month a little, then expire on their own. */
const COUNTER_TTL_SECONDS = 40 * 24 * 3600;

const counterKey = (month: string, scope: Pick<BudgetScope, 'kind' | 'id'>) => `tg:budget:${scope.kind}:${scope.id}:${month}`;

// KEYS: counters. ARGV: amount, limit per key. Returns {1} | {-1, i} missing | {0, i, spent}.
const RESERVE = `
local amount = tonumber(ARGV[1])
for i = 1, #KEYS do
  local v = redis.call('GET', KEYS[i])
  if not v then return {-1, i} end
  local limit = tonumber(ARGV[i + 1])
  if tonumber(v) >= limit or tonumber(v) + amount > limit then return {0, i, tonumber(v)} end
end
for i = 1, #KEYS do redis.call('INCRBY', KEYS[i], amount) end
return {1}`;

// KEYS: counters. ARGV: delta.
const ADJUST = `
for i = 1, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 1 then redis.call('INCRBY', KEYS[i], ARGV[1]) end
end
return 1`;

export class RedisBudgetStore implements BudgetStore {
  constructor(private readonly redis: Redis) {}

  async reserve(month: string, scopes: BudgetScope[], amountMicros: number): Promise<ReserveResult> {
    if (scopes.length === 0) return { kind: 'reserved' };
    const raw = (await this.redis.eval(
      RESERVE,
      scopes.length,
      ...scopes.map((s) => counterKey(month, s)),
      Math.ceil(amountMicros),
      ...scopes.map((s) => s.limitMicros),
    )) as number[];
    const [code, index = 1, spent = 0] = raw.map(Number);
    const scope = scopes[index - 1];
    if (code === 1 || !scope) return { kind: 'reserved' };
    if (code === -1) return { kind: 'missing', scope };
    return { kind: 'exceeded', scope, spentMicros: spent };
  }

  async adjust(month: string, scopes: Pick<BudgetScope, 'kind' | 'id'>[], deltaMicros: number): Promise<void> {
    if (scopes.length === 0 || deltaMicros === 0) return;
    await this.redis.eval(ADJUST, scopes.length, ...scopes.map((s) => counterKey(month, s)), Math.round(deltaMicros));
  }

  async seed(month: string, scope: Pick<BudgetScope, 'kind' | 'id'>, spentMicros: number): Promise<void> {
    await this.redis.set(counterKey(month, scope), Math.ceil(spentMicros), 'EX', COUNTER_TTL_SECONDS, 'NX');
  }

  async get(month: string, scope: Pick<BudgetScope, 'kind' | 'id'>): Promise<number | null> {
    const v = await this.redis.get(counterKey(month, scope));
    return v === null ? null : Number(v);
  }
}

/** Same behavior in process memory (fast test suite). */
export class MemoryBudgetStore implements BudgetStore {
  readonly counters = new Map<string, number>();
  /** When true, every call rejects like an unreachable Redis. */
  failing = false;

  private check(): void {
    if (this.failing) throw new Error('Connection is closed (memory budget store failing)');
  }

  async reserve(month: string, scopes: BudgetScope[], amountMicros: number): Promise<ReserveResult> {
    this.check();
    const amount = Math.ceil(amountMicros);
    for (const scope of scopes) {
      const spent = this.counters.get(counterKey(month, scope));
      if (spent === undefined) return { kind: 'missing', scope };
      if (spent >= scope.limitMicros || spent + amount > scope.limitMicros) return { kind: 'exceeded', scope, spentMicros: spent };
    }
    for (const scope of scopes) {
      const key = counterKey(month, scope);
      this.counters.set(key, (this.counters.get(key) ?? 0) + amount);
    }
    return { kind: 'reserved' };
  }

  async adjust(month: string, scopes: Pick<BudgetScope, 'kind' | 'id'>[], deltaMicros: number): Promise<void> {
    this.check();
    for (const scope of scopes) {
      const key = counterKey(month, scope);
      const current = this.counters.get(key);
      if (current !== undefined) this.counters.set(key, current + Math.round(deltaMicros));
    }
  }

  async seed(month: string, scope: Pick<BudgetScope, 'kind' | 'id'>, spentMicros: number): Promise<void> {
    this.check();
    const key = counterKey(month, scope);
    if (!this.counters.has(key)) this.counters.set(key, Math.ceil(spentMicros));
  }

  async get(month: string, scope: Pick<BudgetScope, 'kind' | 'id'>): Promise<number | null> {
    this.check();
    return this.counters.get(counterKey(month, scope)) ?? null;
  }
}
