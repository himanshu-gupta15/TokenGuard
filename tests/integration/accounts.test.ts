/**
 * Phase 8: web-app accounts. Sessions, CSRF, onboarding, roles, last-owner protection, invites,
 * keys, provider keys, deletion, super admin and audit, against FakeIdentity (the real Firebase
 * behaviour is checked against the Auth Emulator in tests/db/firebase.test.ts).
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { absorbCookies, buildAccountsGateway, WEB_ORIGIN, type AccountsGateway, type Browser } from '../helpers/accounts.js';
import { ADMIN_TOKEN, buildGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: AccountsGateway;
beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  gw = await buildAccountsGateway({ mockUrl: mock.url });
});

const DAY = 24 * 3600_000;

async function newOrg(b: Browser, name = 'Acme') {
  const res = await b.post('/api/app/orgs', { name });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** Owner creates an org and invites `uid` with `role`; `uid` accepts. */
async function addMember(owner: Browser, orgId: string, uid: string, role: 'ADMIN' | 'MEMBER' | 'OWNER') {
  const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: `${uid}@example.com`, role });
  expect(invite.status).toBe(201);
  const member = await gw.login(uid);
  const token = new URL(invite.body.invite_url).hash.replace('#token=', '');
  const accepted = await member.post('/api/app/invites/accept', { token });
  expect(accepted.status).toBe(200);
  return member;
}

const chat = (key: string) =>
  request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`).send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });

describe('sessions', () => {
  it('first sign-in creates the user and sets httpOnly Secure SameSite=Lax 5-day cookies', async () => {
    gw.identity.addUser('alice', { name: 'Alice' });
    const res = await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('alice') });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ email: 'alice@example.com', name: 'Alice', email_verified: true });
    expect(res.body.orgs).toEqual([]);
    const cookies = res.headers['set-cookie'] as unknown as string[];
    const session = cookies.find((c) => c.startsWith('__Host-tg_session='));
    expect(session).toMatch(/HttpOnly/);
    expect(session).toMatch(/Secure/);
    expect(session).toMatch(/SameSite=Lax/);
    expect(session).toMatch(/Path=\//);
    expect(session).toMatch(/Max-Age=432000/);
    expect(session).not.toMatch(/Domain=/);
    const csrf = cookies.find((c) => c.startsWith('__Host-tg_csrf='));
    expect(csrf).not.toMatch(/HttpOnly/);
    expect(res.body.csrf_token).toBe(decodeURIComponent(csrf?.split(';')[0]?.split('=')[1] ?? ''));
    expect(gw.accounts.users.size).toBe(1);
  });

  it('two racing first sign-ins create one user; later sign-ins refresh it', async () => {
    gw.identity.addUser('bob');
    const [a, b] = await Promise.all([1, 2].map(() => request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('bob') })));
    expect(a?.status).toBe(200);
    expect(b?.status).toBe(200);
    expect(gw.accounts.users.size).toBe(1);
    expect(a?.body.user.id).toBe(b?.body.user.id);
  });

  it('only a recent sign-in (≤ 5 min) can start a session', async () => {
    gw.identity.addUser('carol');
    const stale = await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('carol', 301) });
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('recent_sign_in_required');
    const fresh = await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('carol', 290) });
    expect(fresh.status).toBe(200);
  });

  it('rejects forged tokens, missing emails and a second account for the same email', async () => {
    const forged = await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: 'fake-id.eyJ1aWQiOiJ4In0aaaaaaaaaaaa' });
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe('invalid_id_token');
    gw.identity.addUser('noemail', { email: null });
    const noEmail = await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('noemail') });
    expect(noEmail.body.error.code).toBe('email_required');
    // Firebase links providers for one email to one uid; if two uids ever arrive, never two users.
    await gw.login('google-uid', { email: 'Dana@Example.com' });
    gw.identity.addUser('password-uid', { email: 'dana@example.com' });
    const dup = await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('password-uid') });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('email_in_use');
    expect([...gw.accounts.users.values()].filter((u) => u.email.toLowerCase() === 'dana@example.com')).toHaveLength(1);
  });

  it('CSRF: state changes need a web-app Origin and, with a session, the CSRF header', async () => {
    gw.identity.addUser('erin');
    const noOrigin = await request(gw.app).post('/api/auth/session').send({ id_token: gw.identity.signIn('erin') });
    expect(noOrigin.status).toBe(403);
    expect(noOrigin.body.error.code).toBe('csrf_origin');
    const evil = await request(gw.app).post('/api/auth/session').set('Origin', 'https://evil.example').send({ id_token: gw.identity.signIn('erin') });
    expect(evil.body.error.code).toBe('csrf_origin');
    const viaReferer = await request(gw.app).post('/api/auth/session').set('Referer', `${WEB_ORIGIN}/sign-in`).send({ id_token: gw.identity.signIn('erin') });
    expect(viaReferer.status).toBe(200);

    const b = await gw.login('erin');
    const cookie = [...b.cookies].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
    const noToken = await request(gw.app).post('/api/app/orgs').set('Origin', WEB_ORIGIN).set('Cookie', cookie).send({ name: 'x' });
    expect(noToken.status).toBe(403);
    expect(noToken.body.error.code).toBe('csrf_token');
    const wrongToken = await request(gw.app).post('/api/app/orgs').set('Origin', WEB_ORIGIN).set('Cookie', cookie).set('x-csrf-token', 'nope').send({ name: 'x' });
    expect(wrongToken.body.error.code).toBe('csrf_token');
    // Reads need no CSRF token.
    expect((await request(gw.app).get('/api/app/me').set('Cookie', cookie)).status).toBe(200);
    expect((await b.post('/api/app/orgs', { name: 'x' })).status).toBe(201);
  });

  it('no or bad cookie → 401; logout clears cookies and revokes every session', async () => {
    expect((await request(gw.app).get('/api/app/me')).body.error.code).toBe('session_required');
    expect((await request(gw.app).get('/api/app/me').set('Cookie', '__Host-tg_session=garbage')).body.error.code).toBe('session_invalid');
    const b = await gw.login('frank');
    const stolen = new Map(b.cookies);
    gw.advance(2000);
    expect((await b.post('/api/auth/logout')).status).toBe(204);
    expect(b.cookies.size).toBe(0);
    const reuse = await gw.browser('frank', stolen).get('/api/app/me');
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('session_invalid');
    // A fresh sign-in after logout works.
    gw.advance(2000);
    expect((await (await gw.login('frank')).get('/api/app/me')).status).toBe(200);
  });

  it('a user disabled or deleted in Firebase is rejected on the next request', async () => {
    const b = await gw.login('gina');
    const u = gw.identity.users.get('gina');
    if (u) u.disabled = true;
    const disabled = await b.get('/api/app/me');
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe('account_disabled');
    const h = await gw.login('hank');
    gw.identity.users.delete('hank');
    expect((await h.get('/api/app/me')).status).toBe(401);
  });

  it('Firebase unreachable → 503, not a sign-out', async () => {
    const b = await gw.login('ivan');
    gw.identity.down = true;
    const res = await b.get('/api/app/me');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('identity_unavailable');
    expect(b.cookies.has('__Host-tg_session')).toBe(true);
  });

  it('auth endpoints are rate limited per IP', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { AUTH_RATE_LIMIT_PER_MINUTE: '3' } });
    gw.identity.addUser('jo');
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await request(gw.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({ id_token: gw.identity.signIn('jo') })).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    const limited = await request(gw.app).post('/api/auth/logout').set('Origin', WEB_ORIGIN);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('onboarding and organizations', () => {
  it('a user without an org gets an empty org list; creating one makes them OWNER', async () => {
    const b = await gw.login('kim');
    expect((await b.get('/api/app/me')).body.orgs).toEqual([]);
    const orgId = await newOrg(b, 'Kim Co');
    const me = await b.get('/api/app/me');
    expect(me.body.orgs).toEqual([expect.objectContaining({ id: orgId, name: 'Kim Co', role: 'OWNER' })]);
    expect(me.body.super_admin).toBe(false);
  });

  it('a user can belong to several orgs; each request is checked against membership', async () => {
    const b = await gw.login('lee');
    const one = await newOrg(b, 'One');
    const two = await newOrg(b, 'Two');
    expect((await b.get('/api/app/me')).body.orgs.map((o: { id: string }) => o.id)).toEqual([one, two]);
    const stranger = await gw.login('mo');
    expect((await stranger.get(`/api/app/orgs/${one}`)).status).toBe(404);
    expect((await stranger.get(`/api/app/orgs/${one}/keys`)).body.error.code).toBe('org_not_found');
    expect((await stranger.get('/api/app/orgs/not-a-uuid')).status).toBe(404);
  });

  it('rename and budget need ADMIN; delete needs OWNER and the exact name', async () => {
    const owner = await gw.login('nia');
    const orgId = await newOrg(owner, 'Nia Labs');
    const member = await addMember(owner, orgId, 'omar', 'MEMBER');
    expect((await member.patch(`/api/app/orgs/${orgId}`, { name: 'x' })).status).toBe(403);
    const admin = await addMember(owner, orgId, 'pat', 'ADMIN');
    const patched = await admin.patch(`/api/app/orgs/${orgId}`, { name: 'Nia Labs 2', monthly_budget_usd: 50 });
    expect(patched.body).toMatchObject({ name: 'Nia Labs 2', monthly_budget_usd: 50 });
    expect((await admin.delete(`/api/app/orgs/${orgId}`, { confirm_name: 'Nia Labs 2' })).status).toBe(403);
    const wrong = await owner.delete(`/api/app/orgs/${orgId}`, { confirm_name: 'nia labs 2' });
    expect(wrong.body.error.code).toBe('confirmation_mismatch');
    const key = (await owner.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' })).body.key as string;
    expect((await chat(key)).status).toBe(200);
    expect((await owner.delete(`/api/app/orgs/${orgId}`, { confirm_name: 'Nia Labs 2' })).status).toBe(204);
    expect((await chat(key)).status).toBe(401);
    expect((await member.get(`/api/app/orgs/${orgId}`)).status).toBe(404);
    expect((await owner.get('/api/app/me')).body.orgs).toEqual([]);
  });
});

describe('roles', () => {
  it('MEMBER views; ADMIN manages keys, members and invites; OWNER also grants OWNER and transfers', async () => {
    const owner = await gw.login('quinn');
    const orgId = await newOrg(owner);
    const admin = await addMember(owner, orgId, 'rae', 'ADMIN');
    const member = await addMember(owner, orgId, 'sol', 'MEMBER');
    for (const path of ['', '/members', '/keys', '/provider-keys', '/stats']) expect((await member.get(`/api/app/orgs/${orgId}${path}`)).status, path).toBe(200);
    expect((await member.get(`/api/app/orgs/${orgId}/invites`)).status).toBe(403);
    expect((await member.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' })).body.error.code).toBe('insufficient_role');
    expect((await member.post(`/api/app/orgs/${orgId}/invites`, { email: 'x@example.com' })).status).toBe(403);
    expect((await member.put(`/api/app/orgs/${orgId}/provider-keys/openai`, { api_key: 'sk-fakefakefake5678' })).status).toBe(403);

    expect((await admin.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' })).status).toBe(201);
    const memberId = (await member.get('/api/app/me')).body.user.id as string;
    expect((await admin.patch(`/api/app/orgs/${orgId}/members/${memberId}`, { role: 'ADMIN' })).body.role).toBe('ADMIN');
    expect((await admin.patch(`/api/app/orgs/${orgId}/members/${memberId}`, { role: 'OWNER' })).status).toBe(403);
    expect((await admin.post(`/api/app/orgs/${orgId}/invites`, { email: 'o@example.com', role: 'OWNER' })).status).toBe(403);
    const ownerId = (await owner.get('/api/app/me')).body.user.id as string;
    expect((await admin.delete(`/api/app/orgs/${orgId}/members/${ownerId}`)).status).toBe(403);
    expect((await admin.post(`/api/app/orgs/${orgId}/transfer-ownership`, { user_id: memberId })).status).toBe(403);

    expect((await owner.post(`/api/app/orgs/${orgId}/transfer-ownership`, { user_id: memberId })).status).toBe(204);
    const roles = (await owner.get(`/api/app/orgs/${orgId}/members`)).body.data.map((m: { email: string; role: string }) => `${m.email}:${m.role}`);
    expect(roles).toEqual(['quinn@example.com:ADMIN', 'rae@example.com:ADMIN', 'sol@example.com:OWNER']);
  });

  it('the last OWNER cannot leave, be removed or be demoted; with two owners it works', async () => {
    const owner = await gw.login('tess');
    const orgId = await newOrg(owner);
    const ownerId = (await owner.get('/api/app/me')).body.user.id as string;
    const leave = await owner.delete(`/api/app/orgs/${orgId}/members/${ownerId}`);
    expect(leave.status).toBe(409);
    expect(leave.body.error.code).toBe('last_owner');
    expect((await owner.patch(`/api/app/orgs/${orgId}/members/${ownerId}`, { role: 'ADMIN' })).body.error.code).toBe('last_owner');
    const second = await addMember(owner, orgId, 'uma', 'OWNER');
    const secondId = (await second.get('/api/app/me')).body.user.id as string;
    expect((await second.patch(`/api/app/orgs/${orgId}/members/${ownerId}`, { role: 'MEMBER' })).status).toBe(200);
    expect((await second.delete(`/api/app/orgs/${orgId}/members/${secondId}`)).body.error.code).toBe('last_owner');
    expect((await owner.delete(`/api/app/orgs/${orgId}/members/${ownerId}`)).status).toBe(204);
  });

  it('a removed member loses access on their next request', async () => {
    const owner = await gw.login('vic');
    const orgId = await newOrg(owner);
    const member = await addMember(owner, orgId, 'wes', 'MEMBER');
    expect((await member.get(`/api/app/orgs/${orgId}/keys`)).status).toBe(200);
    const id = (await member.get('/api/app/me')).body.user.id as string;
    expect((await owner.delete(`/api/app/orgs/${orgId}/members/${id}`)).status).toBe(204);
    expect((await member.get(`/api/app/orgs/${orgId}/keys`)).status).toBe(404);
  });
});

describe('email verification', () => {
  it('unverified users can sign in and create an org, but not keys, invites or provider keys', async () => {
    const b = await gw.login('xena', { emailVerified: false });
    const orgId = await newOrg(b);
    for (const res of [
      await b.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' }),
      await b.post(`/api/app/orgs/${orgId}/invites`, { email: 'y@example.com' }),
      await b.put(`/api/app/orgs/${orgId}/provider-keys/openai`, { api_key: 'sk-fakefakefake5678' }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('email_not_verified');
    }
    // Verifying in Firebase takes effect without signing in again (checked live).
    const u = gw.identity.users.get('xena');
    if (u) u.emailVerified = true;
    expect((await b.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' })).status).toBe(201);
  });
});

it('GET /me picks up an email verified after sign-in', async () => {
  const b = await gw.login('late', { emailVerified: false });
  expect((await b.get('/api/app/me')).body.user.email_verified).toBe(false);
  const fake = gw.identity.users.get('late');
  if (fake) fake.emailVerified = true;
  expect((await b.get('/api/app/me')).body.user.email_verified).toBe(true);
  expect((await gw.accounts.getUserByUid('late'))?.emailVerified).toBe(true);
});

describe('invites', () => {
  it('single use, hashed token in the link fragment, must match the invited email', async () => {
    const owner = await gw.login('yan');
    const orgId = await newOrg(owner);
    const res = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'Zed@Example.com', role: 'ADMIN' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: 'zed@example.com', role: 'ADMIN', emailed: true });
    // The link goes out by email too (the mailer is the in-memory one in tests).
    expect(gw.mailer.byTag('invite').at(-1)).toMatchObject({ to: 'zed@example.com' });
    expect(gw.mailer.byTag('invite').at(-1)?.text).toContain(res.body.invite_url);
    expect(res.body.invite_url).toMatch(new RegExp(`^${WEB_ORIGIN}/invite#token=[A-Za-z0-9_-]{43}$`));
    const token = new URL(res.body.invite_url).hash.replace('#token=', '');
    // Only the hash is stored.
    expect(JSON.stringify(gw.accounts.invites)).not.toContain(token);
    expect(Date.parse(res.body.expires_at) - Date.now()).toBeGreaterThan(6.9 * DAY);

    const other = await gw.login('mallory');
    const wrong = await other.post('/api/app/invites/accept', { token });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe('invite_email_mismatch');
    const zed = await gw.login('zed');
    const ok = await zed.post('/api/app/invites/accept', { token });
    expect(ok.body).toMatchObject({ id: orgId, role: 'ADMIN' });
    const again = await zed.post('/api/app/invites/accept', { token });
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe('invite_invalid');
  });

  it('expire after 7 days, can be revoked, and re-inviting replaces the old one', async () => {
    const owner = await gw.login('abe');
    const orgId = await newOrg(owner);
    const tokenOf = (r: request.Response) => new URL(r.body.invite_url).hash.replace('#token=', '');
    const first = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'bea@example.com' });
    const second = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'bea@example.com' });
    const pending = (await owner.get(`/api/app/orgs/${orgId}/invites`)).body.data;
    expect(pending.map((i: { id: string }) => i.id)).toEqual([second.body.id]);
    const bea = await gw.login('bea');
    expect((await bea.post('/api/app/invites/accept', { token: tokenOf(first) })).status).toBe(410);

    expect((await owner.delete(`/api/app/orgs/${orgId}/invites/${second.body.id}`)).status).toBe(204);
    expect((await bea.post('/api/app/invites/accept', { token: tokenOf(second) })).status).toBe(410);
    expect((await owner.delete(`/api/app/orgs/${orgId}/invites/${second.body.id}`)).status).toBe(404);

    const third = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'bea@example.com' });
    gw.advance(7 * DAY + 60_000);
    const beaLater = await gw.login('bea');
    expect((await beaLater.post('/api/app/invites/accept', { token: tokenOf(third) })).status).toBe(410);
  });

  it('the invitee must have verified their email; members cannot be invited twice', async () => {
    const owner = await gw.login('cal');
    const orgId = await newOrg(owner);
    const r = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'dee@example.com' });
    const dee = await gw.login('dee', { emailVerified: false });
    expect((await dee.post('/api/app/invites/accept', { token: new URL(r.body.invite_url).hash.slice(7) })).body.error.code).toBe('email_not_verified');
    expect((await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'cal@example.com' })).body.error.code).toBe('already_member');
  });

  it('invite sends are rate limited per user', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { INVITES_PER_HOUR: '2' } });
    const owner = await gw.login('eve');
    const orgId = await newOrg(owner);
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await owner.post(`/api/app/orgs/${orgId}/invites`, { email: `p${i}@example.com` })).status);
    expect(statuses).toEqual([201, 201, 429]);
  });
});

describe('API keys and provider keys', () => {
  it('the key is shown once; list shows prefix only; revoke stops it at once', async () => {
    const owner = await gw.login('fay');
    const orgId = await newOrg(owner);
    const created = await owner.post(`/api/app/orgs/${orgId}/keys`, { name: 'prod', rpm_limit: 100, monthly_budget_usd: 5, allowed_models: ['mock-small'] });
    expect(created.status).toBe(201);
    expect(created.body.key).toMatch(/^tg_live_/);
    expect(created.body.created_by).toBe((await owner.get('/api/app/me')).body.user.id);
    const list = await owner.get(`/api/app/orgs/${orgId}/keys`);
    expect(JSON.stringify(list.body)).not.toContain(created.body.key);
    expect(list.body.data[0]).toMatchObject({ prefix: created.body.prefix, rpm_limit: 100, monthly_budget_usd: 5, spent_usd_this_month: 0 });
    expect((await chat(created.body.key)).status).toBe(200);
    const limits = await owner.patch(`/api/app/orgs/${orgId}/keys/${created.body.id}`, { monthly_budget_usd: 10 });
    expect(limits.body.monthly_budget_usd).toBe(10);
    const revoked = await owner.post(`/api/app/orgs/${orgId}/keys/${created.body.id}/revoke`);
    expect(revoked.body.revoked_at).not.toBeNull();
    expect((await chat(created.body.key)).status).toBe(401);
  });

  it('provider keys are stored encrypted and shown masked; mock and unknown providers are 404', async () => {
    const owner = await gw.login('gil');
    const orgId = await newOrg(owner);
    expect((await owner.put(`/api/app/orgs/${orgId}/provider-keys/openai`, { api_key: 'sk-proj-supersecret-9876' })).status).toBe(204);
    const list = await owner.get(`/api/app/orgs/${orgId}/provider-keys`);
    expect(list.body.data.find((p: { provider: string }) => p.provider === 'openai')).toEqual({ provider: 'openai', configured: true, masked_key: 'sk-…9876' });
    expect(JSON.stringify(list.body)).not.toContain('supersecret');
    expect(list.body.data.some((p: { provider: string }) => p.provider === 'mock')).toBe(false);
    expect((await owner.put(`/api/app/orgs/${orgId}/provider-keys/mock`, { api_key: 'whatever-123' })).status).toBe(404);
    expect((await owner.delete(`/api/app/orgs/${orgId}/provider-keys/openai`)).status).toBe(204);
    expect((await owner.delete(`/api/app/orgs/${orgId}/provider-keys/openai`)).status).toBe(404);
  });
});

describe('account deletion', () => {
  it('blocked while the user is the last owner of an org with other members', async () => {
    const owner = await gw.login('hal');
    const orgId = await newOrg(owner);
    await addMember(owner, orgId, 'ida', 'MEMBER');
    const res = await owner.delete('/api/app/me', { confirm: 'DELETE' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('last_owner');
    expect((await owner.delete('/api/app/me', {})).status).toBe(400);
  });

  it('deletes sole-member orgs (keys revoked), leaves the others, deletes the Firebase user', async () => {
    const owner = await gw.login('jan');
    const solo = await newOrg(owner, 'Solo');
    const key = (await owner.post(`/api/app/orgs/${solo}/keys`, { name: 'k' })).body.key as string;
    const boss = await gw.login('kai');
    const shared = await newOrg(boss, 'Shared');
    const invite = await boss.post(`/api/app/orgs/${shared}/invites`, { email: 'jan@example.com' });
    await owner.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });

    const res = await owner.delete('/api/app/me', { confirm: 'DELETE' });
    expect(res.status).toBe(204);
    expect(owner.cookies.size).toBe(0);
    expect((await chat(key)).status).toBe(401);
    expect(gw.identity.users.has('jan')).toBe(false);
    const members = (await boss.get(`/api/app/orgs/${shared}/members`)).body.data;
    expect(members.map((m: { email: string }) => m.email)).toEqual(['kai@example.com']);
    const row = [...gw.accounts.users.values()].find((u) => u.firebaseUid === 'jan');
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.email).toMatch(/@deleted\.invalid$/);
    // The same email can sign up again as a new user.
    const again = await gw.login('jan-2', { email: 'jan@example.com' });
    expect((await again.get('/api/app/me')).body.orgs).toEqual([]);
  });
});

describe('super admin', () => {
  it('normal users get 404; the claim grants access; removing it takes effect immediately', async () => {
    const normal = await gw.login('lou');
    const orgId = await newOrg(normal);
    expect((await normal.get('/api/super/orgs')).status).toBe(404);
    const sup = await gw.login('root', { superAdmin: true });
    expect((await sup.get('/api/app/me')).body.super_admin).toBe(true);
    const orgs = await sup.get('/api/super/orgs');
    expect(orgs.status).toBe(200);
    expect(orgs.body.data.some((o: { id: string }) => o.id === orgId)).toBe(true);
    const key = (await normal.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' })).body.key as string;
    expect((await sup.patch(`/api/super/orgs/${orgId}`, { status: 'disabled' })).body.status).toBe('disabled');
    const blocked = await chat(key);
    expect(blocked.status).toBe(401);
    expect(blocked.body.error.code).toBe('account_disabled');
    const u = gw.identity.users.get('root');
    if (u) u.superAdmin = false;
    expect((await sup.get('/api/super/orgs')).status).toBe(404);
  });
});

describe('audit log', () => {
  it('records sensitive actions with ids only, never secrets', async () => {
    const owner = await gw.login('max');
    const orgId = await newOrg(owner);
    const member = await addMember(owner, orgId, 'ned', 'MEMBER');
    const memberId = (await member.get('/api/app/me')).body.user.id as string;
    const key = await owner.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' });
    await owner.patch(`/api/app/orgs/${orgId}/keys/${key.body.id}`, { monthly_budget_usd: 3 });
    await owner.post(`/api/app/orgs/${orgId}/keys/${key.body.id}/revoke`);
    await owner.patch(`/api/app/orgs/${orgId}`, { monthly_budget_usd: 20 });
    await owner.put(`/api/app/orgs/${orgId}/provider-keys/groq`, { api_key: 'gsk_secret_value_1234' });
    await owner.patch(`/api/app/orgs/${orgId}/members/${memberId}`, { role: 'ADMIN' });
    await owner.delete(`/api/app/orgs/${orgId}/members/${memberId}`);
    const log = await owner.get(`/api/app/orgs/${orgId}/audit`);
    const actions = log.body.data.map((e: { action: string }) => e.action).reverse();
    expect(actions).toEqual([
      'org.create',
      'invite.create',
      'invite.accept',
      'key.create',
      'key.budget_change',
      'key.revoke',
      'org.budget_change',
      'provider_key.set',
      'member.role_change',
      'member.remove',
    ]);
    const text = JSON.stringify(gw.accounts.auditLog);
    expect(text).not.toContain(key.body.key);
    expect(text).not.toContain('gsk_secret');
    expect(gw.accounts.auditLog.every((e) => e.ip !== undefined)).toBe(true);
    expect((await member.get(`/api/app/orgs/${orgId}/audit`)).status).toBe(404);
  });

  it('changes made with the admin token are audited with actor admin_token', async () => {
    const owner = await gw.login('olga');
    const orgId = await newOrg(owner);
    const admin = (r: request.Test) => r.set('authorization', `Bearer ${ADMIN_TOKEN}`);
    const key = await admin(request(gw.app).post(`/admin/tenants/${orgId}/keys`)).send({ name: 'ops' });
    expect(key.status).toBe(201);
    await admin(request(gw.app).patch(`/admin/keys/${key.body.id}`)).send({ rpm_limit: 10, monthly_budget_usd: 2 });
    await admin(request(gw.app).post(`/admin/keys/${key.body.id}/revoke`));
    await admin(request(gw.app).patch(`/admin/tenants/${orgId}`)).send({ monthly_budget_usd: 50, pii_enabled: true, status: 'disabled' });
    await admin(request(gw.app).put('/admin/provider-credentials/groq')).send({ api_key: 'gsk_admin_secret_999', tenant_id: orgId });
    const entries = gw.accounts.auditLog.filter((e) => e.tenantId === orgId && e.actorType === 'admin_token');
    expect(entries.map((e) => e.action)).toEqual([
      'key.create',
      'key.budget_change',
      'key.limits_change',
      'key.revoke',
      'org.disable',
      'org.budget_change',
      'org.settings_change',
      'provider_key.set',
    ]);
    expect(entries.every((e) => e.actorUserId === null)).toBe(true);
    expect(entries.find((e) => e.action === 'org.settings_change')?.metadata).toEqual({ fields: 'piiEnabled' });
    const text = JSON.stringify(gw.accounts.auditLog);
    expect(text).not.toContain(key.body.key);
    expect(text).not.toContain('gsk_admin_secret');
    // Global changes have no org.
    await admin(request(gw.app).put('/admin/models/audited-model')).send({ enabled: true, routes: [{ provider: 'mock', upstream_model: 'x', context_window: 1000 }] });
    expect(gw.accounts.auditLog.at(-1)).toMatchObject({ action: 'model.upsert', tenantId: null, targetId: 'audited-model', actorType: 'admin_token' });
  });

  it('a failed audit write is logged but does not fail a change that was already saved', async () => {
    const owner = await gw.login('pia');
    const orgId = await newOrg(owner);
    const original = gw.accounts.audit.bind(gw.accounts);
    gw.accounts.audit = () => Promise.reject(new Error('audit table unavailable'));
    try {
      const key = await owner.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' });
      expect(key.status).toBe(201);
      expect((await owner.get(`/api/app/orgs/${orgId}/keys`)).body.data).toHaveLength(1);
      const logged = gw.lines().map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.msg === 'audit log write failed');
      expect(logged).toMatchObject({ action: 'key.create', actor_type: 'user', tenant_id: orgId, level: 50 });
      expect(JSON.stringify(logged)).not.toContain(key.body.key);
    } finally {
      gw.accounts.audit = original;
    }
  });
});

it('without FIREBASE_PROJECT_ID the web-app API does not exist', async () => {
  const plain = await buildGateway({ mockUrl: mock.url });
  expect((await request(plain.app).get('/api/app/me')).status).toBe(404);
  expect((await request(plain.app).post('/api/auth/session').set('Origin', WEB_ORIGIN).send({})).status).toBe(404);
});

it('the cookie jar helper drops cleared cookies', () => {
  const jar = new Map<string, string>();
  absorbCookies(jar, ['a=1; Path=/', 'b=; Max-Age=0']);
  expect([...jar.keys()]).toEqual(['a']);
});
