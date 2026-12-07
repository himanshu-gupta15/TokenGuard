/**
 * Phase 3 against real Redis and ClickHouse: the accounting contract, ClickHouse batch
 * deduplication, spend queries, and the gateway end to end.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisBudgetStore } from '../../src/accounting/budget.js';
import { RedisRateLimiter } from '../../src/accounting/rateLimiter.js';
import { RedisSpillQueue, UsageBuffer } from '../../src/accounting/usageBuffer.js';
import type { UsageBatch } from '../../src/accounting/usageEvent.js';
import type { UsageSink } from '../../src/db/clickhouse.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { batchOf, defineAccountingContract, usageEvent } from '../contract/accounting.contract.js';
import { captureLogger } from '../helpers/app.js';
import { buildGateway } from '../helpers/gateway.js';
import { clickhouse, redis, resetDatabases, usageStore } from './helpers.js';

defineAccountingContract('redis', async () => {
  await resetDatabases();
  return {
    limiter: new RedisRateLimiter(redis),
    budgets: new RedisBudgetStore(redis),
    spill: new RedisSpillQueue(redis),
    advance: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
});

async function countRows(where = '1'): Promise<number> {
  const result = await clickhouse.query({ query: `SELECT count() AS n FROM usage_events WHERE ${where}`, format: 'JSONEachRow' });
  const rows = await result.json<{ n: string }>();
  return Number(rows[0]?.n ?? 0);
}

describe('ClickHouse usage store', () => {
  beforeEach(resetDatabases);

  it('stores a retried batch once (insert_deduplication_token + non_replicated_deduplication_window)', async () => {
    const batch = batchOf(5);
    await usageStore.insert(batch);
    await usageStore.insert(batch);
    await usageStore.insert(batch);
    expect(await countRows()).toBe(5);
    // The same events under a new batch id are a new insert: dedup is by batch, not by content.
    await usageStore.insert({ id: 'another-batch', events: batch.events });
    expect(await countRows()).toBe(10);
  });

  it('the buffer retries a batch whose first insert landed but "failed" (lost response) without double-counting', async () => {
    let calls = 0;
    // First insert reaches ClickHouse, then the client sees an error (like a timeout after the write).
    const flaky: UsageSink = {
      insert: async (batch: UsageBatch) => {
        calls++;
        await usageStore.insert(batch);
        if (calls === 1) throw new Error('socket hang up');
      },
    };
    const buffer = new UsageBuffer(flaky, null, captureLogger().logger, { flushIntervalMs: 60_000, batchSize: 100, bufferMax: 1000, spillMax: 1000, baseBackoffMs: 1 });
    for (let i = 0; i < 7; i++) buffer.add(usageEvent());
    await buffer.flush();
    expect(buffer.buffered).toBe(7);
    await new Promise((r) => setTimeout(r, 5));
    await buffer.flush();
    expect(buffer.buffered).toBe(0);
    expect(calls).toBe(2);
    expect(await countRows()).toBe(7);
  });

  it('stores every column, including nulls and the pii_counts map', async () => {
    await usageStore.insert({
      id: 'b1',
      events: [usageEvent({ request_id: 'req-cols', similarity: 0.97, ttft_ms: 42, error_code: 'x', pii_counts: { email: 2 }, cost_usd: 0.123456789 })],
    });
    const result = await clickhouse.query({
      query: "SELECT similarity, ttft_ms, error_code, pii_counts, toString(cost_usd) AS cost FROM usage_events WHERE request_id = 'req-cols'",
      format: 'JSONEachRow',
    });
    const [row] = await result.json<{ similarity: number; ttft_ms: number; error_code: string; pii_counts: Record<string, number>; cost: string }>();
    expect(row).toMatchObject({ ttft_ms: 42, error_code: 'x', pii_counts: { email: 2 }, cost: '0.123456789' });
    expect(row?.similarity).toBeCloseTo(0.97, 5);
  });

  it('sums spend per key and per tenant within the month only', async () => {
    const dec = '2026-12-15T10:00:00.000Z';
    await usageStore.insert({
      id: 'spend',
      events: [
        usageEvent({ timestamp: dec, key_id: 'kA', tenant_id: 'tA', cost_usd: 0.25 }),
        usageEvent({ timestamp: dec, key_id: 'kB', tenant_id: 'tA', cost_usd: 0.5 }),
        usageEvent({ timestamp: '2026-11-30T23:59:59.999Z', key_id: 'kA', tenant_id: 'tA', cost_usd: 9 }),
        usageEvent({ timestamp: dec, key_id: 'kC', tenant_id: 'tB', cost_usd: 1 }),
      ],
    });
    const start = Date.UTC(2026, 11, 1);
    const end = Date.UTC(2027, 0, 1);
    expect(await usageStore.spendMicros('key', 'kA', start, end)).toBe(250_000);
    expect(await usageStore.spendMicros('tenant', 'tA', start, end)).toBe(750_000);
    expect(await usageStore.spendMicros('tenant', 'nobody', start, end)).toBe(0);
  });
});

describe('gateway with Redis limits and ClickHouse usage', () => {
  let mock: RunningMock;
  beforeAll(async () => {
    mock = await startMockProvider();
  });
  afterAll(async () => {
    await mock.close();
  });
  beforeEach(resetDatabases);

  const backends = () => ({
    rateLimiter: new RedisRateLimiter(redis),
    budgets: new RedisBudgetStore(redis),
    usageSink: usageStore,
    spend: usageStore,
    spill: new RedisSpillQueue(redis),
  });

  it('50 concurrent requests at a limit of 10 per minute: exactly 10 succeed, 40 get 429', async () => {
    const gw = await buildGateway({ mockUrl: mock.url, accounting: backends() });
    const key = await gw.newKey({ rpmLimit: 10 });
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        request(gw.app)
          .post('/v1/chat/completions')
          .set('Authorization', `Bearer ${key.plaintext}`)
          .send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    const rejected = results.filter((r) => r.status === 429);
    expect(rejected).toHaveLength(40);
    expect(rejected[0]?.body.error.code).toBe('rate_limit_exceeded');
    expect(Number(rejected[0]?.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('writes one usage event per request to ClickHouse, with cost from the price table', async () => {
    const gw = await buildGateway({ mockUrl: mock.url, accounting: backends() });
    await gw.store.addModelPrice({ provider: 'mock', upstreamModel: 'mock-small-upstream', inputPerMTok: 1, outputPerMTok: 2, effectiveFrom: new Date(Date.now() - 1000) });
    const res = await request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${gw.apiKey}`)
      .set('x-request-id', 'req-e2e-1')
      .send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(200);
    type Row = { status: string; provider: string; prompt_tokens: number; completion_tokens: number; cost: string; price_missing: boolean };
    const rows = await vi.waitFor(async () => {
      await gw.gateway.usage.flush();
      const result = await clickhouse.query({
        query: "SELECT status, provider, prompt_tokens, completion_tokens, toString(cost_usd) AS cost, price_missing FROM usage_events WHERE request_id = 'req-e2e-1'",
        format: 'JSONEachRow',
      });
      const found = await result.json<Row>();
      if (found.length === 0) throw new Error('not written yet');
      return found;
    });
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ status: 'ok', provider: 'mock', price_missing: false });
    expect(Number(row.cost)).toBeCloseTo((row.prompt_tokens * 1 + row.completion_tokens * 2) / 1e6, 9);
    await gw.gateway.usage.close();
  });

  it('rebuilds a missing budget counter from ClickHouse spend and enforces it', async () => {
    const gw = await buildGateway({ mockUrl: mock.url, accounting: backends() });
    const key = await gw.newKey({ monthlyBudgetUsd: 1 });
    // Spend recorded earlier this month (e.g. before a Redis restart): already over budget.
    await usageStore.insert({ id: 'earlier', events: [usageEvent({ key_id: key.id, tenant_id: gw.tenantId, cost_usd: 1.5 })] });
    const res = await request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key.plaintext}`)
      .send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('budget_exceeded');
    const month = new Date().toISOString().slice(0, 7);
    expect(await redis.get(`tg:budget:key:${key.id}:${month}`)).toBe('1500000');
    await gw.gateway.usage.close();
  });
});
