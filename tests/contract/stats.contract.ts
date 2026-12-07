/**
 * Dashboard statistics every usage store must compute the same way.
 * Run in memory (npm test) and against real ClickHouse (npm run test:db).
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { pickBucketSeconds, type StatsQuery, type StatsSource } from '../../src/accounting/stats.js';
import type { UsageEvent } from '../../src/accounting/usageEvent.js';
import { usageEvent } from './accounting.contract.js';

export interface StatsHarness {
  source: StatsSource;
  /** Stores events (one batch) and waits until they are queryable. */
  insert: (events: UsageEvent[]) => Promise<void>;
}

const T0 = Date.UTC(2026, 10, 3, 10, 0, 0); // 2026-11-03 10:00 UTC
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const hour = (tenantId: string | null = null): StatsQuery => ({ from: T0, to: T0 + 3600_000, tenantId, bucketSeconds: 900 });

export function defineStatsContract(name: string, setup: () => Promise<StatsHarness>) {
  describe(`usage stats (${name})`, () => {
    let h: StatsHarness;
    beforeEach(async () => {
      h = await setup();
    });

    it('an empty window is all zeros, with every timeline bucket present', async () => {
      const s = await h.source.stats(hour());
      expect(s.totals).toMatchObject({ requests: 0, errors: 0, error_rate: 0, cache_hit_rate: 0, cost_usd: 0 });
      expect(s.latency_ms).toEqual({ p50: 0, p95: 0, p99: 0 });
      expect(s.overhead_ms).toEqual({ p50: 0, p95: 0, p99: 0 });
      expect(s.providers).toEqual([]);
      expect(s.pii).toEqual({});
      expect(s.timeline.map((p) => p.start)).toEqual([0, 1, 2, 3].map((i) => T0 + i * 900_000));
      expect(s.timeline.every((p) => p.requests === 0)).toBe(true);
    });

    it('totals, error and cache rates, money and tokens', async () => {
      await h.insert([
        usageEvent({ timestamp: at(1), cache_status: 'miss', cost_usd: 0.002, prompt_tokens: 100, completion_tokens: 50 }),
        usageEvent({ timestamp: at(2), cache_status: 'hit-exact', cost_usd: 0, cost_saved_usd: 0.002 }),
        usageEvent({ timestamp: at(3), cache_status: 'hit-semantic', cost_usd: 0, cost_saved_usd: 0.0015 }),
        usageEvent({ timestamp: at(4), cache_status: 'bypass', status: 'error', error_code: 'upstream_error', cost_usd: 0 }),
        usageEvent({ timestamp: at(5), status: 'upstream_failed_midstream', fallback: true }),
        usageEvent({ timestamp: at(6), status: 'rejected', provider: '', cost_usd: 0 }),
        usageEvent({ timestamp: at(7), status: 'client_cancelled' }),
      ]);
      const { totals } = await h.source.stats(hour());
      expect(totals.requests).toBe(7);
      // error + upstream_failed_midstream; rejected and client_cancelled are not errors.
      expect(totals.errors).toBe(2);
      expect(totals.rejected).toBe(1);
      expect(totals.error_rate).toBeCloseTo(2 / 7, 9);
      // Only miss / hit-exact / hit-semantic consult the cache; bypass and none do not count.
      expect(totals.cache_lookups).toBe(3);
      expect(totals.cache_hits_exact).toBe(1);
      expect(totals.cache_hits_semantic).toBe(1);
      expect(totals.cache_hit_rate).toBeCloseTo(2 / 3, 9);
      expect(totals.cost_usd).toBeCloseTo(0.002 + 0.000015 * 2, 9);
      expect(totals.cost_saved_usd).toBeCloseTo(0.0035, 9);
      expect(totals.prompt_tokens).toBe(100 + 10 * 6);
      expect(totals.fallbacks).toBe(1);
    });

    it('latency and overhead percentiles use successful requests only (nearest rank)', async () => {
      const ok = Array.from({ length: 100 }, (_, i) => usageEvent({ timestamp: at(10), latency_ms: i + 1, gateway_overhead_ms: (i % 10) + 1 }));
      const slowErrors = Array.from({ length: 20 }, () => usageEvent({ timestamp: at(10), status: 'error', latency_ms: 60_000, gateway_overhead_ms: 900 }));
      await h.insert([...ok, ...slowErrors]);
      const s = await h.source.stats(hour());
      expect(s.latency_ms).toEqual({ p50: 51, p95: 96, p99: 100 });
      expect(s.overhead_ms.p99).toBe(10);
    });

    it('per-provider error rates, route tiers, top models by cost', async () => {
      await h.insert([
        usageEvent({ timestamp: at(1), provider: 'openai', requested_model: 'big', cost_usd: 0.01 }),
        usageEvent({ timestamp: at(1), provider: 'openai', requested_model: 'big', status: 'error', cost_usd: 0 }),
        usageEvent({ timestamp: at(1), provider: 'groq', requested_model: 'auto', route_tier: 'cheap', cost_usd: 0.0001 }),
        usageEvent({ timestamp: at(1), provider: 'groq', requested_model: 'auto', route_tier: 'cheap', cost_usd: 0.0001 }),
        usageEvent({ timestamp: at(1), provider: 'openai', requested_model: 'auto', route_tier: 'strong', cost_usd: 0.005 }),
        usageEvent({ timestamp: at(1), provider: '', requested_model: 'big', status: 'rejected', cost_usd: 0 }),
        usageEvent({ timestamp: at(1), provider: 'cache', requested_model: 'big', cache_status: 'hit-exact', cost_usd: 0 }),
      ]);
      const s = await h.source.stats(hour());
      expect(s.providers).toEqual([
        { provider: 'openai', requests: 3, errors: 1, error_rate: 1 / 3 },
        { provider: 'groq', requests: 2, errors: 0, error_rate: 0 },
      ]);
      expect(s.route_tiers).toEqual([
        { tier: 'cheap', requests: 2 },
        { tier: 'strong', requests: 1 },
      ]);
      expect(s.models.map((m) => m.model)).toEqual(['big', 'auto']);
      expect(s.models[0]).toEqual({ model: 'big', requests: 4, cost_usd: 0.01 });
      expect(s.models[1]?.cost_usd).toBeCloseTo(0.0052, 9);
    });

    it('PII counts are summed by type', async () => {
      await h.insert([
        usageEvent({ timestamp: at(1), pii_counts: { email: 2, phone: 1 } }),
        usageEvent({ timestamp: at(2), pii_counts: { email: 1, aadhaar: 3 } }),
        usageEvent({ timestamp: at(3) }),
      ]);
      expect((await h.source.stats(hour())).pii).toEqual({ email: 3, phone: 1, aadhaar: 3 });
    });

    it('the window is [from, to) and the timeline is bucketed', async () => {
      await h.insert([
        usageEvent({ timestamp: new Date(T0 - 1).toISOString() }),
        usageEvent({ timestamp: at(0) }),
        usageEvent({ timestamp: at(14), cache_status: 'hit-exact' }),
        usageEvent({ timestamp: at(15), status: 'error' }),
        usageEvent({ timestamp: at(59) }),
        usageEvent({ timestamp: at(60) }),
      ]);
      const s = await h.source.stats(hour());
      expect(s.totals.requests).toBe(4);
      expect(s.timeline.map((p) => [p.requests, p.errors, p.cache_hits])).toEqual([
        [2, 0, 1],
        [1, 1, 0],
        [0, 0, 0],
        [1, 0, 0],
      ]);
    });

    it("tenant filter: one tenant's numbers never include another's", async () => {
      const a = `tenant-a-${randomUUID()}`;
      await h.insert([
        usageEvent({ timestamp: at(1), tenant_id: a, cost_usd: 0.5, pii_counts: { email: 1 } }),
        usageEvent({ timestamp: at(1), tenant_id: 'tenant-b', cost_usd: 0.25, pii_counts: { phone: 4 } }),
      ]);
      const onlyA = await h.source.stats(hour(a));
      expect(onlyA.totals.requests).toBe(1);
      expect(onlyA.totals.cost_usd).toBe(0.5);
      expect(onlyA.pii).toEqual({ email: 1 });
      expect((await h.source.stats(hour())).totals.requests).toBe(2);
      // A tenant id that looks like SQL is just a value.
      expect((await h.source.stats(hour("x' OR 1=1 --"))).totals.requests).toBe(0);
    });

    it('bucket size keeps the timeline short', () => {
      expect(pickBucketSeconds(3600_000)).toBe(60);
      expect(pickBucketSeconds(24 * 3600_000)).toBe(300);
      expect(pickBucketSeconds(7 * 24 * 3600_000)).toBe(3600);
      expect(pickBucketSeconds(92 * 24 * 3600_000)).toBe(86_400);
    });
  });
}
