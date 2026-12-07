/**
 * Web-app playground: the chat handler behind a session instead of an API key, always streamed,
 * with a final `tokenguard` event describing what happened (for the side panel).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChatInspection } from '../../src/routes/chat.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildAccountsGateway, type AccountsGateway, type Browser } from '../helpers/accounts.js';

let mock: RunningMock;
let gw: AccountsGateway;
let owner: Browser;
let orgId: string;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  gw = await buildAccountsGateway({ mockUrl: mock.url, env: { OPENAI_BASE_URL: `${mock.url}/v1` } });
  owner = await gw.login('owner');
  orgId = (await owner.post('/api/app/orgs', { name: 'Play' })).body.id;
});

interface Sse {
  status: number;
  data: unknown[];
  inspection: ChatInspection | null;
  text: string;
}

/** Sends a playground request and splits the SSE body into data events and the inspection. */
async function play(b: Browser, body: object, org = orgId): Promise<Sse> {
  const res = await b
    .post(`/api/app/orgs/${org}/playground/chat`, body)
    .buffer(true)
    .parse((r, cb) => {
      let text = '';
      r.on('data', (c: Buffer) => (text += c.toString('utf8')));
      r.on('end', () => cb(null, text));
    });
  const raw = typeof res.body === 'string' ? res.body : '';
  const data: unknown[] = [];
  let inspection: ChatInspection | null = null;
  for (const block of raw.split('\n\n')) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const payload = /^data: (.+)$/m.exec(block)?.[1];
    if (!payload) continue;
    if (event === 'tokenguard') inspection = JSON.parse(payload) as ChatInspection;
    else if (payload !== '[DONE]') data.push(JSON.parse(payload));
  }
  const text = data.map((d) => (d as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content ?? '').join('');
  return { status: res.status, data, inspection, text };
}

describe('playground', () => {
  it('streams an answer and ends with what happened, before [DONE]', async () => {
    const res = await play(owner, { model: 'mock-small', messages: [{ role: 'user', content: 'Hi' }], stream: false, mock: { content: 'Hello there' } });
    expect(res.status).toBe(200);
    expect(res.text).toBe('Hello there');
    expect(res.inspection?.messages).toEqual([{ role: 'user', content: 'Hi' }]);
    expect(res.inspection?.event).toMatchObject({
      tenant_id: orgId,
      key_prefix: 'playground',
      requested_model: 'mock-small',
      final_model: 'mock-small-upstream',
      provider: 'mock',
      cache_status: 'miss',
      status: 'ok',
      stream: true,
      fallback: false,
      retries: 0,
    });
    expect(res.inspection?.event?.key_id).toMatch(/^playground:[0-9a-f-]{36}$/);
    expect(res.inspection?.event?.ttft_ms).toEqual(expect.any(Number));
    expect(res.inspection?.event?.completion_tokens).toBeGreaterThan(0);
    expect(res.inspection?.routes).toEqual([expect.objectContaining({ provider: 'mock', outcome: 'ok' })]);
    // The usage event is the same one recorded for the dashboard and usage logs.
    const recorded = await gw.usageEvents(1);
    expect(recorded.find((e) => e.request_id === res.inspection?.event?.request_id)).toEqual(res.inspection?.event);
  });

  it('shows the redacted messages the model saw, while the answer is restored', async () => {
    await gw.store.updateTenantSettings(orgId, { piiEnabled: true });
    const res = await play(owner, { model: 'mock-small', messages: [{ role: 'user', content: 'Email asha@example.com please' }], mock: { echo: true } });
    expect(res.inspection?.messages).toEqual([{ role: 'user', content: 'Email [[PII_EMAIL_1]] please' }]);
    expect(res.text).toBe('Email asha@example.com please');
    expect(res.inspection?.event?.pii_counts).toEqual({ email: 1 });
  });

  it('reports cache hits, fallbacks and the auto-routing tier', async () => {
    const ask = { model: 'mock-small', messages: [{ role: 'user', content: 'What is 2+2?' }], mock: { content: 'Four' } };
    expect((await play(owner, ask)).inspection?.event?.cache_status).toBe('miss');
    const hit = await play(owner, ask);
    expect(hit.text).toBe('Four');
    expect(hit.inspection?.event).toMatchObject({ cache_status: 'hit-exact', provider: 'cache', cost_usd: 0 });

    const fallback = await play(owner, { model: 'chain', messages: [{ role: 'user', content: 'x' }], mock: { scenario: 'error', status: 404, target_models: ['mock-a'] } });
    expect(fallback.inspection?.event).toMatchObject({ fallback: true, final_model: 'mock-b' });
    expect(fallback.inspection?.routes.map((r) => [r.upstreamModel, r.outcome])).toEqual([
      ['mock-a', 'failed'],
      ['mock-b', 'ok'],
    ]);
  });

  it('members may use it; disabled orgs and non-members may not', async () => {
    const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'member@example.com', role: 'MEMBER' });
    const member = await gw.login('member');
    await member.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });
    expect((await play(member, { model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(200);

    const stranger = await gw.login('stranger');
    expect((await play(stranger, { model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(404);

    await gw.store.setTenantStatus(orgId, 'disabled');
    expect((await play(owner, { model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(403);
  });

  it('a bad request is a normal JSON error; /v1 responses carry no tokenguard event', async () => {
    const bad = await owner.post(`/api/app/orgs/${orgId}/playground/chat`, { model: 'mock-small' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.param).toBe('messages');
    const missing = await owner.post(`/api/app/orgs/${orgId}/playground/chat`, { model: 'nope', messages: [{ role: 'user', content: 'x' }] });
    expect(missing.status).toBe(404);
    const v1 = await (await import('supertest'))
      .default(gw.app)
      .post('/v1/chat/completions')
      .set('authorization', `Bearer ${gw.apiKey}`)
      .send({ model: 'mock-small', stream: true, messages: [{ role: 'user', content: 'hi' }] })
      .buffer(true)
      .parse((r, cb) => {
        let text = '';
        r.on('data', (c: Buffer) => (text += c.toString('utf8')));
        r.on('end', () => cb(null, text));
      });
    expect(String(v1.body)).not.toContain('event: tokenguard');
    expect(String(v1.body)).toContain('data: [DONE]');
  });
});

it('lists the models the playground can use', async () => {
  const res = await owner.get(`/api/app/orgs/${orgId}/models`);
  const ids = res.body.data.map((m: { id: string }) => m.id);
  expect(ids).toContain('mock-small');
  expect(ids).not.toContain('mock-disabled');
  expect(res.body.data.find((m: { id: string }) => m.id === 'mock-small').providers).toEqual(['mock']);
});

describe('usage logs', () => {
  it("lists the org's requests newest first, filtered and paged, without prompts", async () => {
    for (const content of ['one', 'two', 'three']) await play(owner, { model: 'mock-small', messages: [{ role: 'user', content: `secret ${content}` }] });
    await play(owner, { model: 'chain', messages: [{ role: 'user', content: 'x' }], mock: { scenario: 'error', status: 500 } });
    await gw.usageEvents(4);
    const all = await owner.get(`/api/app/orgs/${orgId}/usage`);
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(4);
    expect(all.body.data[0]).toMatchObject({ requested_model: 'chain', status: 'error', key_prefix: 'playground' });
    expect(all.body.data[0]).not.toHaveProperty('tenant_id');
    expect(JSON.stringify(all.body)).not.toContain('secret');

    const errorsOnly = await owner.get(`/api/app/orgs/${orgId}/usage?status=errors`);
    expect(errorsOnly.body.data.map((r: { requested_model: string }) => r.requested_model)).toEqual(['chain']);
    const byModel = await owner.get(`/api/app/orgs/${orgId}/usage?model=mock-small&limit=2`);
    expect(byModel.body.data).toHaveLength(2);
    const next = await owner.get(`/api/app/orgs/${orgId}/usage?model=mock-small&limit=2&cursor=${byModel.body.next_cursor}`);
    expect(next.body.data).toHaveLength(1);
    expect(next.body.next_cursor).toBeNull();
    const ids = [...byModel.body.data, ...next.body.data].map((r: { request_id: string }) => r.request_id);
    expect(new Set(ids).size).toBe(3);

    expect((await owner.get(`/api/app/orgs/${orgId}/usage?cursor=garbage`)).body.error.param).toBe('cursor');
    expect((await owner.get(`/api/app/orgs/${orgId}/usage?limit=1000`)).status).toBe(400);
    expect((await owner.get(`/api/app/orgs/${orgId}/usage?status=everything`)).status).toBe(400);
    await owner.patch(`/api/app/orgs/${orgId}`, { monthly_budget_usd: 10 });
    const stats = await owner.get(`/api/app/orgs/${orgId}/stats?range=7d`);
    expect(stats.body.budget).toMatchObject({ monthly_budget_usd: 10, spent_usd: expect.any(Number) });
    expect(stats.body.totals.requests).toBe(4);
  });

  it("another org's usage never shows up", async () => {
    await play(owner, { model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    await gw.usageEvents(1);
    const other = await gw.login('other');
    const otherOrg = (await other.post('/api/app/orgs', { name: 'Other' })).body.id;
    expect((await other.get(`/api/app/orgs/${otherOrg}/usage`)).body.data).toEqual([]);
  });
});

describe('provider key test', () => {
  it('checks the stored key with one read-only call; admins only', async () => {
    const test = (b: Browser, provider = 'openai') => b.post(`/api/app/orgs/${orgId}/provider-keys/${provider}/test`);
    expect((await test(owner)).status).toBe(404); // nothing stored yet
    await owner.put(`/api/app/orgs/${orgId}/provider-keys/openai`, { api_key: 'sk-fakefakefake5678' });
    const ok = await test(owner);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ provider: 'openai', status: 'ok', http_status: 200 });
    expect(JSON.stringify(ok.body)).not.toContain('fake5678');
    expect(gw.lines().join('\n')).not.toContain('sk-fakefakefake5678');
    expect((await test(owner, 'mock')).status).toBe(404);

    const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'm@example.com', role: 'MEMBER' });
    const member = await gw.login('m', { email: 'm@example.com' });
    await member.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });
    expect((await test(member)).status).toBe(403);
  });
});

