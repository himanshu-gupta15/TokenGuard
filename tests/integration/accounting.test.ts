/**
 * Phase 3 end to end (in-memory backends): rate limits, budgets, pricing, settlement and usage
 * events through POST /v1/chat/completions, plus the admin endpoints for limits and prices.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { budgetMonth, MemoryBudgetStore } from '../../src/accounting/budget.js';
import { MemoryRateLimiter } from '../../src/accounting/rateLimiter.js';
import { MemoryUsageStore } from '../../src/db/memoryUsage.js';
import { memoryAccounting } from '../../src/gateway.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { ADMIN_TOKEN, buildGateway, listen, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
// These tests are about accounting: the cache (Phase 4) is off so identical requests reach the provider.
const NO_CACHE = { CACHE_ENABLED: 'false' };
beforeEach(async () => {
  mock.reset();
  gw = await buildGateway({ mockUrl: mock.url, env: NO_CACHE });
});

const hi = [{ role: 'user', content: 'Say hi' }];
const chat = (body: object, key = gw.apiKey) => request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`).send(body);
const admin = () => ({
  get: (path: string) => request(gw.app).get(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`),
  post: (path: string, body: object) => request(gw.app).post(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send(body),
  patch: (path: string, body: object) => request(gw.app).patch(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send(body),
});
const limiter = () => gw.accounting.rateLimiter as MemoryRateLimiter;
const budgets = () => gw.accounting.budgets as MemoryBudgetStore;
const month = () => budgetMonth(Date.now());
const keyCounter = (id: string) => budgets().get(month(), { kind: 'key', id });
const price = (upstreamModel: string, inputPerMTok: number, outputPerMTok: number, effectiveFrom = new Date(Date.now() - 60_000)) =>
  gw.store.addModelPrice({ provider: 'mock', upstreamModel, inputPerMTok, outputPerMTok, effectiveFrom });
/** Waits until settlement of the last request has run (it happens just after the response). */
const settled = async (n = 1) => gw.usageEvents(n);

describe('rate limits', () => {
  it('returns the x-ratelimit-* headers on success, streaming and not', async () => {
    const key = await gw.newKey({ rpmLimit: 5, tpmLimit: 10_000 });
    const res = await chat({ model: 'mock-small', messages: hi }, key.plaintext);
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'x-ratelimit-limit-requests': '5', 'x-ratelimit-remaining-requests': '4', 'x-ratelimit-limit-tokens': '10000' });
    expect(Number(res.headers['x-ratelimit-remaining-tokens'])).toBeLessThan(10_000);
    const stream = await chat({ model: 'mock-small', messages: hi, stream: true }, key.plaintext);
    expect(stream.headers['content-type']).toContain('text/event-stream');
    expect(stream.headers['x-ratelimit-remaining-requests']).toBe('3');
  });

  it('uses the env defaults (60 req/min, 200k tokens/min) for keys without their own limits', async () => {
    const res = await chat({ model: 'mock-small', messages: hi });
    expect(res.headers['x-ratelimit-limit-requests']).toBe('60');
    expect(res.headers['x-ratelimit-limit-tokens']).toBe('200000');
  });

  it('429 rate_limit_exceeded with Retry-After and the headers once the request limit is reached', async () => {
    const key = await gw.newKey({ rpmLimit: 2 });
    expect((await chat({ model: 'mock-small', messages: hi }, key.plaintext)).status).toBe(200);
    expect((await chat({ model: 'mock-small', messages: hi }, key.plaintext)).status).toBe(200);
    const res = await chat({ model: 'mock-small', messages: hi }, key.plaintext);
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_exceeded' });
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(Number(res.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect(res.headers['x-ratelimit-remaining-requests']).toBe('0');
    expect(mock.requests.filter((r) => r.path.endsWith('/chat/completions'))).toHaveLength(2);
    const events = await settled(3);
    expect(events.at(-1)).toMatchObject({ status: 'rejected', error_code: 'rate_limit_exceeded', prompt_tokens: 0, cost_usd: 0 });
  });

  it('counts max_tokens toward the token limit; a request bigger than the whole limit is request_too_large', async () => {
    const key = await gw.newKey({ tpmLimit: 500 });
    const res = await chat({ model: 'mock-small', messages: hi, max_tokens: 1000 }, key.plaintext);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('request_too_large');
    expect(res.headers['retry-after']).toBeDefined();
    expect((await chat({ model: 'mock-small', messages: hi, max_tokens: 100 }, key.plaintext)).status).toBe(200);
  });

  it('never overshoots under concurrency: 50 parallel requests at 10/min → exactly 10 succeed', async () => {
    const key = await gw.newKey({ rpmLimit: 10 });
    const results = await Promise.all(Array.from({ length: 50 }, () => chat({ model: 'mock-small', messages: hi }, key.plaintext)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    expect(results.filter((r) => r.status === 429)).toHaveLength(40);
  });

  it('reserves once per request, not per retry or fallback attempt', async () => {
    const key = await gw.newKey({ rpmLimit: 2 });
    // Two failed attempts, then success on the third (retries), all in one client request.
    const res = await chat({ model: 'mock-small', messages: hi, mock: { scenario: 'error', status: 503, times: 2, key: 'once' } }, key.plaintext);
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-retries']).toBe('2');
    expect(res.headers['x-ratelimit-remaining-requests']).toBe('1');
    // Fallback to the second route (404 falls back without retrying) is still the same request.
    const fallback = await chat({ model: 'chain', messages: hi, mock: { scenario: 'error', status: 404, target_models: ['mock-a'] } }, key.plaintext);
    expect(fallback.status).toBe(200);
    expect(fallback.headers['x-tokenguard-fallback']).toBe('true');
    expect(fallback.headers['x-ratelimit-remaining-requests']).toBe('0');
    expect((await chat({ model: 'mock-small', messages: hi }, key.plaintext)).status).toBe(429);
  });

  it('keys have separate windows', async () => {
    const a = await gw.newKey({ rpmLimit: 1 });
    const b = await gw.newKey({ rpmLimit: 1 });
    expect((await chat({ model: 'mock-small', messages: hi }, a.plaintext)).status).toBe(200);
    expect((await chat({ model: 'mock-small', messages: hi }, a.plaintext)).status).toBe(429);
    expect((await chat({ model: 'mock-small', messages: hi }, b.plaintext)).status).toBe(200);
  });
});

describe('Redis unavailable (RATE_LIMIT_FAILURE_MODE)', () => {
  it('fail_open (default): serves the request and logs a loud warning', async () => {
    limiter().failing = true;
    budgets().failing = true;
    const key = await gw.newKey({ monthlyBudgetUsd: 1 });
    const res = await chat({ model: 'mock-small', messages: hi }, key.plaintext);
    expect(res.status).toBe(200);
    expect(res.headers['x-ratelimit-limit-requests']).toBeUndefined();
    expect(gw.lines().some((l) => l.includes('"level":40') && l.includes('rate limiter unavailable; serving WITHOUT this check'))).toBe(true);
    expect(gw.lines().some((l) => l.includes('budget store unavailable; serving WITHOUT this check'))).toBe(true);
  });

  it('fail_closed: 503 rate_limit_unavailable and no provider call', async () => {
    gw = await buildGateway({ mockUrl: mock.url, env: { ...NO_CACHE, RATE_LIMIT_FAILURE_MODE: 'fail_closed' } });
    limiter().failing = true;
    const res = await chat({ model: 'mock-small', messages: hi });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('rate_limit_unavailable');
    expect(res.headers['retry-after']).toBe('1');
    expect(mock.requests).toHaveLength(0);
  });
});

describe('budgets', () => {
  it('429 budget_exceeded once a tenant budget is reached, with Retry-After until next month', async () => {
    await gw.store.updateTenantSettings(gw.tenantId, { monthlyBudgetUsd: 0 });
    const key = await gw.newKey();
    const res = await chat({ model: 'mock-small', messages: hi }, key.plaintext);
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({ code: 'budget_exceeded', type: 'rate_limit_error' });
    expect(res.body.error.message).toContain('This account');
    const now = new Date();
    const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    expect(Number(res.headers['retry-after'])).toBeCloseTo((nextMonth - Date.now()) / 1000, -1);
    expect(mock.requests).toHaveLength(0);
  });

  it('stops a key once its own spend reaches its budget', async () => {
    await price('mock-small-upstream', 100_000, 100_000); // $0.1 per token: a few requests use it up
    const key = await gw.newKey({ monthlyBudgetUsd: 5 });
    let first429 = -1;
    for (let i = 0; i < 10 && first429 < 0; i++) {
      const res = await chat({ model: 'mock-small', messages: hi, max_tokens: 5 }, key.plaintext);
      await settled(i + 1);
      if (res.status === 429) {
        expect(res.body.error.code).toBe('budget_exceeded');
        expect(res.body.error.message).toContain('This API key');
        first429 = i;
      }
    }
    expect(first429).toBeGreaterThan(0);
    expect(await keyCounter(key.id)).toBeLessThanOrEqual(5_000_000);
  });

  it('releases the reservation when every provider fails (502): nothing is billed', async () => {
    await price('mock-a', 10, 10);
    await price('mock-b', 10, 10);
    const key = await gw.newKey({ monthlyBudgetUsd: 10, tpmLimit: 1000 });
    const res = await chat({ model: 'chain', messages: hi, max_tokens: 100, mock: { scenario: 'error', status: 500 } }, key.plaintext);
    expect(res.status).toBe(502);
    const [event] = await settled();
    expect(event).toMatchObject({ status: 'error', prompt_tokens: 0, completion_tokens: 0, cost_usd: 0 });
    expect(await keyCounter(key.id)).toBe(0);
    // Tokens went back too: the next request sees the full token limit again (minus its own).
    const next = await chat({ model: 'mock-small', messages: hi, max_tokens: 100 }, key.plaintext);
    expect(Number(next.headers['x-ratelimit-remaining-tokens'])).toBeGreaterThan(1000 - 200);
  });

  it('releases the reservation on a provider 4xx before any token', async () => {
    await price('mock-small-upstream', 10, 10);
    const key = await gw.newKey({ monthlyBudgetUsd: 10 });
    const res = await chat({ model: 'mock-small', messages: hi, max_tokens: 50, mock: { scenario: 'error', status: 400 } }, key.plaintext);
    expect(res.status).toBe(400);
    await settled();
    expect(await keyCounter(key.id)).toBe(0);
  });

  it('charges the actual cost even when it exceeds the reservation (no max_tokens given)', async () => {
    await price('mock-small-upstream', 1, 1000);
    const key = await gw.newKey({ monthlyBudgetUsd: 100 });
    const res = await chat({ model: 'mock-small', messages: hi, mock: { content: 'a long answer with many words in it' } }, key.plaintext);
    expect(res.status).toBe(200);
    const [event] = await settled();
    const actualMicros = Math.round(event!.cost_usd * 1e6);
    // Reserved: the prompt only (about 1 µ$ per prompt token). Charged: prompt + completion.
    expect(actualMicros).toBeGreaterThan(event!.prompt_tokens * 1);
    expect(await keyCounter(key.id)).toBe(actualMicros);
  });

  it('rebuilds a missing counter from recorded spend', async () => {
    const backends = memoryAccounting();
    gw = await buildGateway({ mockUrl: mock.url, accounting: backends, env: NO_CACHE });
    const key = await gw.newKey({ monthlyBudgetUsd: 1 });
    await backends.usageStore.insert({
      id: 'earlier',
      events: [{ ...(await settledEvent()), key_id: key.id, cost_usd: 2, timestamp: new Date().toISOString() }],
    });
    const res = await chat({ model: 'mock-small', messages: hi }, key.plaintext);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('budget_exceeded');
    expect(gw.lines().some((l) => l.includes('budget counter rebuilt from recorded spend'))).toBe(true);
  });

  it('counter missing and ClickHouse down: fail_open serves, fail_closed answers 503', async () => {
    const open = memoryAccounting();
    open.usageStore.failing = true;
    gw = await buildGateway({ mockUrl: mock.url, accounting: open, env: NO_CACHE });
    let key = await gw.newKey({ monthlyBudgetUsd: 1 });
    expect((await chat({ model: 'mock-small', messages: hi }, key.plaintext)).status).toBe(200);
    expect(gw.lines().some((l) => l.includes('budget accounting unavailable'))).toBe(true);

    const closed = memoryAccounting();
    closed.usageStore.failing = true;
    gw = await buildGateway({ mockUrl: mock.url, accounting: closed, env: { ...NO_CACHE, RATE_LIMIT_FAILURE_MODE: 'fail_closed' } });
    key = await gw.newKey({ monthlyBudgetUsd: 1 });
    const res = await chat({ model: 'mock-small', messages: hi }, key.plaintext);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('rate_limit_unavailable');
  });

  it('budget rejection gives the reserved tokens back to the rate window', async () => {
    await gw.store.updateTenantSettings(gw.tenantId, { monthlyBudgetUsd: 0 });
    const key = await gw.newKey({ tpmLimit: 1000 });
    expect((await chat({ model: 'mock-small', messages: hi, max_tokens: 900 }, key.plaintext)).status).toBe(429);
    await gw.store.updateTenantSettings(gw.tenantId, { monthlyBudgetUsd: null });
    await gw.cache.invalidateTenant(gw.tenantId);
    expect((await chat({ model: 'mock-small', messages: hi, max_tokens: 900 }, key.plaintext)).status).toBe(200);
  });
});

/** A complete usage event to copy from (one real request). */
async function settledEvent() {
  const fresh = await buildGateway({ mockUrl: mock.url });
  await request(fresh.app).post('/v1/chat/completions').set('Authorization', `Bearer ${fresh.apiKey}`).send({ model: 'mock-small', messages: hi });
  const [event] = await fresh.usageEvents();
  return event!;
}

describe('usage events and pricing', () => {
  it('records one event per request with every column, and no prompt text', async () => {
    await price('mock-small-upstream', 2, 4);
    const res = await request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${gw.apiKey}`)
      .set('x-request-id', 'req-usage-1')
      .send({ model: 'mock-small', messages: [{ role: 'user', content: 'my secret prompt' }] });
    expect(res.status).toBe(200);
    const [event] = await settled();
    expect(event).toMatchObject({
      request_id: 'req-usage-1',
      tenant_id: gw.tenantId,
      requested_model: 'mock-small',
      final_model: 'mock-small-upstream',
      provider: 'mock',
      route_tier: '',
      cache_status: 'bypass',
      similarity: null,
      usage_estimated: false,
      cost_saved_usd: 0,
      price_missing: false,
      status: 'ok',
      error_code: null,
      retries: 0,
      fallback: false,
      stream: false,
      pii_counts: {},
    });
    expect(event!.key_prefix).toMatch(/^tg_live_/);
    expect(event!.cost_usd).toBeCloseTo((event!.prompt_tokens * 2 + event!.completion_tokens * 4) / 1e6, 9);
    expect(event!.gateway_overhead_ms).toBeGreaterThanOrEqual(0);
    expect(event!.gateway_overhead_ms).toBeLessThanOrEqual(event!.latency_ms);
    expect(JSON.stringify(event)).not.toContain('secret prompt');
    expect(JSON.stringify(event)).not.toContain(gw.apiKey);
  });

  it('measures gateway overhead separately from provider latency', async () => {
    await chat({ model: 'mock-small', messages: hi, mock: { latency_ms: 300 } });
    const [event] = await settled();
    expect(event!.latency_ms).toBeGreaterThanOrEqual(300);
    expect(event!.gateway_overhead_ms).toBeLessThan(150);
  });

  it('bills a model with no price at the conservative default, flags price_missing, and warns', async () => {
    await price('some-other-model', 3, 7);
    await chat({ model: 'mock-small', messages: hi });
    const [event] = await settled();
    expect(event!.price_missing).toBe(true);
    expect(event!.cost_usd).toBeCloseTo((event!.prompt_tokens * 3 + event!.completion_tokens * 7) / 1e6, 9);
    expect(event!.cost_usd).toBeGreaterThan(0);
    expect(gw.lines().filter((l) => l.includes('no price for model'))).toHaveLength(1);
  });

  it('uses the price effective at request time; a future price does not apply yet', async () => {
    await price('mock-small-upstream', 1, 1);
    await price('mock-small-upstream', 1000, 1000, new Date(Date.now() + 3_600_000));
    await chat({ model: 'mock-small', messages: hi });
    const [event] = await settled();
    expect(event!.cost_usd).toBeCloseTo((event!.prompt_tokens + event!.completion_tokens) / 1e6, 9);
  });

  it('estimates usage when the provider reports none (usage_estimated)', async () => {
    await chat({ model: 'mock-small', messages: hi, mock: { omit_usage: true, content: 'one two three' } });
    const [event] = await settled();
    expect(event).toMatchObject({ usage_estimated: true });
    expect(event!.completion_tokens).toBeGreaterThan(0);
  });

  it('a cancelled stream bills only the tokens generated before the disconnect', async () => {
    const server = await listen(gw.app);
    try {
      await price('mock-small-upstream', 1, 1);
      const key = await gw.newKey({ monthlyBudgetUsd: 10 });
      const controller = new AbortController();
      const res = await fetch(`${server.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key.plaintext}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-small',
          messages: hi,
          stream: true,
          mock: { content: Array.from({ length: 40 }, (_, i) => `w${i}`).join(' '), token_delay_ms: 50 },
        }),
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      let received = '';
      while ((received.match(/data: /g)?.length ?? 0) < 4) received += new TextDecoder().decode((await reader.read()).value);
      controller.abort();
      const [event] = await settled();
      expect(event).toMatchObject({ status: 'client_cancelled', usage_estimated: true, stream: true });
      expect(event!.completion_tokens).toBeGreaterThan(0);
      expect(event!.completion_tokens).toBeLessThan(20);
      expect(event!.ttft_ms).not.toBeNull();
      expect(await keyCounter(key.id)).toBe(Math.round(event!.cost_usd * 1e6));
    } finally {
      await server.close();
    }
  });

  it('records ttft and provider usage for a completed stream', async () => {
    await chat({ model: 'mock-small', messages: hi, stream: true });
    const [event] = await settled();
    expect(event).toMatchObject({ status: 'ok', stream: true, usage_estimated: false });
    expect(event!.ttft_ms).toBeGreaterThanOrEqual(0);
  });

  it('usage writing never fails a request, even with ClickHouse down', async () => {
    (gw.accounting.usageSink as MemoryUsageStore).failing = true;
    const res = await chat({ model: 'mock-small', messages: hi });
    expect(res.status).toBe(200);
    await gw.gateway.usage.flush();
    expect(gw.gateway.usage.buffered).toBe(1);
  });
});

describe('admin: limits, budgets, prices, spend', () => {
  it('PATCH /admin/keys/:id changes limits immediately (the cached key is invalidated)', async () => {
    const key = await gw.newKey();
    expect((await chat({ model: 'mock-small', messages: hi }, key.plaintext)).headers['x-ratelimit-limit-requests']).toBe('60');
    const res = await admin().patch(`/admin/keys/${key.id}`, { rpm_limit: 3, tpm_limit: 5000, monthly_budget_usd: 2.5 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rpm_limit: 3, tpm_limit: 5000, monthly_budget_usd: 2.5 });
    expect((await chat({ model: 'mock-small', messages: hi }, key.plaintext)).headers['x-ratelimit-limit-requests']).toBe('3');
    expect((await admin().patch(`/admin/keys/${key.id}`, { rpm_limit: null })).body.rpm_limit).toBeNull();
  });

  it('validates limit bodies', async () => {
    const key = await gw.newKey();
    expect((await admin().patch(`/admin/keys/${key.id}`, {})).status).toBe(400);
    expect((await admin().patch(`/admin/keys/${key.id}`, { rpm_limit: 0 })).status).toBe(400);
    expect((await admin().patch(`/admin/keys/${key.id}`, { monthly_budget_usd: -1 })).status).toBe(400);
    expect((await admin().patch(`/admin/keys/${key.id}`, { monthly_budget_usd: 0.0000001 })).status).toBe(400);
    expect((await admin().patch('/admin/keys/00000000-0000-4000-8000-000000000000', { rpm_limit: 1 })).status).toBe(404);
  });

  it('PATCH /admin/tenants/:id sets a budget that applies to cached keys right away', async () => {
    expect((await chat({ model: 'mock-small', messages: hi })).status).toBe(200);
    const res = await admin().patch(`/admin/tenants/${gw.tenantId}`, { monthly_budget_usd: 0 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'active', monthly_budget_usd: 0 });
    expect((await chat({ model: 'mock-small', messages: hi })).body.error.code).toBe('budget_exceeded');
    expect((await admin().patch(`/admin/tenants/${gw.tenantId}`, {})).status).toBe(400);
  });

  it('POST /admin/prices appends; past dates and duplicates are rejected; GET filters', async () => {
    const body = { provider: 'groq', upstream_model: 'llama-3.3-70b-versatile', input_per_mtok: 0.59, output_per_mtok: 0.79 };
    const created = await admin().post('/admin/prices', body);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ provider: 'groq', input_per_mtok: 0.59, output_per_mtok: 0.79 });
    const past = await admin().post('/admin/prices', { ...body, effective_from: '2020-01-01T00:00:00Z' });
    expect(past.status).toBe(400);
    expect(past.body.error.param).toBe('effective_from');
    const future = '2099-01-01T00:00:00.000Z';
    expect((await admin().post('/admin/prices', { ...body, effective_from: future })).status).toBe(201);
    expect((await admin().post('/admin/prices', { ...body, effective_from: future })).status).toBe(409);
    expect((await admin().post('/admin/prices', { ...body, provider: 'nope' })).status).toBe(400);
    expect((await admin().post('/admin/prices', { ...body, input_per_mtok: -1 })).status).toBe(400);
    await admin().post('/admin/prices', { ...body, provider: 'openai', upstream_model: 'gpt-4o-mini' });
    const listed = await admin().get('/admin/prices?provider=groq');
    expect(listed.body.data).toHaveLength(2);
    expect(listed.body.data.map((p: { effective_from: string }) => p.effective_from).at(-1)).toBe(future);
  });

  it('a new price applies to the next request (the price cache is invalidated)', async () => {
    await admin().post('/admin/prices', { provider: 'mock', upstream_model: 'mock-small-upstream', input_per_mtok: 1, output_per_mtok: 1 });
    await chat({ model: 'mock-small', messages: hi });
    expect((await settled())[0]!.price_missing).toBe(false);
  });

  it('GET /admin/tenants/:id/spend reports this month per tenant and key', async () => {
    await price('mock-small-upstream', 1000, 1000);
    await gw.store.updateTenantSettings(gw.tenantId, { monthlyBudgetUsd: 50 });
    await gw.cache.invalidateTenant(gw.tenantId);
    await chat({ model: 'mock-small', messages: hi });
    const [event] = await settled();
    const res = await admin().get(`/admin/tenants/${gw.tenantId}/spend`);
    expect(res.status).toBe(200);
    expect(res.body.month).toBe(month());
    expect(res.body.tenant).toMatchObject({ monthly_budget_usd: 50, source: 'counter' });
    expect(res.body.tenant.spent_usd).toBeCloseTo(event!.cost_usd, 6);
    expect(res.body.keys[0]).toMatchObject({ source: 'recorded' });
    expect(res.body.keys[0].spent_usd).toBeCloseTo(event!.cost_usd, 6);
    expect((await admin().get('/admin/tenants/00000000-0000-4000-8000-000000000000/spend')).status).toBe(404);
  });
});

