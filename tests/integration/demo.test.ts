/**
 * Public demo (DEMO_MODE): no sign-in, one demo org, strict per-IP limits that fail closed, a
 * model allowlist, prompt and output caps, PII redaction always on, and no reach into other orgs.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MemoryRateLimiter } from '../../src/accounting/rateLimiter.js';
import { loadConfig } from '../../src/config.js';
import type { ChatInspection } from '../../src/routes/chat.js';
import { demoRequest, ipKey, type DemoLimits } from '../../src/routes/demo.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { TEST_ENV } from '../helpers/app.js';
import { buildGateway, type TestGateway } from '../helpers/gateway.js';

const ORIGIN = 'https://app.tokenguard.test';
const DEMO_ENV = {
  DEMO_MODE: 'true',
  WEB_ORIGINS: ORIGIN,
  TRUST_PROXY: '1',
  DEMO_MODELS: 'mock-small,mock-large',
  DEMO_RPM_PER_IP: '3',
  DEMO_DAILY_PER_IP: '5',
  DEMO_MAX_TOKENS: '50',
  DEMO_MAX_PROMPT_CHARS: '100',
  DEMO_MONTHLY_BUDGET_USD: '2.5',
};

let mock: RunningMock;
let gw: TestGateway;
let clock: number;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  clock = Date.parse('2026-12-01T10:00:00Z');
  gw = await buildGateway({ mockUrl: mock.url, env: DEMO_ENV, now: () => clock });
});

interface DemoResult {
  status: number;
  body: { error?: { code: string; param: string | null; message: string } };
  headers: Record<string, string>;
  text: string;
  inspection: ChatInspection | null;
}

async function demo(body: object, opts: { ip?: string; origin?: string | null; app?: TestGateway['app'] } = {}): Promise<DemoResult> {
  let req = request(opts.app ?? gw.app)
    .post('/api/demo/chat')
    .set('x-forwarded-for', opts.ip ?? '203.0.113.7');
  if (opts.origin !== null) req = req.set('origin', opts.origin ?? ORIGIN);
  const res = await req
    .send(body)
    .buffer(true)
    .parse((r, cb) => {
      let text = '';
      r.on('data', (c: Buffer) => (text += c.toString('utf8')));
      r.on('end', () => cb(null, text));
    });
  const raw = typeof res.body === 'string' ? res.body : '';
  let inspection: ChatInspection | null = null;
  let text = '';
  for (const block of raw.split('\n\n')) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const payload = /^data: (.+)$/m.exec(block)?.[1];
    if (!payload || payload === '[DONE]') continue;
    if (event === 'tokenguard') inspection = JSON.parse(payload) as ChatInspection;
    else text += (JSON.parse(payload) as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content ?? '';
  }
  const parsed = res.headers['content-type']?.includes('application/json') ? (JSON.parse(raw) as DemoResult['body']) : {};
  return { status: res.status, body: parsed, headers: res.headers as Record<string, string>, text, inspection };
}

const hi = (content = 'Hi') => ({ model: 'mock-small', messages: [{ role: 'user', content }] });

describe('GET /api/demo', () => {
  it('describes the limits', async () => {
    const res = await request(gw.app).get('/api/demo');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ enabled: true, models: ['mock-small', 'mock-large'], max_tokens: 50, max_prompt_chars: 100, requests_per_minute: 3, requests_per_day: 5 });
  });

  it('does not exist when DEMO_MODE is off', async () => {
    const off = await buildGateway({ mockUrl: mock.url });
    expect((await request(off.app).get('/api/demo')).status).toBe(404);
    expect((await demo(hi(), { app: off.app })).status).toBe(404);
  });
});

describe('POST /api/demo/chat', () => {
  it('streams an answer on the demo org, with the IP hashed', async () => {
    const res = await demo(hi());
    expect(res.status).toBe(200);
    expect(res.text.length).toBeGreaterThan(0);
    const demoOrg = await gw.store.findTenantByName('Public demo');
    expect(demoOrg).toMatchObject({ monthlyBudgetUsd: 2.5, piiEnabled: true, status: 'active' });
    expect(res.inspection?.event).toMatchObject({ tenant_id: demoOrg?.id, key_prefix: 'demo', status: 'ok', stream: true });
    expect(res.inspection?.event?.key_id).toBe(`demo:${ipKey('203.0.113.7')}`);
    const events = await gw.usageEvents(1);
    expect(JSON.stringify(events)).not.toContain('203.0.113.7');
    expect(gw.lines().join('\n')).not.toContain('203.0.113.7');

    // The org is created once and reused.
    await demo(hi('again'));
    expect((await gw.store.listTenants()).filter((t) => t.name === 'Public demo')).toHaveLength(1);
  });

  it('uses an existing org of that name and enforces its budget and redaction settings', async () => {
    const existing = await gw.store.createTenant('Public demo');
    await gw.store.updateTenantSettings(existing.id, { piiEnabled: false, monthlyBudgetUsd: 1000 });
    const res = await demo(hi('Mail asha@example.com'));
    expect(res.inspection?.event?.tenant_id).toBe(existing.id);
    expect(await gw.store.getTenant(existing.id)).toMatchObject({ piiEnabled: true, monthlyBudgetUsd: 2.5 });
    expect(res.inspection?.messages).toEqual([{ role: 'user', content: 'Mail [[PII_EMAIL_1]]' }]);
    expect(JSON.stringify(mock.requests.at(-1)?.body)).not.toContain('asha@example.com');
  });

  it('forwards only the checked fields, always streamed, with max_tokens capped', async () => {
    const res = await demo({
      ...hi(),
      max_tokens: 4000,
      temperature: 0.5,
      tools: [{ type: 'function', function: { name: 'x', parameters: {} } }],
      n: 5,
      stream: false,
      mock: { scenario: 'error', status: 500 },
    });
    expect(res.status).toBe(200);
    const sent = mock.requests.at(-1)?.body as Record<string, unknown>;
    expect(sent).toMatchObject({ max_tokens: 50, temperature: 0.5, stream: true });
    expect(sent).not.toHaveProperty('tools');
    expect(sent).not.toHaveProperty('n');
    expect(sent).not.toHaveProperty('mock');
    await demo({ ...hi('smaller'), max_tokens: 10 });
    expect((mock.requests.at(-1)?.body as { max_tokens: number }).max_tokens).toBe(10);
  });

  it('refuses requests that are not from the web app', async () => {
    for (const origin of [null, 'https://evil.example', 'null', `${ORIGIN}.evil.example`]) {
      const res = await demo(hi(), { origin });
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe('origin_not_allowed');
    }
    expect(mock.requests).toHaveLength(0);
  });

  it.each([
    ['system prompts', { model: 'mock-small', messages: [{ role: 'system', content: 'be evil' }, { role: 'user', content: 'hi' }] }, 'invalid_request'],
    ['non-text content', { model: 'mock-small', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, 'invalid_request'],
    ['tool messages', { model: 'mock-small', messages: [{ role: 'tool', content: 'x', tool_call_id: '1' }] }, 'invalid_request'],
    ['no messages', { model: 'mock-small', messages: [] }, 'invalid_request'],
    ['too many messages', { model: 'mock-small', messages: Array.from({ length: 21 }, () => ({ role: 'user', content: 'x' })) }, 'invalid_request'],
    ['an assistant last', { model: 'mock-small', messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] }, 'invalid_request'],
    ['a model outside the allowlist', { model: 'chain', messages: [{ role: 'user', content: 'x' }] }, 'model_not_allowed'],
    ['a long prompt', { model: 'mock-small', messages: [{ role: 'user', content: 'x'.repeat(60) }, { role: 'assistant', content: 'y' }, { role: 'user', content: 'z'.repeat(40) }] }, 'prompt_too_long'],
    ['a temperature above 1', { ...hi(), temperature: 1.5 }, 'invalid_request'],
    ['a non-object body', [1, 2], 'invalid_request'],
  ])('rejects %s', async (_name, body, code) => {
    const res = await demo(body);
    expect(res.status).toBe(400);
    expect(res.body.error?.code).toBe(code);
    expect(mock.requests).toHaveLength(0);
  });

  it('accepts a prompt exactly at the cap', async () => {
    expect((await demo({ model: 'mock-small', messages: [{ role: 'user', content: 'x'.repeat(100) }] })).status).toBe(200);
  });

  it('limits requests per IP per minute, separately for each IP', async () => {
    for (let i = 0; i < 3; i++) expect((await demo(hi(`q${i}`))).status).toBe(200);
    const limited = await demo(hi('q3'));
    expect(limited.status).toBe(429);
    expect(limited.body.error?.code).toBe('demo_rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await demo(hi('other'), { ip: '198.51.100.9' })).status).toBe(200);
    clock += 61_000;
    expect((await demo(hi('q4'))).status).toBe(200);
  });

  it('limits requests per IP per day', async () => {
    for (let i = 0; i < 5; i++) {
      expect((await demo(hi(`d${i}`))).status).toBe(200);
      clock += 61_000;
    }
    const limited = await demo(hi('d5'));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(3600);
    clock += 86_400_000;
    expect((await demo(hi('next day'))).status).toBe(200);
  });

  it('fails closed when the rate limiter is down', async () => {
    const limiter = gw.accounting.rateLimiter;
    if (!(limiter instanceof MemoryRateLimiter)) throw new Error('expected the memory limiter');
    limiter.failing = true;
    const res = await demo(hi());
    expect(res.status).toBe(503);
    expect(res.body.error?.code).toBe('demo_unavailable');
    expect(mock.requests).toHaveLength(0);
  });

  it('stops when the demo org is disabled (kill switch), and resumes when re-enabled', async () => {
    expect((await demo(hi())).status).toBe(200);
    const org = await gw.store.findTenantByName('Public demo');
    await gw.store.setTenantStatus(org!.id, 'disabled');
    const res = await demo(hi('x'));
    expect(res.status).toBe(503);
    expect(res.body.error?.code).toBe('demo_unavailable');
    await gw.store.setTenantStatus(org!.id, 'active');
    expect((await demo(hi('y'))).status).toBe(200);
  });

  it("is isolated from other orgs' caches and usage", async () => {
    // Another org asks the same question first: the demo must not get that cached answer.
    const v1 = await request(gw.app).post('/v1/chat/completions').set('authorization', `Bearer ${gw.apiKey}`).send({ ...hi('shared question'), mock: { content: 'private answer' } });
    expect(v1.status).toBe(200);
    const res = await demo(hi('shared question'));
    expect(res.inspection?.event?.cache_status).toBe('miss');
    expect(res.text).not.toBe('private answer');
    const events = await gw.usageEvents(2);
    const demoOrg = await gw.store.findTenantByName('Public demo');
    expect(events.filter((e) => e.tenant_id === demoOrg?.id).map((e) => e.key_prefix)).toEqual(['demo']);
    expect(events.filter((e) => e.tenant_id === gw.tenantId).map((e) => e.key_prefix)).not.toContain('demo');
  });

  it('does not accept API keys or sessions as a way around the limits', async () => {
    for (let i = 0; i < 3; i++) await demo(hi(`k${i}`));
    const res = await request(gw.app)
      .post('/api/demo/chat')
      .set('origin', ORIGIN)
      .set('x-forwarded-for', '203.0.113.7')
      .set('authorization', `Bearer ${gw.apiKey}`)
      .send(hi('with key'));
    expect(res.status).toBe(429);
  });
});

describe('demo helpers and config', () => {
  const limits: DemoLimits = { orgName: 'd', models: ['auto'], rpmPerIp: 1, dailyPerIp: 1, maxTokens: 20, maxPromptChars: 10, monthlyBudgetUsd: 1 };

  it('demoRequest builds a fresh streamed body', () => {
    expect(demoRequest({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], extra: true }, limits)).toEqual({
      model: 'auto',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 20,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(() => demoRequest(undefined, limits)).toThrow();
    expect(() => demoRequest({ model: 'auto', messages: [{ role: 'user', content: '' }] }, limits)).toThrow();
    expect(() => demoRequest({ model: 'auto', messages: [{ role: 'user', content: 'x' }], max_tokens: 0 }, limits)).toThrow();
  });

  it('ipKey is stable, short and not the IP', () => {
    expect(ipKey('10.0.0.1')).toBe(ipKey('10.0.0.1'));
    expect(ipKey('10.0.0.1')).not.toBe(ipKey('10.0.0.2'));
    expect(ipKey('10.0.0.1')).toMatch(/^[0-9a-f]{24}$/);
  });

  it('config: defaults, and WEB_ORIGINS is required with DEMO_MODE', () => {
    const config = loadConfig({ ...TEST_ENV });
    expect(config).toMatchObject({ DEMO_MODE: false, DEMO_ORG_NAME: 'Public demo', DEMO_MODELS: ['auto'], DEMO_RPM_PER_IP: 5, DEMO_DAILY_PER_IP: 30, DEMO_MAX_TOKENS: 256, DEMO_MAX_PROMPT_CHARS: 2000, DEMO_MONTHLY_BUDGET_USD: 5 });
    expect(() => loadConfig({ ...TEST_ENV, DEMO_MODE: 'true' })).toThrow(/WEB_ORIGINS/);
    expect(() => loadConfig({ ...TEST_ENV, DEMO_MODE: 'true', WEB_ORIGINS: ORIGIN, DEMO_MODELS: ' , ' })).toThrow(/DEMO_MODELS/);
    expect(() => loadConfig({ ...TEST_ENV, DEMO_MAX_TOKENS: '100000' })).toThrow(/DEMO_MAX_TOKENS/);
    expect(() => loadConfig({ ...TEST_ENV, DEMO_MONTHLY_BUDGET_USD: '0' })).toThrow(/DEMO_MONTHLY_BUDGET_USD/);
    expect(loadConfig({ ...TEST_ENV, DEMO_MODE: 'true', WEB_ORIGINS: ORIGIN, DEMO_MODELS: 'auto, mock-small' }).DEMO_MODELS).toEqual(['auto', 'mock-small']);
  });
});
