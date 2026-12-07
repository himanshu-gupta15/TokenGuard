/**
 * Phase 7 dashboard numbers against real ClickHouse: the shared contract, parity with the memory
 * implementation on real gateway traffic, and a 503 (not partial numbers) when ClickHouse is down.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisBudgetStore } from '../../src/accounting/budget.js';
import { RedisRateLimiter } from '../../src/accounting/rateLimiter.js';
import { computeStats } from '../../src/accounting/stats.js';
import { RedisSpillQueue } from '../../src/accounting/usageBuffer.js';
import type { UsageEvent } from '../../src/accounting/usageEvent.js';
import { ClickHouseUsageStore, createClickHouse } from '../../src/db/clickhouse.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { defineStatsContract } from '../contract/stats.contract.js';
import { ADMIN_TOKEN, buildGateway } from '../helpers/gateway.js';
import { clickhouse, clickhouseOptions, redis, resetDatabases, usageStore } from './helpers.js';

let batch = 0;
defineStatsContract('clickhouse', async () => {
  await clickhouse.command({ query: 'TRUNCATE TABLE IF EXISTS usage_events' });
  return { source: usageStore, insert: (events) => usageStore.insert({ id: `stats-${Date.now()}-${++batch}`, events }) };
});

describe('/admin/stats on ClickHouse', () => {
  let mock: RunningMock;
  beforeAll(async () => {
    mock = await startMockProvider();
  });
  afterAll(async () => {
    await mock.close();
  });
  beforeEach(resetDatabases);

  const accounting = (stats = usageStore) => ({
    rateLimiter: new RedisRateLimiter(redis),
    budgets: new RedisBudgetStore(redis),
    usageSink: usageStore,
    spend: usageStore,
    stats,
    spill: new RedisSpillQueue(redis),
  });

  it('matches the memory implementation on real traffic, per tenant', async () => {
    const gw = await buildGateway({ mockUrl: mock.url, accounting: accounting(), env: { CACHE_ENABLED: 'true' } });
    const other = await gw.store.createTenant('other');
    const otherKey = await gw.newKey({ tenantId: other.id });
    const send = (key: string, body: Record<string, unknown>) =>
      request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`).send({ model: 'mock-small', ...body });
    await send(gw.apiKey, { messages: [{ role: 'user', content: 'Mail me at asha@example.com' }] });
    // Usage is recorded just after each response: flush until ClickHouse has the rows.
    const rowsStored = (n: number) =>
      vi.waitFor(async () => {
        await gw.gateway.usage.flush();
        const r = await clickhouse.query({ query: 'SELECT count() AS n FROM usage_events', format: 'JSONEachRow' });
        expect(Number((await r.json<{ n: string }>())[0]?.n)).toBe(n);
      });
    await send(gw.apiKey, { messages: [{ role: 'user', content: 'cache me' }], mock: { content: 'ok' } });
    await rowsStored(2);
    await send(gw.apiKey, { messages: [{ role: 'user', content: 'cache me' }], mock: { content: 'ok' } });
    await send(gw.apiKey, { messages: [{ role: 'user', content: 'fail' }], mock: { scenario: 'error', status: 400 } });
    await send(otherKey.plaintext, { messages: [{ role: 'user', content: 'hello' }] });
    await rowsStored(5);

    const result = await clickhouse.query({ query: 'SELECT * FROM usage_events', format: 'JSONEachRow' });
    const rows = await result.json<Record<string, unknown>>();
    expect(rows).toHaveLength(5);
    // Rebuild the events from ClickHouse rows (it returns 64-bit numbers and decimals as strings).
    const events = rows.map(
      (r) =>
        ({
          ...r,
          timestamp: new Date(`${String(r.timestamp).replace(' ', 'T')}Z`).toISOString(),
          cost_usd: Number(r.cost_usd),
          cost_saved_usd: Number(r.cost_saved_usd),
          pii_counts: Object.fromEntries(Object.entries(r.pii_counts as Record<string, unknown>).map(([k, v]) => [k, Number(v)])),
        }) as UsageEvent,
    );

    const res = await request(gw.app).get(`/admin/stats?tenant_id=${gw.tenantId}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    const from = Date.parse(res.body.from);
    const to = Date.parse(res.body.to);
    const expected = computeStats(events, { from, to, tenantId: gw.tenantId, bucketSeconds: res.body.bucket_seconds });
    const { from: _f, to: _t, tenant_id: _id, bucket_seconds: _b, ...stats } = res.body as Record<string, unknown>;
    expect(stats).toEqual(JSON.parse(JSON.stringify(expected)));
    expect(res.body.totals.requests).toBe(4);
    expect(res.body.totals.cache_hits_exact).toBe(1);
    expect(res.body.pii).toEqual({ email: 1 });

    const all = await request(gw.app).get('/admin/stats').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(all.body.totals.requests).toBe(5);
  });

  it('ClickHouse unreachable → 503 stats_unavailable', async () => {
    const options = { ...clickhouseOptions, url: 'http://127.0.0.1:1' };
    const down = new ClickHouseUsageStore(createClickHouse(options), options);
    const gw = await buildGateway({ mockUrl: mock.url, accounting: accounting(down as typeof usageStore) });
    const res = await request(gw.app).get('/admin/stats').set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('stats_unavailable');
  });
});
