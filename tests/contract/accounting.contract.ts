/**
 * Rate limiter, budget store and spill queue behavior every backend must have.
 * Run in memory (npm test) and against real Redis (npm run test:db).
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BudgetStore } from '../../src/accounting/budget.js';
import type { RateLimiter, RateLimits } from '../../src/accounting/rateLimiter.js';
import type { SpillQueue } from '../../src/accounting/usageBuffer.js';
import type { UsageBatch, UsageEvent } from '../../src/accounting/usageEvent.js';

export interface AccountingHarness {
  limiter: RateLimiter;
  budgets: BudgetStore;
  spill: SpillQueue;
  /** Moves time forward (fake clock) or waits (real Redis uses its own clock). */
  advance: (ms: number) => Promise<void>;
}

/** Short window so the real-Redis run can wait it out. */
const WINDOW = 400;
const limits = (rpm: number, tpm: number): RateLimits => ({ rpm, tpm, windowMs: WINDOW });

export function usageEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    timestamp: new Date().toISOString(),
    request_id: randomUUID(),
    tenant_id: 't1',
    key_id: 'k1',
    key_prefix: 'tg_live_00000000',
    requested_model: 'm',
    final_model: 'm-up',
    provider: 'mock',
    route_tier: '',
    cache_status: 'none',
    similarity: null,
    prompt_tokens: 10,
    completion_tokens: 5,
    usage_estimated: false,
    cost_usd: 0.000015,
    cost_saved_usd: 0,
    price_missing: false,
    latency_ms: 12,
    ttft_ms: null,
    gateway_overhead_ms: 1,
    status: 'ok',
    error_code: null,
    retries: 0,
    fallback: false,
    stream: false,
    pii_counts: {},
    ...overrides,
  };
}

export const batchOf = (n: number): UsageBatch => ({ id: randomUUID(), events: Array.from({ length: n }, () => usageEvent()) });

export function defineAccountingContract(name: string, setup: () => Promise<AccountingHarness>) {
  describe(`accounting contract (${name})`, () => {
    let h: AccountingHarness;
    let key: string;
    beforeEach(async () => {
      h = await setup();
      key = randomUUID();
    });

    describe('rate limiter', () => {
      it('allows up to the request limit, then rejects with a retry time inside the window', async () => {
        for (let i = 0; i < 3; i++) {
          const d = await h.limiter.acquire(key, `r${i}`, 1, limits(3, 1000));
          expect(d).toMatchObject({ allowed: true, remainingRequests: 2 - i, limitRequests: 3, limitTokens: 1000 });
        }
        const rejected = await h.limiter.acquire(key, 'r3', 1, limits(3, 1000));
        expect(rejected).toMatchObject({ allowed: false, rejection: 'requests', remainingRequests: 0 });
        expect(rejected.retryAfterMs).toBeGreaterThan(0);
        expect(rejected.retryAfterMs).toBeLessThanOrEqual(WINDOW);
      });

      it('rejects on the token limit and reports the tokens left', async () => {
        expect(await h.limiter.acquire(key, 'a', 600, limits(100, 1000))).toMatchObject({ allowed: true, remainingTokens: 400 });
        const d = await h.limiter.acquire(key, 'b', 500, limits(100, 1000));
        expect(d).toMatchObject({ allowed: false, rejection: 'tokens', remainingTokens: 400 });
        expect(d.retryAfterMs).toBeGreaterThan(0);
        expect(await h.limiter.acquire(key, 'c', 400, limits(100, 1000))).toMatchObject({ allowed: true, remainingTokens: 0 });
      });

      it('rejects a single request larger than the whole token limit', async () => {
        expect(await h.limiter.acquire(key, 'a', 1001, limits(100, 1000))).toMatchObject({ allowed: false, rejection: 'too_large' });
        // It was not recorded.
        expect(await h.limiter.acquire(key, 'b', 1000, limits(100, 1000))).toMatchObject({ allowed: true });
      });

      it('slides: requests older than the window stop counting', async () => {
        await h.limiter.acquire(key, 'a', 900, limits(1, 1000));
        expect((await h.limiter.acquire(key, 'b', 1, limits(1, 1000))).allowed).toBe(false);
        await h.advance(WINDOW + 50);
        expect(await h.limiter.acquire(key, 'c', 900, limits(1, 1000))).toMatchObject({ allowed: true, remainingTokens: 100 });
      });

      it('reconcile replaces reserved tokens with the actual count; 0 releases them but the request still counts', async () => {
        await h.limiter.acquire(key, 'a', 800, limits(3, 1000));
        await h.limiter.reconcile(key, 'a', 100);
        expect(await h.limiter.acquire(key, 'b', 800, limits(3, 1000))).toMatchObject({ allowed: true, remainingTokens: 100 });
        await h.limiter.reconcile(key, 'b', 0);
        const d = await h.limiter.acquire(key, 'c', 900, limits(3, 1000));
        expect(d).toMatchObject({ allowed: true, remainingRequests: 0, remainingTokens: 0 });
        // Unknown member: ignored.
        await expect(h.limiter.reconcile(key, 'nope', 5)).resolves.toBeUndefined();
      });

      it('never overshoots under concurrency: 50 parallel requests at limit 10 → exactly 10 pass', async () => {
        const results = await Promise.all(Array.from({ length: 50 }, (_, i) => h.limiter.acquire(key, `p${i}`, 1, limits(10, 1_000_000))));
        expect(results.filter((r) => r.allowed)).toHaveLength(10);
      });

      it('never overshoots the token limit under concurrency', async () => {
        const other = randomUUID();
        const results = await Promise.all(Array.from({ length: 50 }, (_, i) => h.limiter.acquire(other, `p${i}`, 100, limits(1000, 1000))));
        expect(results.filter((r) => r.allowed)).toHaveLength(10);
      });

      it('keeps keys independent', async () => {
        await h.limiter.acquire(key, 'a', 1, limits(1, 100));
        expect((await h.limiter.acquire(key, 'b', 1, limits(1, 100))).allowed).toBe(false);
        expect((await h.limiter.acquire(randomUUID(), 'b', 1, limits(1, 100))).allowed).toBe(true);
      });
    });

    describe('budgets', () => {
      const month = '2026-12';
      const keyScope = (limitMicros: number) => ({ kind: 'key' as const, id: key, limitMicros });

      it('reports a missing counter until it is seeded; seed never overwrites', async () => {
        expect(await h.budgets.reserve(month, [keyScope(1000)], 10)).toMatchObject({ kind: 'missing' });
        await h.budgets.seed(month, keyScope(1000), 100);
        await h.budgets.seed(month, keyScope(1000), 999);
        expect(await h.budgets.reserve(month, [keyScope(1000)], 10)).toEqual({ kind: 'reserved' });
        expect(await h.budgets.get(month, keyScope(0))).toBe(110);
      });

      it('rejects a reservation that would go over, and any request once the budget is reached', async () => {
        await h.budgets.seed(month, keyScope(1000), 900);
        expect(await h.budgets.reserve(month, [keyScope(1000)], 101)).toMatchObject({ kind: 'exceeded', spentMicros: 900 });
        expect(await h.budgets.reserve(month, [keyScope(1000)], 100)).toEqual({ kind: 'reserved' });
        expect(await h.budgets.reserve(month, [keyScope(1000)], 0)).toMatchObject({ kind: 'exceeded', spentMicros: 1000 });
      });

      it('adjust moves existing counters up or down and never creates one', async () => {
        await h.budgets.seed(month, keyScope(0), 500);
        await h.budgets.adjust(month, [keyScope(0)], -200);
        await h.budgets.adjust(month, [keyScope(0)], 50);
        expect(await h.budgets.get(month, keyScope(0))).toBe(350);
        await h.budgets.adjust(month, [{ kind: 'tenant', id: key }], 10);
        expect(await h.budgets.get(month, { kind: 'tenant', id: key })).toBeNull();
      });

      it('checks every scope atomically: one over budget means nothing is reserved', async () => {
        const tenant = { kind: 'tenant' as const, id: key, limitMicros: 100 };
        await h.budgets.seed(month, keyScope(0), 0);
        await h.budgets.seed(month, tenant, 95);
        expect(await h.budgets.reserve(month, [keyScope(1000), tenant], 10)).toMatchObject({ kind: 'exceeded', scope: { kind: 'tenant' } });
        expect(await h.budgets.get(month, keyScope(0))).toBe(0);
      });

      it('never overshoots under concurrency: 50 reservations of 100 against 1000 → exactly 10', async () => {
        await h.budgets.seed(month, keyScope(1000), 0);
        const results = await Promise.all(Array.from({ length: 50 }, () => h.budgets.reserve(month, [keyScope(1000)], 100)));
        expect(results.filter((r) => r.kind === 'reserved')).toHaveLength(10);
        expect(await h.budgets.get(month, keyScope(0))).toBe(1000);
      });

      it('keeps months separate', async () => {
        await h.budgets.seed(month, keyScope(0), 1000);
        expect(await h.budgets.reserve('2027-01', [keyScope(1000)], 1)).toMatchObject({ kind: 'missing' });
      });
    });

    describe('spill queue', () => {
      it('is FIFO, counts events, and puts a batch back at the front', async () => {
        const a = batchOf(2);
        const b = batchOf(3);
        expect(await h.spill.push(a, 100)).toBe(0);
        expect(await h.spill.push(b, 100)).toBe(0);
        expect(await h.spill.size()).toBe(5);
        const first = await h.spill.pop();
        expect(first?.id).toBe(a.id);
        expect(first?.events).toHaveLength(2);
        await h.spill.unshift(a);
        expect((await h.spill.pop())?.id).toBe(a.id);
        expect((await h.spill.pop())?.id).toBe(b.id);
        expect(await h.spill.pop()).toBeNull();
        expect(await h.spill.size()).toBe(0);
      });

      it('caps the list: the oldest batches are dropped and counted', async () => {
        const a = batchOf(4);
        const b = batchOf(4);
        const c = batchOf(4);
        await h.spill.push(a, 10);
        await h.spill.push(b, 10);
        expect(await h.spill.push(c, 10)).toBe(4);
        expect(await h.spill.size()).toBe(8);
        expect((await h.spill.pop())?.id).toBe(b.id);
      });
    });
  });
}
