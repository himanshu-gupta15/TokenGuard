/**
 * Phase 11 usage retention against real ClickHouse: per-org cutoffs, spend rolled up into
 * usage_spend_daily before the delete (so monthly budgets still count deleted days), reruns
 * that neither double nor shrink a day, and parity with the memory store.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { DAY_MS } from '../../src/billing/plans.js';
import { MemoryUsageStore } from '../../src/db/memoryUsage.js';
import type { RetentionPlan } from '../../src/db/clickhouse.js';
import { usageEvent } from '../contract/accounting.contract.js';
import { clickhouse, resetDatabases, usageStore } from './helpers.js';

const NOW = Date.UTC(2026, 11, 20, 12);
const MONTH = Date.UTC(2026, 11, 1);
const NEXT_MONTH = Date.UTC(2027, 0, 1);
let n = 0;
const ev = (tenant: string, key: string, daysAgo: number, cost: number) =>
  usageEvent({ tenant_id: tenant, key_id: key, request_id: `ret-${++n}`, timestamp: new Date(NOW - daysAgo * DAY_MS).toISOString(), cost_usd: cost });

const count = async (tenant: string) => {
  const r = await clickhouse.query({ query: 'SELECT count() AS c FROM usage_events WHERE tenant_id = {t:String}', query_params: { t: tenant }, format: 'JSONEachRow' });
  return Number((await r.json<{ c: string }>())[0]?.c ?? 0);
};

beforeEach(resetDatabases);

describe('retention on ClickHouse', () => {
  const events = () => [
    ev('free-org', 'k1', 10, 1),
    ev('free-org', 'k1', 10, 2),
    ev('free-org', 'k2', 9, 4),
    ev('free-org', 'k1', 2, 8),
    ev('team-org', 'k3', 10, 16),
    ev('team-org', 'k3', 100, 32),
    ev('kept-org', 'k4', 30, 64),
  ];
  const plan: RetentionPlan = { defaultDays: 7, overrides: [{ tenantId: 'team-org', days: 90 }, { tenantId: 'kept-org', days: 90 }] };

  it('deletes past each org retention and keeps budget spend whole', async () => {
    await usageStore.insert({ id: `ret-${Date.now()}`, events: events() });
    const before = {
      free: await usageStore.spendMicros('tenant', 'free-org', MONTH, NEXT_MONTH),
      k1: await usageStore.spendMicros('key', 'k1', MONTH, NEXT_MONTH),
      team: await usageStore.spendMicros('tenant', 'team-org', MONTH, NEXT_MONTH),
    };
    expect(before).toEqual({ free: 15_000_000, k1: 11_000_000, team: 16_000_000 });

    await usageStore.applyRetention(plan, NOW);
    expect(await count('free-org')).toBe(1);
    expect(await count('team-org')).toBe(1);
    expect(await count('kept-org')).toBe(1);
    expect(await usageStore.spendMicros('tenant', 'free-org', MONTH, NEXT_MONTH)).toBe(before.free);
    expect(await usageStore.spendMicros('key', 'k1', MONTH, NEXT_MONTH)).toBe(before.k1);
    expect(await usageStore.spendMicros('key', 'k2', MONTH, NEXT_MONTH)).toBe(4_000_000);
    expect(await usageStore.spendMicros('tenant', 'team-org', MONTH, NEXT_MONTH)).toBe(before.team);
    // The deleted event from 100 days ago is in an earlier month's rollup, not this month's.
    expect(await usageStore.spendMicros('tenant', 'team-org', Date.UTC(2026, 8, 1), Date.UTC(2026, 9, 1))).toBe(32_000_000);

    // Rerun: nothing doubles.
    await usageStore.applyRetention(plan, NOW);
    expect(await usageStore.spendMicros('tenant', 'free-org', MONTH, NEXT_MONTH)).toBe(before.free);
    const rollups = await clickhouse.query({ query: 'SELECT count() AS c FROM usage_spend_daily FINAL', format: 'JSONEachRow' });
    expect(Number((await rollups.json<{ c: string }>())[0]?.c)).toBe(3);
  });

  it('matches the memory store', async () => {
    const list = events();
    const memory = new MemoryUsageStore();
    await memory.insert({ id: 'm', events: list });
    await usageStore.insert({ id: `ret-par-${Date.now()}`, events: list });
    await Promise.all([memory.applyRetention(plan, NOW), usageStore.applyRetention(plan, NOW)]);
    for (const [kind, id] of [['tenant', 'free-org'], ['tenant', 'team-org'], ['key', 'k1'], ['key', 'k2'], ['tenant', 'kept-org']] as const) {
      expect(await usageStore.spendMicros(kind, id, MONTH, NEXT_MONTH), `${kind} ${id}`).toBe(await memory.spendMicros(kind, id, MONTH, NEXT_MONTH));
    }
  });

  it('no overrides: one statement for everyone', async () => {
    await usageStore.insert({ id: `ret-all-${Date.now()}`, events: [ev('a', 'ka', 8, 1), ev('b', 'kb', 1, 2)] });
    await usageStore.applyRetention({ defaultDays: 7, overrides: [] }, NOW);
    expect(await count('a')).toBe(0);
    expect(await count('b')).toBe(1);
  });
});
