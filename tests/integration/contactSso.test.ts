/**
 * Phase 11: the Enterprise contact form (validation, honeypot, per-IP limits, email, super
 * admin) and SSO (DNS TXT domain verification, Identity Platform providers, sign-in rules).
 */
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildAccountsGateway, WEB_ORIGIN, type AccountsGateway, type Browser } from '../helpers/accounts.js';

let mock: RunningMock;
let gw: AccountsGateway;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
afterEach(async () => {
  await gw.close();
});

const FORM = { name: 'Asha Rao', email: 'Asha@BigCorp.example', company: 'BigCorp', team_size: '201-1000', monthly_requests: '10M-100M', message: 'We need on-prem and SSO.' };
const contact = (body: object, ip = '203.0.113.7') => request(gw.app).post('/api/contact').set('Origin', WEB_ORIGIN).set('X-Forwarded-For', ip).send(body);

describe('contact sales', () => {
  it('stores the request, emails sales, and shows it to super admins', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url });
    const res = await contact(FORM);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ status: 'received' });
    expect(gw.accounts.contactRequests).toEqual([expect.objectContaining({ email: 'asha@bigcorp.example', company: 'BigCorp', teamSize: '201-1000', status: 'new', ipHash: expect.stringMatching(/^[0-9a-f]{32}$/) })]);
    expect(JSON.stringify(gw.accounts.contactRequests)).not.toContain('203.0.113.7');
    const [mail] = gw.mailer.byTag('contact_request');
    expect(mail).toMatchObject({ to: 'sales@tokenguard.test', replyTo: 'asha@bigcorp.example' });
    expect(mail?.subject).toContain('BigCorp');
    expect(mail?.text).toContain('We need on-prem and SSO.');

    const root = await gw.login('root', { superAdmin: true });
    const list = await root.get('/api/super/contact-requests');
    expect(list.body.data).toEqual([expect.objectContaining({ name: 'Asha Rao', team_size: '201-1000', monthly_requests: '10M-100M', status: 'new' })]);
    const id = list.body.data[0].id as string;
    expect((await root.patch(`/api/super/contact-requests/${id}`, { status: 'handled' })).body.status).toBe('handled');
    expect((await root.patch('/api/super/contact-requests/00000000-0000-4000-8000-000000000000', { status: 'handled' })).status).toBe(404);
    expect(gw.accounts.auditLog.find((e) => e.action === 'contact_request.status')).toMatchObject({ targetId: id });
    const user = await gw.login('plain');
    expect((await user.get('/api/super/contact-requests')).status).toBe(404);
  });

  it('a filled honeypot gets the normal answer, and nothing is stored or sent', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url });
    const res = await contact({ ...FORM, website: 'http://spam.example' });
    expect(res.status).toBe(201);
    expect(gw.accounts.contactRequests).toEqual([]);
    expect(gw.mailer.sent).toEqual([]);
  });

  it.each([
    ['missing company', { company: undefined }],
    ['bad email', { email: 'not-an-email' }],
    ['unknown team size', { team_size: '7' }],
    ['unknown volume', { monthly_requests: 'lots' }],
    ['empty message', { message: '   ' }],
    ['message too long', { message: 'x'.repeat(5001) }],
    ['newline in the name (email header injection)', { name: 'Asha\r\nBcc: x@evil.example' }],
  ])('rejects %s', async (_label, patch) => {
    gw = await buildAccountsGateway({ mockUrl: mock.url });
    const res = await contact({ ...FORM, ...patch });
    expect(res.status).toBe(400);
    expect(gw.accounts.contactRequests).toEqual([]);
  });

  it('is only accepted from the web app origin', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url });
    const res = await request(gw.app).post('/api/contact').set('Origin', 'https://evil.example').send(FORM);
    expect(res.status).toBe(403);
    expect((await request(gw.app).post('/api/contact').send(FORM)).status).toBe(403);
  });

  it('limits each IP per hour and per day, separately from other IPs', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { CONTACT_PER_HOUR: '2', CONTACT_PER_DAY: '3', TRUST_PROXY: '1' } });
    expect((await contact(FORM, '198.51.100.1')).status).toBe(201);
    expect((await contact(FORM, '198.51.100.1')).status).toBe(201);
    const third = await contact(FORM, '198.51.100.1');
    expect(third.status).toBe(429);
    expect(third.headers['retry-after']).toBeDefined();
    expect((await contact(FORM, '198.51.100.2')).status).toBe(201);
    gw.advance(3600_000 + 1000);
    expect((await contact(FORM, '198.51.100.1')).status).toBe(201);
    expect((await contact(FORM, '198.51.100.1')).status).toBe(429); // the day's 3 are used
  });

  it('a mail failure still stores the request', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url });
    gw.mailer.failing = true;
    expect((await contact(FORM)).status).toBe(201);
    expect(gw.accounts.contactRequests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------- SSO

const OIDC = { type: 'oidc', display_name: 'BigCorp Okta', issuer: 'https://bigcorp.okta.example', client_id: 'client-1', client_secret: 'very-secret-value' };

async function teamOrg(): Promise<{ owner: Browser; orgId: string; root: Browser }> {
  const owner = await gw.login('owner', { email: 'owner@bigcorp.example' });
  const root = await gw.login('root', { superAdmin: true });
  const orgId = (await owner.post('/api/app/orgs', { name: 'BigCorp' })).body.id as string;
  await root.patch(`/api/super/orgs/${orgId}/plan`, { plan: 'team' });
  return { owner, orgId, root };
}

async function verifiedDomain(owner: Browser, orgId: string, domain = 'bigcorp.example'): Promise<string> {
  const d = (await owner.post(`/api/app/orgs/${orgId}/sso/domains`, { domain })).body;
  gw.txt.set(d.txt_name, [[d.txt_value]]);
  const v = await owner.post(`/api/app/orgs/${orgId}/sso/domains/${d.id}/verify`);
  if (v.status !== 200) throw new Error(`verify failed ${v.status} ${JSON.stringify(v.body)}`);
  return d.id as string;
}

const session = (uid: string) => gw.browser(uid).post('/api/auth/session', { id_token: gw.identity.signIn(uid) });

describe('SSO', () => {
  it('is off by default: no routes, and SSO sign-ins are refused', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url });
    const { owner, orgId } = await teamOrg();
    expect((await owner.get(`/api/app/orgs/${orgId}/sso`)).status).toBe(404);
    gw.identity.addUser('sso-user', { email: 'x@bigcorp.example', provider: 'oidc.tg-anything' });
    const res = await session('sso-user');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('sso_not_enabled');
  });

  it('domain verification needs the exact TXT record, and the Team plan', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
    const owner = await gw.login('owner', { email: 'owner@bigcorp.example' });
    const root = await gw.login('root', { superAdmin: true });
    const orgId = (await owner.post('/api/app/orgs', { name: 'BigCorp' })).body.id as string;
    const free = await owner.post(`/api/app/orgs/${orgId}/sso/domains`, { domain: 'bigcorp.example' });
    expect(free.status).toBe(403);
    expect(free.body.error.code).toBe('plan_required');
    await root.patch(`/api/super/orgs/${orgId}/plan`, { plan: 'team' });

    const d = (await owner.post(`/api/app/orgs/${orgId}/sso/domains`, { domain: 'BigCorp.Example' })).body;
    expect(d).toMatchObject({ domain: 'bigcorp.example', verified: false, txt_name: '_tokenguard-verification.bigcorp.example', txt_value: expect.stringMatching(/^tokenguard-verification=[A-Za-z0-9_-]{32}$/) });
    const verify = () => owner.post(`/api/app/orgs/${orgId}/sso/domains/${d.id}/verify`);
    // No record, a wrong one, then the right one split into two strings (as DNS allows).
    expect((await verify()).body.error.code).toBe('dns_record_not_found');
    gw.txt.set(d.txt_name, [['tokenguard-verification=wrong'], ['v=spf1 -all']]);
    expect((await verify()).status).toBe(400);
    gw.txt.set(d.txt_name, [['v=spf1 -all'], [d.txt_value.slice(0, 20), d.txt_value.slice(20)]]);
    const ok = await verify();
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ verified: true, verified_at: expect.any(String) });
    expect(gw.accounts.auditLog.map((e) => e.action)).toEqual(expect.arrayContaining(['sso.domain_add', 'sso.domain_verify']));

    for (const domain of ['localhost', 'not a domain', '-bad.example', 'x'.repeat(250) + '.com']) {
      expect((await owner.post(`/api/app/orgs/${orgId}/sso/domains`, { domain })).status).toBe(400);
    }
  });

  it('only one org can verify a domain; an admin can read SSO settings but not change them', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
    const { owner, orgId, root } = await teamOrg();
    await verifiedDomain(owner, orgId);
    const other = await gw.login('other');
    const otherOrg = (await other.post('/api/app/orgs', { name: 'Squatter' })).body.id as string;
    await root.patch(`/api/super/orgs/${otherOrg}/plan`, { plan: 'team' });
    const d = (await other.post(`/api/app/orgs/${otherOrg}/sso/domains`, { domain: 'bigcorp.example' })).body;
    gw.txt.set(d.txt_name, [[d.txt_value]]);
    const res = await other.post(`/api/app/orgs/${otherOrg}/sso/domains/${d.id}/verify`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('domain_taken');

    const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'adm@example.com', role: 'ADMIN' });
    const admin = await gw.login('adm');
    await admin.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });
    expect((await admin.get(`/api/app/orgs/${orgId}/sso`)).status).toBe(200);
    expect((await admin.post(`/api/app/orgs/${orgId}/sso/domains`, { domain: 'x.example' })).status).toBe(403);
    expect((await admin.put(`/api/app/orgs/${orgId}/sso/connection`, OIDC)).status).toBe(403);
  });

  it('a connection needs a verified domain; the secret goes to Identity Platform only', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
    const { owner, orgId } = await teamOrg();
    const early = await owner.put(`/api/app/orgs/${orgId}/sso/connection`, OIDC);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('domain_not_verified');
    await verifiedDomain(owner, orgId);
    const res = await owner.put(`/api/app/orgs/${orgId}/sso/connection`, OIDC);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ provider_id: `oidc.tg-${orgId}`, type: 'oidc', display_name: 'BigCorp Okta', enabled: true });
    expect(gw.identity.ssoProviders.get(`oidc.tg-${orgId}`)).toMatchObject({ type: 'oidc', issuer: OIDC.issuer, clientSecret: OIDC.client_secret });
    expect(JSON.stringify(gw.accounts.auditLog)).not.toContain(OIDC.client_secret);
    expect(gw.lines().join('\n')).not.toContain(OIDC.client_secret);
    expect(JSON.stringify((await owner.get(`/api/app/orgs/${orgId}/sso`)).body)).not.toContain(OIDC.client_secret);
    // SAML: needs a PEM certificate and an https SSO URL.
    expect((await owner.put(`/api/app/orgs/${orgId}/sso/connection`, { type: 'saml', display_name: 'x', idp_entity_id: 'e', sso_url: 'http://idp.example', x509_certificates: ['nope'] })).status).toBe(400);
    // Identity Platform refusing → 502, nothing stored.
    vi.spyOn(gw.identity, 'upsertSsoProvider').mockRejectedValueOnce(new Error('CONFIGURATION_NOT_FOUND'));
    expect((await owner.put(`/api/app/orgs/${orgId}/sso/connection`, { ...OIDC, display_name: 'Changed' })).status).toBe(502);
    expect((await owner.get(`/api/app/orgs/${orgId}/sso`)).body.connection.display_name).toBe('BigCorp Okta');
    // Removing it removes the provider too.
    expect((await owner.delete(`/api/app/orgs/${orgId}/sso/connection`)).status).toBe(204);
    expect(gw.identity.ssoProviders.size).toBe(0);
  });

  it('sign-in: the org provider for its domain joins the user; any other provider or domain is refused', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
    const { owner, orgId } = await teamOrg();
    await verifiedDomain(owner, orgId);
    await owner.put(`/api/app/orgs/${orgId}/sso/connection`, OIDC);
    const provider = `oidc.tg-${orgId}`;

    // The login page looks up SSO by email.
    const lookup = await gw.browser('anon').get('/api/auth/sso?email=new.hire@BigCorp.example');
    expect(lookup.body).toEqual({ provider_id: provider, type: 'oidc', display_name: 'BigCorp Okta' });
    expect((await gw.browser('anon').get('/api/auth/sso?email=someone@gmail.example')).status).toBe(404);

    gw.identity.addUser('hire', { email: 'new.hire@bigcorp.example', provider, emailVerified: false });
    const ok = await session('hire');
    expect(ok.status).toBe(200);
    const hire = gw.browser('hire', new Map());
    await hire.post('/api/auth/session', { id_token: gw.identity.signIn('hire') });
    const me = (await hire.get('/api/app/me')).body;
    expect(me.user.email_verified).toBe(true);
    expect(me.orgs).toEqual([expect.objectContaining({ id: orgId, role: 'MEMBER' })]);
    expect(gw.accounts.auditLog.filter((e) => e.action === 'member.join_sso')).toHaveLength(1);

    // An IdP of another org asserting a bigcorp address is refused.
    gw.identity.addUser('spoof', { email: 'ceo@bigcorp.example', provider: 'oidc.tg-someone-else' });
    expect((await session('spoof')).body.error.code).toBe('sso_not_allowed');
    // BigCorp's IdP asserting an address outside its verified domains is refused too.
    gw.identity.addUser('outsider', { email: 'x@gmail.example', provider });
    expect((await session('outsider')).status).toBe(403);
    // Password sign-in is unaffected.
    expect((await session('owner')).status).toBe(200);
  });

  it('SSO stops when the org leaves Team or disables the connection', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
    const { owner, orgId, root } = await teamOrg();
    await verifiedDomain(owner, orgId);
    await owner.put(`/api/app/orgs/${orgId}/sso/connection`, { ...OIDC, enabled: false });
    gw.identity.addUser('emp', { email: 'emp@bigcorp.example', provider: `oidc.tg-${orgId}` });
    expect((await session('emp')).status).toBe(403);
    await owner.put(`/api/app/orgs/${orgId}/sso/connection`, OIDC);
    expect((await session('emp')).status).toBe(200);
    await root.patch(`/api/super/orgs/${orgId}/plan`, { plan: null });
    expect((await session('emp')).status).toBe(403);
    expect((await gw.browser('anon').get('/api/auth/sso?email=emp@bigcorp.example')).status).toBe(404);
  });

  it('SSO joins on Team are not capped at five members', async () => {
    gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
    const { owner, orgId } = await teamOrg();
    await verifiedDomain(owner, orgId);
    await owner.put(`/api/app/orgs/${orgId}/sso/connection`, OIDC);
    for (let i = 0; i < 6; i++) {
      gw.identity.addUser(`e${i}`, { email: `e${i}@bigcorp.example`, provider: `oidc.tg-${orgId}` });
      expect((await session(`e${i}`)).status).toBe(200);
    }
    expect((await owner.get(`/api/app/orgs/${orgId}/members`)).body.data).toHaveLength(7);
  });
});
