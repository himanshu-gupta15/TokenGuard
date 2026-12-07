/**
 * Phase 7: GET /admin/stats (validation, auth, tenant filter, outage). The static dashboard that
 * read it was replaced by the web app in Phase 9.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryUsageStore } from '../../src/db/memoryUsage.js';
import { memoryAccounting } from '../../src/gateway.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { usageEvent } from '../contract/accounting.contract.js';
import { ADMIN_TOKEN, buildGateway, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;
beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  gw = await buildGateway({ mockUrl: mock.url });
});

const stats = (query = '', token = ADMIN_TOKEN) => request(gw.app).get(`/admin/stats${query}`).set('Authorization', `Bearer ${token}`);
const chat = (content: string, key = gw.apiKey) =>
  request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`).send({ model: 'mock-small', messages: [{ role: 'user', content }] });

describe('GET /admin/stats', () => {
  it('needs the admin token; an API key is not enough', async () => {
    expect((await request(gw.app).get('/admin/stats')).status).toBe(401);
    const res = await stats('', gw.apiKey);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('invalid_admin_token');
  });

  it('reports real traffic for the last 24 hours by default', async () => {
    await chat('hello there');
    await chat('my email is asha@example.com');
    await gw.usageEvents(2);
    const res = await stats();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Date.parse(res.body.to) - Date.parse(res.body.from)).toBe(24 * 3600_000);
    expect(res.body.bucket_seconds).toBe(300);
    expect(res.body.tenant_id).toBeNull();
    expect(res.body.totals).toMatchObject({ requests: 2, errors: 0, error_rate: 0 });
    expect(res.body.providers).toEqual([{ provider: 'mock', requests: 2, errors: 0, error_rate: 0 }]);
    expect(res.body.models[0]).toMatchObject({ model: 'mock-small', requests: 2 });
    expect(res.body.pii).toEqual({ email: 1 });
    expect(res.body.latency_ms.p50).toBeGreaterThanOrEqual(0);
    // 24 h of 5-minute buckets; an unaligned start adds one partial bucket.
    expect([288, 289]).toContain(res.body.timeline.length);
    expect(res.body.timeline.reduce((s: number, p: { requests: number }) => s + p.requests, 0)).toBe(2);
    // Counts only: no prompt text, no PII value, no key anywhere in the response.
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('asha');
    expect(text).not.toContain(gw.apiKey);
  });

  it('a failed request counts against the provider that failed; cache hits are not a provider', async () => {
    const fail = await request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${gw.apiKey}`)
      .send({ model: 'mock-small', messages: [{ role: 'user', content: 'x' }], mock: { scenario: 'error', status: 400 } });
    expect(fail.status).toBe(400);
    const allFail = await request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${gw.apiKey}`)
      .send({ model: 'chain-to-gemini', messages: [{ role: 'user', content: 'x' }], mock: { scenario: 'error', status: 400 } });
    expect(allFail.status).toBe(400);
    await gw.usageEvents(2);
    const events = await gw.usageEvents(2);
    expect(events.map((e) => [e.provider, e.final_model, e.status])).toEqual([
      ['mock', '', 'error'],
      ['mock', '', 'error'],
    ]);
    const res = await stats();
    expect(res.body.providers).toEqual([{ provider: 'mock', requests: 2, errors: 2, error_rate: 1 }]);
  });

  it('filters by tenant; an unknown tenant is a 404', async () => {
    const other = await gw.store.createTenant('other');
    const otherKey = await gw.newKey({ tenantId: other.id });
    await chat('one');
    await chat('two', otherKey.plaintext);
    await chat('three', otherKey.plaintext);
    await gw.usageEvents(3);
    expect((await stats(`?tenant_id=${gw.tenantId}`)).body.totals.requests).toBe(1);
    const res = await stats(`?tenant_id=${other.id}`);
    expect(res.body.tenant_id).toBe(other.id);
    expect(res.body.totals.requests).toBe(2);
    const missing = await stats('?tenant_id=nope');
    expect(missing.status).toBe(404);
  });

  it('accepts ISO times and Unix milliseconds; picks the bucket from the range', async () => {
    const usage = gw.accounting.usageSink as MemoryUsageStore;
    await usage.insert({ id: 'b1', events: [usageEvent({ timestamp: '2026-11-03T10:05:00.000Z', tenant_id: gw.tenantId })] });
    const iso = await stats('?from=2026-11-03T10:00:00Z&to=2026-11-03T11:00:00Z');
    expect(iso.status).toBe(200);
    expect(iso.body.bucket_seconds).toBe(60);
    expect(iso.body.totals.requests).toBe(1);
    const ms = await stats(`?from=${Date.UTC(2026, 10, 3)}&to=${Date.UTC(2026, 10, 10)}`);
    expect(ms.body.bucket_seconds).toBe(3600);
    expect(ms.body.timeline).toHaveLength(168);
    expect(ms.body.totals.requests).toBe(1);
  });

  it('rejects bad windows with a 400 naming the parameter', async () => {
    const cases: [string, string][] = [
      ['?from=yesterday', 'from'],
      ['?from=2026-11-03T11:00:00Z&to=2026-11-03T10:00:00Z', 'from'],
      ['?from=2026-11-03T10:00:00Z&to=2026-11-03T10:00:00Z', 'from'],
      [`?from=${Date.UTC(2026, 0, 1)}&to=${Date.UTC(2026, 5, 1)}`, 'from'],
      ['?to=2026-11-03T10:00:00Z&to=2026-11-04T10:00:00Z', 'to'],
      [`?tenant_id=${'x'.repeat(65)}`, 'tenant_id'],
    ];
    for (const [query, param] of cases) {
      const res = await stats(query);
      expect(res.status, query).toBe(400);
      expect(res.body.error.param, query).toBe(param);
    }
  });

  it('the usage store down → 503 stats_unavailable, never partial numbers', async () => {
    const usage = gw.accounting.usageSink as MemoryUsageStore;
    usage.failing = true;
    const res = await stats();
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('stats_unavailable');
    const none = await buildGateway({ mockUrl: mock.url, accounting: { ...memoryAccounting(), stats: null } });
    expect((await request(none.app).get('/admin/stats').set('Authorization', `Bearer ${ADMIN_TOKEN}`)).status).toBe(503);
  });
});

describe('static dashboard (removed in Phase 9)', () => {
  it('is gone: the web app replaces it', async () => {
    expect((await request(gw.app).get('/dashboard')).status).toBe(404);
  });
});
