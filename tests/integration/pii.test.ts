/**
 * Phase 5 end to end: the provider only ever sees placeholders (all messages, earlier turns,
 * tool-call arguments, tool results, `user`, embeddings), responses are restored (JSON, stream
 * with placeholders split at random points, tool calls, the model's variations), the cache holds
 * redacted text only, per-tenant switches, and counts (never values) in usage events and logs.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryExactCache } from '../../src/cache/exactCache.js';
import type { MemoryVectorStore } from '../../src/cache/vectorStore.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { ADMIN_TOKEN, buildGateway, type BuildOptions, type TestGateway } from '../helpers/gateway.js';
import { aadhaar, card } from '../helpers/pii.js';

let mock: RunningMock;
let gw: TestGateway;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
const build = async (options: BuildOptions = {}) => {
  gw = await buildGateway({ mockUrl: mock.url, ...options, env: { EMBEDDING_PROVIDER: 'mock', ...options.env } });
  return gw;
};
beforeEach(async () => {
  mock.reset();
  await build();
});

const EMAIL = 'priya.sharma@example.com';
const PHONE = '+91 98765 43210';
const PAN = 'ABCPS1234K';
const AADHAAR = aadhaar('23456789012').replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3');
const CARD = card('411111111111111').replace(/(\d{4})(?=\d)/g, '$1 ');
const RAW = [EMAIL, PHONE, PAN, AADHAAR, CARD, '9876543210', AADHAAR.replace(/ /g, ''), CARD.replace(/ /g, '')];
const PROFILE = `I am Priya, email ${EMAIL}, phone ${PHONE}, PAN ${PAN}, Aadhaar ${AADHAAR}, card ${CARD}.`;

const chat = (body: Record<string, unknown>, key = gw.apiKey) =>
  request(gw.app)
    .post('/v1/chat/completions')
    .set('Authorization', `Bearer ${key}`)
    .send({ model: 'mock-small', ...body });
const lastUpstream = () => JSON.stringify(mock.requests.filter((r) => r.path.endsWith('/chat/completions')).at(-1)?.body ?? {});
const expectNoRaw = (text: string) => {
  for (const value of RAW) expect(text, `leaked ${value}`).not.toContain(value);
};
const sseContent = (text: string) =>
  text
    .split('\n\n')
    .filter((e) => e.startsWith('data: {'))
    .map((e) => JSON.parse(e.slice(6)) as { choices: { delta?: { content?: string; tool_calls?: { function?: { arguments?: string } }[] } }[] })
    .flatMap((c) => c.choices.map((ch) => ch.delta));

describe('redaction before the request leaves the gateway', () => {
  it('the provider sees placeholders only: every message, earlier turns, tool calls, tool results, user', async () => {
    const res = await chat({
      user: EMAIL,
      messages: [
        { role: 'system', content: `Escalate to ${EMAIL} if needed.` },
        { role: 'user', content: PROFILE },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'crm', arguments: JSON.stringify({ phone: '9876543210', pan: PAN }) } }] },
        { role: 'tool', tool_call_id: 'c1', content: `Found customer ${EMAIL} with card ${CARD}` },
        { role: 'user', content: [{ type: 'text', text: `Please confirm ${PHONE}` }] },
      ],
      mock: { content: 'ok' },
    });
    expect(res.status).toBe(200);
    const upstream = lastUpstream();
    expectNoRaw(upstream);
    // One value → one placeholder everywhere, including the differently formatted phone.
    expect(upstream).toContain('Escalate to [[PII_EMAIL_1]]');
    expect(upstream).toContain('"user":"[[PII_EMAIL_1]]"');
    expect(upstream).toContain('phone [[PII_PHONE_1]]');
    expect(upstream).toContain('\\"phone\\":\\"[[PII_PHONE_1]]\\"');
    expect(upstream).toContain('Please confirm [[PII_PHONE_1]]');
    expect(upstream).toContain('card [[PII_CARD_1]]');
    expect(upstream).toContain('[[PII_AADHAAR_1]]');
  });

  it('realistic non-PII numbers go through unchanged', async () => {
    const text = 'Order #4111111111111111 placed at 1733580000123; invoice INV-9876543210; see https://shop.in/p/9876543210 and `id=9876543210`.';
    await chat({ messages: [{ role: 'user', content: text }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain(JSON.stringify(text).slice(1, -1));
  });
});

describe('restoring the response', () => {
  it('JSON: the model repeating placeholders gets the real values back', async () => {
    const res = await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { echo: true } });
    expect(res.body.choices[0].message.content).toBe(PROFILE);
  });

  it('tolerates the model changing placeholders; unknown ones stay as written', async () => {
    const content = 'Mail [[pii_email_1]], call PII PHONE 1, PAN [PII-PAN-1]; ignore [[PII_EMAIL_9]].';
    const res = await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { content } });
    expect(res.body.choices[0].message.content).toBe(`Mail ${EMAIL}, call ${PHONE}, PAN ${PAN}; ignore [[PII_EMAIL_9]].`);
  });

  it('stream: placeholders split at random points (30 seeds, re-cut SSE bytes) are restored exactly', async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const res = await chat({ stream: true, messages: [{ role: 'user', content: PROFILE }], mock: { echo: true, chunk_chars: 5, chunk_seed: seed, split_sse: true, split_seed: seed } });
      expect(res.status).toBe(200);
      const deltas = sseContent(res.text);
      expect(deltas.map((d) => d?.content ?? '').join(''), `seed ${seed}`).toBe(PROFILE);
      // No chunk carries a fragment of a placeholder.
      expect(deltas.some((d) => /\[\[|PII_/.test(d?.content ?? ''))).toBe(false);
    }
  });

  it('tool-call arguments are restored, JSON and stream', async () => {
    const tool_call = { name: 'send_email', arguments: '{"to":"[[PII_EMAIL_1]]","phone":"[[PII_PHONE_1]]"}' };
    const expected = JSON.stringify({ to: EMAIL, phone: PHONE });
    const json = await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { tool_call } });
    expect(json.body.choices[0].message.tool_calls[0].function.arguments).toBe(expected);
    const stream = await chat({ stream: true, messages: [{ role: 'user', content: PROFILE }], mock: { tool_call, chunk_chars: 3, chunk_seed: 3 } });
    const args = sseContent(stream.text)
      .flatMap((d) => d?.tool_calls ?? [])
      .map((t) => t.function?.arguments ?? '')
      .join('');
    expect(args).toBe(expected);
  });
});

describe('cache holds redacted text only', () => {
  it("stores placeholders, never values; another user's request hits and gets its own values back", async () => {
    const ask = (email: string) => chat({ messages: [{ role: 'user', content: `Write a short welcome note for ${email}` }], mock: { echo: true } });
    const first = await ask(EMAIL);
    expect(first.headers['x-tokenguard-cache']).toBe('miss');
    expect(first.body.choices[0].message.content).toContain(EMAIL);
    await gw.usageEvents(1);
    await new Promise((r) => setTimeout(r, 20));
    const exact = gw.cacheBackends.exact as MemoryExactCache;
    const vectors = gw.cacheBackends.vectors as MemoryVectorStore;
    const stored = JSON.stringify([...(exact as unknown as { entries: Map<string, unknown> }).entries.values(), ...vectors.points.values()]);
    expect(stored).toContain('[[PII_EMAIL_1]]');
    expect(stored).not.toContain(EMAIL);

    const second = await ask('rahul.verma@example.org');
    expect(second.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(second.body.choices[0].message.content).toBe('Write a short welcome note for rahul.verma@example.org');
    const streamed = await chat({ stream: true, messages: [{ role: 'user', content: 'Write a short welcome note for asha@example.net' }], mock: { echo: true } });
    expect(streamed.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(sseContent(streamed.text).map((d) => d?.content ?? '').join('')).toBe('Write a short welcome note for asha@example.net');
  });

  it('an answer with PII the model wrote itself (not a placeholder) is not cached', async () => {
    const ask = () => chat({ messages: [{ role: 'user', content: 'Who handles refunds?' }], mock: { content: 'Write to refunds.head@example.com' } });
    expect((await ask()).headers['x-tokenguard-cache']).toBe('miss');
    await gw.usageEvents(1);
    await new Promise((r) => setTimeout(r, 20));
    expect((await ask()).headers['x-tokenguard-cache']).toBe('miss');
    expect(mock.requests.filter((r) => r.path.endsWith('/chat/completions'))).toHaveLength(2);
  });
});

describe('settings', () => {
  it('per tenant: switch off, or only some detectors (admin API)', async () => {
    const off = await request(gw.app).patch(`/admin/tenants/${gw.tenantId}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send({ pii_enabled: false });
    expect(off.body).toMatchObject({ pii_enabled: false, pii_detectors: [] });
    await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain(EMAIL);

    const some = await request(gw.app).patch(`/admin/tenants/${gw.tenantId}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send({ pii_enabled: null, pii_detectors: ['email', 'PAN'] });
    expect(some.body).toMatchObject({ pii_enabled: null, pii_detectors: ['email', 'pan'] });
    await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { content: 'ok' } });
    const upstream = lastUpstream();
    expect(upstream).not.toContain(EMAIL);
    expect(upstream).not.toContain(PAN);
    expect(upstream).toContain(PHONE);

    const bad = await request(gw.app).patch(`/admin/tenants/${gw.tenantId}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send({ pii_detectors: ['ssn'] });
    expect(bad.status).toBe(400);
  });

  it('gateway-wide: PII_ENABLED=false and PII_DETECTORS', async () => {
    await build({ env: { PII_ENABLED: 'false' } });
    await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain(EMAIL);
    await build({ env: { PII_DETECTORS: 'phone' } });
    await chat({ messages: [{ role: 'user', content: PROFILE }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain(EMAIL);
    expect(lastUpstream()).not.toContain(PHONE);
  });
});

describe('counts, never values, in usage events and logs', () => {
  it('pii_counts by type; no value or mapping in events or logs, even with DEBUG_LOG_PROMPTS', async () => {
    await build({ env: { DEBUG_LOG_PROMPTS: 'true', LOG_LEVEL: 'debug' } });
    await chat({ messages: [{ role: 'user', content: `${PROFILE} Again: ${EMAIL}` }], mock: { echo: true } });
    const [event] = await gw.usageEvents(1);
    expect(event?.pii_counts).toEqual({ email: 2, phone: 1, pan: 1, aadhaar: 1, card: 1 });
    expectNoRaw(JSON.stringify(event));
    const logs = gw.lines().join('\n');
    expect(logs).toContain('chat request (PII-redacted)');
    expect(logs).toContain('[[PII_EMAIL_1]]');
    expectNoRaw(logs);
  });

  it('embeddings: inputs are redacted before the provider, with counts', async () => {
    const res = await request(gw.app).post('/v1/embeddings').set('Authorization', `Bearer ${gw.apiKey}`).send({ model: 'mock-embed', input: [PROFILE, `contact ${EMAIL}`] });
    expect(res.status).toBe(200);
    const upstream = JSON.stringify(mock.requests.filter((r) => r.path.endsWith('/embeddings')).at(-1)?.body);
    expectNoRaw(upstream);
    expect(upstream).toContain('contact [[PII_EMAIL_1]]');
    const [event] = await gw.usageEvents(1);
    expect(event?.pii_counts).toMatchObject({ email: 2, phone: 1 });
  });
});
