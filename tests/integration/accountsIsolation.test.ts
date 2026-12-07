/**
 * Tenant isolation, generated from the router: every /api route with a path parameter is called
 * by an owner of org A with org B's ids, and must answer 404 (never 403 or 2xx), with B's data
 * unchanged afterwards. A new route with a parameter this test does not know fails the test, so
 * nobody can add an endpoint without it being covered here.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildAccountsGateway, type AccountsGateway, type Browser } from '../helpers/accounts.js';

interface Layer {
  route?: { path: string | RegExp; methods: Record<string, boolean> };
}

/** Every (method, path) registered on the web-app routers. */
function apiRoutes(gw: AccountsGateway): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  for (const router of gw.gateway.routes) {
    for (const layer of (router as unknown as { stack: Layer[] }).stack) {
      const route = layer.route;
      if (!route || typeof route.path !== 'string' || !route.path.startsWith('/api/')) continue;
      for (const [method, on] of Object.entries(route.methods)) if (on && method !== '_all') out.push({ method, path: route.path });
    }
  }
  return out;
}

/** Valid bodies, so a 404 cannot hide behind a 400 for a malformed request. */
const BODY: Record<string, object> = {
  'patch /api/app/orgs/:orgId': { name: 'Hacked' },
  'delete /api/app/orgs/:orgId': { confirm_name: 'Org B' },
  'patch /api/app/orgs/:orgId/members/:userId': { role: 'MEMBER' },
  'post /api/app/orgs/:orgId/transfer-ownership': { user_id: '' },
  'post /api/app/orgs/:orgId/invites': { email: 'new@example.com', role: 'MEMBER' },
  'post /api/app/orgs/:orgId/keys': { name: 'k' },
  'patch /api/app/orgs/:orgId/keys/:keyId': { rpm_limit: 1 },
  'put /api/app/orgs/:orgId/provider-keys/:provider': { api_key: 'sk-fakefakeatk5678' },
  'patch /api/super/orgs/:orgId': { status: 'disabled' },
  'patch /api/super/orgs/:orgId/plan': { plan: 'enterprise' },
  'patch /api/super/contact-requests/:requestId': { status: 'handled' },
  'post /api/app/orgs/:orgId/billing/subscribe': { interval: 'yearly' },
  'post /api/app/orgs/:orgId/billing/interval': { interval: 'yearly' },
  'post /api/app/orgs/:orgId/pii-detectors': { name: 'ATTACK', pattern: 'x\\d', should_match: ['x1'] },
  'post /api/app/orgs/:orgId/pii-detectors/test': { pattern: 'x', should_match: ['x'] },
  'patch /api/app/orgs/:orgId/pii-detectors/:detectorId': { enabled: false },
  'post /api/app/orgs/:orgId/sso/domains': { domain: 'attacker.example' },
  'put /api/app/orgs/:orgId/sso/connection': { type: 'oidc', display_name: 'Evil', issuer: 'https://idp.attacker.example', client_id: 'c', client_secret: 's' },
};

/** Parameters that name another org's resource, and parameters that are global enums. */
const ID_PARAMS = ['orgId', 'keyId', 'userId', 'inviteId', 'detectorId', 'domainId', 'paymentId', 'requestId'] as const;
const ENUM_PARAMS = ['provider'] as const;

let mock: RunningMock;
let gw: AccountsGateway;
let attacker: Browser;
let victim: Browser;
const a: Record<string, string> = {};
const b: Record<string, string> = {};

beforeAll(async () => {
  mock = await startMockProvider();
  gw = await buildAccountsGateway({ mockUrl: mock.url, env: { SSO_ENABLED: 'true' } });
  attacker = await gw.login('attacker');
  a.orgId = (await attacker.post('/api/app/orgs', { name: 'Org A' })).body.id;
  a.keyId = (await attacker.post(`/api/app/orgs/${a.orgId}/keys`, { name: 'a' })).body.id;

  victim = await gw.login('victim');
  b.orgId = (await victim.post('/api/app/orgs', { name: 'Org B' })).body.id;
  b.keyId = (await victim.post(`/api/app/orgs/${b.orgId}/keys`, { name: 'b' })).body.id;
  await victim.put(`/api/app/orgs/${b.orgId}/provider-keys/openai`, { api_key: 'sk-fakefakevic5678' });
  b.inviteId = (await victim.post(`/api/app/orgs/${b.orgId}/invites`, { email: 'pending@example.com' })).body.id;
  const invite = await victim.post(`/api/app/orgs/${b.orgId}/invites`, { email: 'colleague@example.com', role: 'ADMIN' });
  const colleague = await gw.login('colleague');
  await colleague.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });
  b.userId = (await colleague.get('/api/app/me')).body.user.id;
  b.provider = 'openai';
  a.provider = 'openai';
  // Org B on a paid Team plan, with a detector, a claimed SSO domain and an invoice.
  const checkout = await victim.post(`/api/app/orgs/${b.orgId}/billing/subscribe`, { interval: 'monthly' });
  await gw.razorpay.pay(checkout.body.checkout.subscription_id);
  b.paymentId = (await victim.get(`/api/app/orgs/${b.orgId}/billing`)).body.payments[0].id;
  b.detectorId = (await victim.post(`/api/app/orgs/${b.orgId}/pii-detectors`, { name: 'EMPLOYEE_ID', pattern: 'EMP-\\d{5}', should_match: ['EMP-12345'] })).body.id;
  b.domainId = (await victim.post(`/api/app/orgs/${b.orgId}/sso/domains`, { domain: 'victim.example' })).body.id;
  await victim.post('/api/contact', { name: 'V', email: 'v@victim.example', company: 'Victim', team_size: '1-10', monthly_requests: '<100k', message: 'hi' });
  b.requestId = gw.accounts.contactRequests[0]?.id ?? '';
  for (const [k, v] of Object.entries(b)) if (!v) throw new Error(`setup did not produce ${k}`);
});

const fill = (path: string, ids: Record<string, string>) => path.replace(/:(\w+)/g, (_, p: string) => ids[p] ?? `missing-${p}`);

describe('tenant isolation (generated from the routes)', () => {
  it('every route parameter is known to this test', () => {
    const params = new Set(apiRoutes(gw).flatMap((r) => [...r.path.matchAll(/:(\w+)/g)].map((m) => m[1] ?? '')));
    expect(params.size).toBeGreaterThan(0);
    for (const p of params) expect([...ID_PARAMS, ...ENUM_PARAMS], `route parameter :${p} is not covered`).toContain(p);
  });

  it("an owner of org A gets 404 for org B's resources on every route", async () => {
    const routes = apiRoutes(gw).filter((r) => r.path.includes(':'));
    expect(routes.length).toBeGreaterThanOrEqual(15);
    const failures: string[] = [];
    const call = async (method: string, path: string, body: object | undefined) => {
      const send = attacker[method as 'get' | 'post' | 'patch' | 'put' | 'delete'];
      return send(path, body);
    };
    for (const r of routes) {
      const body = BODY[`${r.method} ${r.path}`] ?? (r.method === 'get' ? undefined : {});
      const withUser = r.path.endsWith('transfer-ownership') ? { ...body, user_id: b.userId } : body;
      // 1. Everything from org B.
      const all = await call(r.method, fill(r.path, b), withUser);
      if (all.status !== 404) failures.push(`${r.method.toUpperCase()} ${r.path} with B's ids → ${all.status}`);
      // 2. Attacker's own org, B's nested ids (keys, members, invites of B looked up inside A).
      const nested = ID_PARAMS.filter((p) => p !== 'orgId' && r.path.includes(`:${p}`));
      if (r.path.includes(':orgId') && nested.length > 0) {
        const mixed = fill(r.path, { ...a, ...Object.fromEntries(nested.map((p) => [p, b[p] ?? ''])) });
        const res = await call(r.method, mixed, withUser);
        if (res.status !== 404) failures.push(`${r.method.toUpperCase()} ${r.path} with A's org and B's ${nested.join(', ')} → ${res.status}`);
      }
    }
    // transfer-ownership names the target in the body: B's member inside A must also be a 404.
    const transfer = await attacker.post(`/api/app/orgs/${a.orgId}/transfer-ownership`, { user_id: b.userId });
    if (transfer.status !== 404) failures.push(`transfer-ownership to B's member → ${transfer.status}`);
    expect(failures).toEqual([]);
  });

  it("org B is untouched afterwards", async () => {
    const org = await victim.get(`/api/app/orgs/${b.orgId}`);
    expect(org.body).toMatchObject({ name: 'Org B', status: 'active', role: 'OWNER' });
    const keys = (await victim.get(`/api/app/orgs/${b.orgId}/keys`)).body.data;
    expect(keys).toEqual([expect.objectContaining({ id: b.keyId, revoked_at: null, rpm_limit: null })]);
    const members = (await victim.get(`/api/app/orgs/${b.orgId}/members`)).body.data;
    expect(members.map((m: { role: string }) => m.role)).toEqual(['OWNER', 'ADMIN']);
    const invites = (await victim.get(`/api/app/orgs/${b.orgId}/invites`)).body.data;
    expect(invites.map((i: { id: string }) => i.id)).toEqual([b.inviteId]);
    const providers = (await victim.get(`/api/app/orgs/${b.orgId}/provider-keys`)).body.data;
    expect(providers.find((p: { provider: string }) => p.provider === 'openai').masked_key).toBe('sk-…5678');
    expect(gw.accounts.auditLog.filter((e) => e.tenantId === b.orgId && e.actorUserId !== null && e.action.startsWith('super'))).toEqual([]);
    const plan = (await victim.get(`/api/app/orgs/${b.orgId}/plan`)).body;
    expect(plan).toMatchObject({ plan: 'team', plan_override: null, cancel_at_period_end: false });
    const billing = (await victim.get(`/api/app/orgs/${b.orgId}/billing`)).body;
    expect(billing.subscription).toMatchObject({ status: 'active', interval: 'monthly', pending_interval: null });
    const detectors = (await victim.get(`/api/app/orgs/${b.orgId}/pii-detectors`)).body.data;
    expect(detectors).toEqual([expect.objectContaining({ id: b.detectorId, enabled: true, name: 'EMPLOYEE_ID' })]);
    const sso = (await victim.get(`/api/app/orgs/${b.orgId}/sso`)).body;
    expect(sso.domains).toEqual([expect.objectContaining({ id: b.domainId, domain: 'victim.example' })]);
    expect(sso.connection).toBeNull();
    expect(gw.accounts.contactRequests[0]?.status).toBe('new');
    expect(gw.billing.subscriptions.filter((x) => x.tenantId === a.orgId)).toEqual([]);
    await gw.close();
    await mock.close();
  });
});
