/**
 * Custom PII detectors (Phase 11): Team-plan gating, RE2 validation (no ReDoS, no lookaround or
 * backreferences), examples that must pass before saving, limits, and redaction in chat (API key
 * and playground, JSON and stream) with [[PII_CUSTOM_<NAME>_n]] placeholders restored in the answer.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildAccountsGateway, type AccountsGateway, type Browser } from '../helpers/accounts.js';
import { ADMIN_TOKEN } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: AccountsGateway;
let owner: Browser;
let root: Browser;
let orgId: string;
let apiKey: string;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});

let n = 0;
beforeEach(async () => {
  mock.reset();
  gw = await buildAccountsGateway({ mockUrl: mock.url });
  owner = await gw.login(`owner${++n}`);
  root = await gw.login(`root${n}`, { superAdmin: true });
  orgId = (await owner.post('/api/app/orgs', { name: 'Acme' })).body.id;
  apiKey = (await owner.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' })).body.key;
  return () => gw.close();
});

const setPlan = (plan: 'team' | 'enterprise' | null) => root.patch(`/api/super/orgs/${orgId}/plan`, { plan });
const path = () => `/api/app/orgs/${orgId}/pii-detectors`;
const EMP = { name: 'employee id', pattern: 'EMP-\\d{5}', should_match: ['badge EMP-12345 issued'], should_not_match: ['EMP-1234', 'emp-12345'] };
const chat = (body: Record<string, unknown>) =>
  request(gw.app)
    .post('/v1/chat/completions')
    .set('Authorization', `Bearer ${apiKey}`)
    .send({ model: 'mock-small', ...body });
const lastUpstream = () => JSON.stringify(mock.requests.filter((r) => r.path.endsWith('/chat/completions')).at(-1)?.body ?? {});

describe('plan gating', () => {
  it('Free: listing works, creating is refused, the live test still works', async () => {
    expect((await owner.get(path())).body).toEqual({ object: 'list', data: [], limit: 0, applied: false });
    const res = await owner.post(path(), EMP);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('plan_required');
    const test = await owner.post(`${path()}/test`, { pattern: EMP.pattern, should_match: EMP.should_match });
    expect(test.status).toBe(200);
    expect(test.body.passed).toBe(true);
  });

  it('Team: admins create; members only list', async () => {
    await setPlan('team');
    const created = await owner.post(path(), EMP);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'EMPLOYEE_ID', placeholder: '[[PII_CUSTOM_EMPLOYEE_ID_1]]', enabled: true, case_insensitive: false, should_not_match: EMP.should_not_match });
    const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'mem@example.com' });
    const member = await gw.login('mem');
    await member.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });
    expect((await member.get(path())).body.data).toHaveLength(1);
    expect((await member.post(path(), { ...EMP, name: 'other' })).status).toBe(403);
    expect((await member.post(`${path()}/test`, { pattern: 'x' })).status).toBe(403);
    expect((await member.delete(`${path()}/${created.body.id}`)).status).toBe(403);
    expect(gw.accounts.auditLog.filter((e) => e.action === 'pii_detector.create')).toHaveLength(1);
  });
});

describe('validation', () => {
  beforeEach(async () => {
    await setPlan('team');
  });

  it.each([
    ['lookahead', 'EMP(?=-)'],
    ['backreference', '(a)\\1'],
    ['unbalanced', 'EMP-(\\d'],
    ['matches the empty string', 'a*'],
  ])('rejects a pattern RE2 cannot use: %s', async (_label, pattern) => {
    const res = await owner.post(path(), { ...EMP, pattern, should_match: ['a'] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_pattern');
  });

  it('rejects a pattern longer than 500 characters', async () => {
    const res = await owner.post(path(), { ...EMP, pattern: 'a'.repeat(501) });
    expect(res.status).toBe(400);
    expect((await owner.post(`${path()}/test`, { pattern: 'a'.repeat(501) })).status).toBe(400);
  });

  it('refuses to save when examples do not behave as declared, and says which', async () => {
    const res = await owner.post(path(), { ...EMP, should_not_match: ['EMP-99999'] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('detector_examples_failed');
    expect(res.body.error.details.test.examples).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'EMP-99999', expected: 'no_match', matched: true, ok: false })]),
    );
    expect((await owner.post(path(), { ...EMP, should_match: [] })).status).toBe(400);
    expect((await owner.get(path())).body.data).toEqual([]);
  });

  it('the live test reports each example with match positions', async () => {
    const res = await owner.post(`${path()}/test`, { pattern: 'EMP-\\d{5}', case_insensitive: true, should_match: ['x emp-12345 y'], should_not_match: ['EMP-12'] });
    expect(res.body).toEqual({
      valid: true,
      error: null,
      passed: true,
      examples: [
        { text: 'x emp-12345 y', expected: 'match', matched: true, ok: true, matches: [{ start: 2, end: 11 }] },
        { text: 'EMP-12', expected: 'no_match', matched: false, ok: true, matches: [] },
      ],
    });
    const bad = await owner.post(`${path()}/test`, { pattern: '(?<=x)y' });
    expect(bad.body).toMatchObject({ valid: false, passed: false, error: expect.any(String) });
  });

  it('runs in linear time: a classic ReDoS pattern on a long input returns quickly', async () => {
    const started = Date.now();
    const res = await owner.post(`${path()}/test`, { pattern: '(a+)+$', should_not_match: [`${'a'.repeat(199)}!`] });
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1000);
    // Chat text far longer than an example is fine too.
    await owner.post(path(), { name: 'evil', pattern: '(a+)+b', should_match: ['aab'] });
    const t0 = Date.now();
    expect((await chat({ messages: [{ role: 'user', content: `${'a'.repeat(50_000)}!` }], mock: { content: 'ok' } })).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('names: normalised, unique ignoring underscores, at most 20 detectors', async () => {
    expect((await owner.post(path(), { ...EMP, name: 'emp_id' })).body.name).toBe('EMP_ID');
    const clash = await owner.post(path(), { ...EMP, name: 'EMPID' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('detector_name_taken');
    expect((await owner.post(path(), { ...EMP, name: '1abc' })).status).toBe(400);
    expect((await owner.post(path(), { ...EMP, name: 'x'.repeat(33) })).status).toBe(400);
    for (let i = 2; i <= 20; i++) expect((await owner.post(path(), { ...EMP, name: `D${i}` })).status).toBe(201);
    const over = await owner.post(path(), { ...EMP, name: 'D21' });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('detector_limit');
  });

  it('PATCH changes only what is sent and must still pass the examples', async () => {
    const d = (await owner.post(path(), { ...EMP, case_insensitive: true, should_not_match: ['EMP-1'] })).body;
    const renamed = await owner.patch(`${path()}/${d.id}`, { name: 'staff id' });
    expect(renamed.body).toMatchObject({ name: 'STAFF_ID', case_insensitive: true, should_not_match: ['EMP-1'], pattern: EMP.pattern });
    expect((await owner.patch(`${path()}/${d.id}`, { pattern: 'XYZ' })).body.error.code).toBe('detector_examples_failed');
    expect((await owner.patch(`${path()}/${d.id}`, {})).status).toBe(400);
    expect((await owner.patch(`${path()}/00000000-0000-4000-8000-000000000000`, { enabled: false })).status).toBe(404);
    expect((await owner.delete(`${path()}/${d.id}`)).status).toBe(204);
    expect((await owner.delete(`${path()}/${d.id}`)).status).toBe(404);
  });
});

describe('redaction in chat', () => {
  beforeEach(async () => {
    await setPlan('team');
    await owner.post(path(), EMP);
  });

  it('the provider sees [[PII_CUSTOM_…]] and the answer is restored', async () => {
    const res = await chat({ messages: [{ role: 'user', content: 'Reset access for EMP-12345 and EMP-67890, then EMP-12345 again.' }], mock: { echo: true } });
    expect(res.status).toBe(200);
    const upstream = lastUpstream();
    expect(upstream).not.toContain('EMP-12345');
    expect(upstream).not.toContain('EMP-67890');
    expect(upstream).toContain('[[PII_CUSTOM_EMPLOYEE_ID_1]]');
    expect(upstream).toContain('[[PII_CUSTOM_EMPLOYEE_ID_2]]');
    expect(res.body.choices[0].message.content).toBe('Reset access for EMP-12345 and EMP-67890, then EMP-12345 again.');
    const [event] = await gw.usageEvents(1);
    expect(event?.pii_counts).toMatchObject({ custom: 3 }); // occurrences, not distinct values
  });

  it('streams: placeholders split across chunks are restored', async () => {
    const res = await chat({ stream: true, messages: [{ role: 'user', content: 'Badge EMP-54321 please' }], mock: { echo: true, chunkSize: 3 } })
      .buffer(true)
      .parse((r, cb) => {
        let text = '';
        r.on('data', (c: Buffer) => (text += c.toString('utf8')));
        r.on('end', () => cb(null, text));
      });
    expect(res.status).toBe(200);
    const text = String(res.body)
      .split('\n\n')
      .filter((e) => e.startsWith('data: {'))
      .map((e) => (JSON.parse(e.slice(6)) as { choices: { delta?: { content?: string } }[] }).choices[0]?.delta?.content ?? '')
      .join('');
    expect(text).toBe('Badge EMP-54321 please');
    expect(lastUpstream()).not.toContain('EMP-54321');
  });

  it('built-in detectors run first: an overlapping custom match is not used', async () => {
    await owner.post(path(), { name: 'mailish', pattern: '[a-z]+@[a-z]+', should_match: ['me@acme'] });
    await chat({ messages: [{ role: 'user', content: 'Mail priya@example.com about EMP-12345' }], mock: { content: 'ok' } });
    const upstream = lastUpstream();
    expect(upstream).toContain('[[PII_EMAIL_1]]');
    expect(upstream).toContain('[[PII_CUSTOM_EMPLOYEE_ID_1]]');
    expect(upstream).not.toContain('CUSTOM_MAILISH');
  });

  it('the playground applies them too', async () => {
    const res = await owner
      .post(`/api/app/orgs/${orgId}/playground/chat`, { model: 'mock-small', messages: [{ role: 'user', content: 'id EMP-11111' }], mock: { echo: true } })
      .buffer(true)
      .parse((r, cb) => {
        let text = '';
        r.on('data', (c: Buffer) => (text += c.toString('utf8')));
        r.on('end', () => cb(null, text));
      });
    expect(res.status).toBe(200);
    expect(lastUpstream()).toContain('[[PII_CUSTOM_EMPLOYEE_ID_1]]');
  });

  it('disabled detectors, and every detector after a downgrade, stop applying at once', async () => {
    // Distinct prompts each time: an identical one would be answered from the response cache.
    const id = (await owner.get(path())).body.data[0].id;
    await owner.patch(`${path()}/${id}`, { enabled: false });
    await chat({ messages: [{ role: 'user', content: 'one EMP-12345' }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain('EMP-12345');
    await owner.patch(`${path()}/${id}`, { enabled: true });
    await chat({ messages: [{ role: 'user', content: 'two EMP-12345' }], mock: { content: 'ok' } });
    expect(lastUpstream()).not.toContain('EMP-12345');
    await setPlan(null);
    await chat({ messages: [{ role: 'user', content: 'three EMP-12345' }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain('three EMP-12345');
    expect((await owner.get(path())).body).toMatchObject({ applied: false, data: [expect.objectContaining({ enabled: true })] });
  });

  it('fails closed: if the detectors cannot be loaded, the request is refused rather than sent unredacted', async () => {
    const spy = vi.spyOn(gw.accounts, 'listPiiDetectors').mockRejectedValue(new Error('db down'));
    gw.gateway.customPii?.invalidate(orgId);
    const res = await chat({ messages: [{ role: 'user', content: 'EMP-12345' }], mock: { content: 'ok' } });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('pii_unavailable');
    expect(mock.requests.filter((r) => r.path.endsWith('/chat/completions'))).toEqual([]);
    spy.mockRestore();
    expect((await chat({ messages: [{ role: 'user', content: 'again EMP-12345' }], mock: { content: 'ok' } })).status).toBe(200);
    expect(lastUpstream()).not.toContain('EMP-12345');
  });

  it('an org with PII redaction switched off sends text as is', async () => {
    const off = await request(gw.app).patch(`/admin/tenants/${orgId}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send({ pii_enabled: false });
    expect(off.status).toBe(200);
    await chat({ messages: [{ role: 'user', content: 'EMP-12345' }], mock: { content: 'ok' } });
    expect(lastUpstream()).toContain('EMP-12345');
  });
});
