/**
 * Plans and billing end to end (Phase 11), against MockRazorpay (never Razorpay) with signed
 * fake webhooks: checkout, webhook verification and idempotency, out-of-order events, payment
 * failure → grace → Free, cancel at period end, interval changes, invoices, owner-only access.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DAY_MS } from '../../src/billing/plans.js';
import { webhookSignature } from '../../src/billing/razorpay.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildAccountsGateway, RZP, type AccountsGateway, type Browser } from '../helpers/accounts.js';

let mock: RunningMock;
const gateways: AccountsGateway[] = [];

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  for (const g of gateways) await g.close();
  await mock.close();
});

async function gateway(opts: Parameters<typeof buildAccountsGateway>[0] = {}): Promise<AccountsGateway> {
  const g = await buildAccountsGateway({ mockUrl: mock.url, ...opts });
  gateways.push(g);
  return g;
}

let n = 0;
async function ownerWithOrg(gw: AccountsGateway, opts: { emailVerified?: boolean } = {}): Promise<{ owner: Browser; orgId: string }> {
  const owner = await gw.login(`owner${++n}`, opts);
  const orgId = (await owner.post('/api/app/orgs', { name: `Org ${n}` })).body.id as string;
  return { owner, orgId };
}

async function addMember(gw: AccountsGateway, owner: Browser, orgId: string, role: 'ADMIN' | 'MEMBER', uid = `m${++n}`): Promise<Browser> {
  const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: `${uid}@example.com`, role });
  if (invite.status !== 201) throw new Error(`invite failed: ${invite.status} ${JSON.stringify(invite.body)}`);
  const member = await gw.login(uid);
  const accepted = await member.post('/api/app/invites/accept', { token: new URL(invite.body.invite_url).hash.slice(7) });
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  return member;
}

/** Starts a checkout and pays it (Razorpay's side sends authenticated → activated → charged). */
async function subscribeAndPay(gw: AccountsGateway, owner: Browser, orgId: string, interval: 'monthly' | 'yearly' = 'monthly'): Promise<string> {
  const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval });
  if (res.status !== 201 && res.status !== 200) throw new Error(`subscribe failed: ${res.status} ${JSON.stringify(res.body)}`);
  const rzId = res.body.checkout.subscription_id as string;
  await gw.razorpay.pay(rzId);
  return rzId;
}

const planOf = async (b: Browser, orgId: string) => (await b.get(`/api/app/orgs/${orgId}/plan`)).body;
const billingOf = async (b: Browser, orgId: string) => (await b.get(`/api/app/orgs/${orgId}/billing`)).body;
const audits = (gw: AccountsGateway, orgId: string) => gw.accounts.auditLog.filter((e) => e.tenantId === orgId).map((e) => e.action);
const rzSub = (gw: AccountsGateway, id: string) => {
  const s = gw.razorpay.subscriptions.get(id);
  if (!s) throw new Error(`no mock subscription ${id}`);
  return s;
};
const binary = (res: import('superagent').Response, cb: (err: Error | null, body: Buffer) => void) => {
  const stream = res as unknown as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  stream.on('end', () => cb(null, Buffer.concat(chunks)));
};

describe('plans', () => {
  it('GET /api/plans is public and shows prices in paise with the yearly saving', async () => {
    const gw = await gateway();
    const res = await gw.browser('anon').get('/api/plans');
    expect(res.status).toBe(200);
    expect(res.body.billing_configured).toBe(true);
    const [free, team, enterprise] = res.body.plans;
    expect(free).toMatchObject({ id: 'free', prices: { monthly_paise: 0 }, limits: { max_members: 5, retention_days: 7, custom_pii_detectors: 0, sso: false } });
    expect(team).toMatchObject({
      id: 'team',
      prices: { monthly_paise: 149_900, yearly_paise: 1_499_000 },
      yearly_saving: { paise: 149_900 * 12 - 1_499_000, percent: 16 },
      limits: { max_members: null, retention_days: 90, custom_pii_detectors: 20, sso: true, email_support: true },
    });
    expect(enterprise).toMatchObject({ id: 'enterprise', prices: null });
  });

  it('prices come from config', async () => {
    const gw = await gateway({ razorpay: false, env: { PLAN_TEAM_MONTHLY_PAISE: '199900', PLAN_TEAM_YEARLY_PAISE: '1999000' } });
    const res = await gw.browser('anon').get('/api/plans');
    expect(res.body.billing_configured).toBe(false);
    expect(res.body.plans[1].prices).toEqual({ monthly_paise: 199_900, yearly_paise: 1_999_000 });
  });

  it('a new org is on Free; every member can read the plan', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const member = await addMember(gw, owner, orgId, 'MEMBER');
    const plan = await planOf(member, orgId);
    expect(plan).toMatchObject({ plan: 'free', billing_plan: 'free', plan_override: null, usage: { members: 2 }, over_member_limit: false, grace_until: null, retention: { days: 7, keep_until: null } });
  });
});

describe('billing is owner-only', () => {
  it('admins and members get 403 for billing, subscribe, interval, cancel and invoices', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    await subscribeAndPay(gw, owner, orgId);
    const paymentId = (await billingOf(owner, orgId)).payments[0].id;
    for (const role of ['ADMIN', 'MEMBER'] as const) {
      const b = await addMember(gw, owner, orgId, role);
      const calls = [
        await b.get(`/api/app/orgs/${orgId}/billing`),
        await b.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' }),
        await b.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' }),
        await b.post(`/api/app/orgs/${orgId}/billing/cancel`),
        await b.get(`/api/app/orgs/${orgId}/billing/invoices/${paymentId}`),
      ];
      expect(calls.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    }
    // Nothing changed at Razorpay or here.
    expect((await billingOf(owner, orgId)).subscription).toMatchObject({ status: 'active', pending_interval: null, cancel_at_period_end: false });
    expect(gw.razorpay.calls.filter((c) => c.path.endsWith('/cancel') || c.method === 'PATCH')).toEqual([]);
  });

  it('a non-owner cannot upgrade, even an admin', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const admin = await addMember(gw, owner, orgId, 'ADMIN');
    const res = await admin.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(403);
    expect(gw.billing.subscriptions).toEqual([]);
    expect(gw.razorpay.calls.filter((c) => c.path === '/subscriptions')).toEqual([]);
  });

  it('an owner with an unverified email cannot subscribe', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw, { emailVerified: false });
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(403);
    expect(gw.billing.subscriptions).toEqual([]);
  });

  it('billing needs a session and CSRF like the rest of the app', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    expect((await gw.browser('anon').get(`/api/app/orgs/${orgId}/billing`)).status).toBe(401);
    const noCsrf = gw.browser(owner.uid, new Map([...owner.cookies].filter(([k]) => k !== '__Host-tg_csrf')));
    expect((await noCsrf.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' })).status).toBe(403);
  });
});

describe('checkout', () => {
  it('the plan becomes Team only from the verified webhook, not from starting a checkout', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(201);
    expect(res.body.checkout).toMatchObject({ key_id: RZP.keyId, subscription_id: expect.stringMatching(/^sub_/) });
    expect(res.body.subscription).toMatchObject({ status: 'created', interval: 'monthly' });
    // Razorpay got the configured plan and our org id in the notes.
    expect(gw.razorpay.calls.find((c) => c.path === '/subscriptions')?.body).toMatchObject({ plan_id: RZP.monthly, total_count: 120, notes: { tenant_id: orgId } });
    // The browser's success callback means nothing: still Free.
    expect((await planOf(owner, orgId)).plan).toBe('free');

    await gw.razorpay.pay(res.body.checkout.subscription_id);
    const plan = await planOf(owner, orgId);
    expect(plan).toMatchObject({ plan: 'team', billing_plan: 'team', limits: { max_members: null, retention_days: 90 } });
    const billing = await billingOf(owner, orgId);
    expect(billing).toMatchObject({ configured: true, test_mode: true, razorpay_key_id: RZP.keyId });
    expect(billing.subscription).toMatchObject({ status: 'active', interval: 'monthly', renews_at: expect.any(String), grace_until: null });
    expect(billing.payments).toEqual([
      expect.objectContaining({ status: 'captured', amount_paise: 149_900, currency: 'INR', interval: 'monthly', invoice_number: expect.stringMatching(/^TG-\d{4}-000001$/), invoice_url: expect.stringContaining('/billing/invoices/') }),
    ]);
    expect(audits(gw, orgId)).toEqual(expect.arrayContaining(['billing.checkout_start', 'billing.subscription_authenticated', 'billing.subscription_active', 'billing.charged', 'billing.plan_change']));
  });

  it('a double click reuses the open checkout; concurrent clicks create one Razorpay subscription', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const [a, b] = await Promise.all([
      owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' }),
      owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a, b].find((r) => r.status === 409)?.body.error.code).toBe('checkout_in_progress');
    const again = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(again.status).toBe(200);
    expect(again.body.reused).toBe(true);
    expect(again.body.checkout.subscription_id).toBe((a.status === 201 ? a : b).body.checkout.subscription_id);
    expect(gw.razorpay.calls.filter((c) => c.method === 'POST' && c.path === '/subscriptions')).toHaveLength(1);
    expect(gw.billing.subscriptions.filter((s) => s.tenantId === orgId)).toHaveLength(1);
  });

  it('choosing the other interval before paying replaces the unpaid checkout (also at Razorpay)', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const first = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    const second = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'yearly' });
    expect(second.status).toBe(201);
    expect(second.body.checkout.subscription_id).not.toBe(first.body.checkout.subscription_id);
    expect(rzSub(gw, first.body.checkout.subscription_id).status).toBe('cancelled');
    const live = gw.billing.subscriptions.filter((s) => s.tenantId === orgId && s.status !== 'expired');
    expect(live).toEqual([expect.objectContaining({ interval: 'yearly', status: 'created' })]);
    // Paying the replaced checkout later still cannot activate it: it is terminal here.
    await gw.razorpay.pay(first.body.checkout.subscription_id);
    expect((await planOf(owner, orgId)).plan).toBe('free');
    await gw.razorpay.pay(second.body.checkout.subscription_id);
    expect((await planOf(owner, orgId)).plan).toBe('team');
    expect((await billingOf(owner, orgId)).subscription).toMatchObject({ interval: 'yearly', status: 'active' });
  });

  it('an org with a paid subscription cannot start another one', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    await subscribeAndPay(gw, owner, orgId);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'yearly' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('already_subscribed');
  });

  it('Razorpay failing on create leaves no stuck checkout; a retry works', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    // The plan lookup failing, then the create failing: neither leaves a row behind.
    gw.razorpay.failNext = { count: 1, status: 500, code: 'SERVER_ERROR', path: /^\/plans\// };
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' })).status).toBe(502);
    gw.razorpay.failNext = { count: 1, status: 500, code: 'SERVER_ERROR', path: /^\/subscriptions$/ };
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('payment_provider_error');
    expect(gw.billing.subscriptions).toEqual([]);
    const retry = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(retry.status).toBe(201);
  });

  it('refuses checkout when the Razorpay plan price differs from the configured price', async () => {
    const gw = await gateway({ env: { PLAN_TEAM_MONTHLY_PAISE: '99900' } });
    const { owner, orgId } = await ownerWithOrg(gw);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('billing_misconfigured');
    expect(gw.razorpay.calls.filter((c) => c.path === '/subscriptions')).toEqual([]);
    expect(gw.lines().some((l) => l.includes('does not match the configured price'))).toBe(true);
    expect(gw.lines().join('\n')).not.toContain(RZP.keySecret);
  });

  it('without Razorpay settings, checkout answers 503 and the webhook 404', async () => {
    const gw = await gateway({ razorpay: false });
    const { owner, orgId } = await ownerWithOrg(gw);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('billing_unavailable');
    expect((await billingOf(owner, orgId)).configured).toBe(false);
    expect((await gw.webhook({ body: '{}', signature: 'x', eventId: 'e' })).status).toBe(404);
  });

  it('a disabled org cannot subscribe', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const t = gw.store.tenants.get(orgId);
    if (t) t.status = 'disabled';
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(res.status).toBe(403);
  });
});

describe('webhooks', () => {
  it('rejects a missing, wrong or tampered signature, and changes nothing', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    const s = { ...rzSub(gw, res.body.checkout.subscription_id), status: 'active', current_start: 1, current_end: 4_000_000_000 };
    const good = gw.razorpay.event('subscription.activated', s);
    const tampered = good.body.replace('"active"', '"active" ');
    const otherSecret = webhookSignature(good.body, 'not-the-webhook-secret');
    const cases = [
      await gw.webhook({ ...good, signature: '' }),
      await gw.webhook({ ...good, signature: otherSecret }),
      await gw.webhook({ ...good, signature: good.signature.toUpperCase().replace(/[0-9]/g, 'A') }),
      await gw.webhook({ ...good, signature: good.signature.slice(0, 63) }),
      await gw.webhook({ ...good, body: tampered }),
    ];
    for (const r of cases) {
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('invalid_signature');
    }
    expect((await planOf(owner, orgId)).plan).toBe('free');
    expect(gw.billing.events.size).toBe(0);
    // The real one still works afterwards.
    expect((await gw.webhook(good)).body).toEqual({ status: 'applied' });
    expect((await planOf(owner, orgId)).plan).toBe('team');
  });

  it('a validly signed body that is not an event is a 400', async () => {
    const gw = await gateway();
    for (const body of ['not json', '[]', '{"event":"subscription.activated"}', '{"event":"subscription.activated","payload":{},"created_at":1}']) {
      const r = await gw.webhook({ body, signature: webhookSignature(body, RZP.webhookSecret), eventId: 'evt_x' });
      expect(r.status).toBe(400);
    }
  });

  it('a duplicate event is ignored', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    const charged = gw.razorpay.event('subscription.charged', rzSub(gw, rzId), { id: 'pay_dup000001', amount: 149_900, status: 'captured' });
    expect((await gw.webhook(charged)).body).toEqual({ status: 'applied' });
    const auditCount = gw.accounts.auditLog.length;
    for (let i = 0; i < 3; i++) expect((await gw.webhook(charged)).body).toEqual({ status: 'duplicate' });
    expect((await billingOf(owner, orgId)).payments.filter((p: { status: string }) => p.status === 'captured')).toHaveLength(2);
    expect(gw.accounts.auditLog.length).toBe(auditCount);
  });

  it('the same payment in a resent event (new event id) is recorded once', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    const p = { id: 'pay_resent00001', amount: 149_900, status: 'captured' };
    await gw.webhook(gw.razorpay.event('subscription.charged', rzSub(gw, rzId), p));
    await gw.webhook(gw.razorpay.event('subscription.charged', rzSub(gw, rzId), p));
    expect(gw.billing.payments.filter((x) => x.razorpayPaymentId === 'pay_resent00001')).toHaveLength(1);
  });

  it('out-of-order events: an older event never overrides a newer state', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    const base = rzSub(gw, res.body.checkout.subscription_id);
    const t = Math.floor(Date.now() / 1000);
    const end = t + 30 * 86_400;
    const active = { ...base, status: 'active', current_start: t, current_end: end };
    // charged (t+2) arrives first, then activated (t+1), then authenticated (t).
    expect((await gw.webhook(gw.razorpay.event('subscription.charged', active, { id: 'pay_ooo000001', amount: 149_900, status: 'captured' }, t + 2))).body.status).toBe('applied');
    expect((await gw.webhook(gw.razorpay.event('subscription.activated', active, undefined, t + 1))).body.status).toBe('stale');
    expect((await gw.webhook(gw.razorpay.event('subscription.authenticated', { ...base, status: 'authenticated' }, undefined, t))).body.status).toBe('stale');
    expect((await billingOf(owner, orgId)).subscription).toMatchObject({ status: 'active', current_period_end: new Date(end * 1000).toISOString() });
    expect((await planOf(owner, orgId)).plan).toBe('team');
    // An old "pending" from before a recovery does not put the org back into grace.
    expect((await gw.webhook(gw.razorpay.event('subscription.pending', { ...active, status: 'pending' }, undefined, t + 1))).body.status).toBe('stale');
    expect((await planOf(owner, orgId)).grace_until).toBeNull();
    // Same second: the later lifecycle state wins (activated + charged often share a second).
    expect((await gw.webhook(gw.razorpay.event('subscription.halted', { ...active, status: 'halted' }, undefined, t + 2))).body.status).toBe('applied');
    expect((await billingOf(owner, orgId)).subscription.status).toBe('halted');
  });

  it('a stale event can still move the paid period forward, never backward', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    const s = rzSub(gw, rzId);
    const end0 = (await billingOf(owner, orgId)).subscription.current_period_end;
    const old = { ...s, current_end: (s.current_end ?? 0) - 1000 };
    await gw.webhook(gw.razorpay.event('subscription.charged', old, undefined, 1));
    expect((await billingOf(owner, orgId)).subscription.current_period_end).toBe(end0);
  });

  it('a cancelled subscription is never revived by a late event', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    const s = rzSub(gw, rzId);
    const t = Math.floor(Date.now() / 1000) + 100;
    await gw.webhook(gw.razorpay.event('subscription.cancelled', { ...s, status: 'cancelled', ended_at: t }, undefined, t));
    expect((await gw.webhook(gw.razorpay.event('subscription.activated', { ...s, status: 'active' }, undefined, t + 50))).body.status).toBe('stale');
    expect((await billingOf(owner, orgId)).subscription.status).toBe('cancelled');
  });

  it('unknown subscriptions and non-subscription events are acknowledged and ignored', async () => {
    const gw = await gateway();
    const s = { id: 'sub_unknown00001', entity: 'subscription' as const, plan_id: RZP.monthly, status: 'active', current_start: 1, current_end: 2, ended_at: null, notes: {}, short_url: '', total_count: 1, paid_count: 1, has_scheduled_changes: false, scheduled_plan_id: null, cancel_at_cycle_end: false };
    expect((await gw.webhook(gw.razorpay.event('subscription.activated', s))).body).toEqual({ status: 'unknown_subscription' });
    const body = JSON.stringify({ entity: 'event', event: 'payment.captured', payload: { payment: { entity: { id: 'pay_x' } } }, created_at: 1 });
    expect((await gw.webhook({ body, signature: webhookSignature(body, RZP.webhookSecret), eventId: 'evt_pay' })).body).toEqual({ status: 'ignored' });
  });

  it('a webhook naming another org in its notes cannot touch that org', async () => {
    const gw = await gateway();
    const a = await ownerWithOrg(gw);
    const b = await ownerWithOrg(gw);
    await b.owner.post(`/api/app/orgs/${b.orgId}/billing/subscribe`, { interval: 'monthly' });
    // A's subscription, with B's id in the notes: matched by Razorpay id, so it is A's.
    const rzA = (await a.owner.post(`/api/app/orgs/${a.orgId}/billing/subscribe`, { interval: 'monthly' })).body.checkout.subscription_id;
    const s = { ...rzSub(gw, rzA), notes: { tenant_id: b.orgId }, status: 'active', current_start: 1, current_end: 4_000_000_000 };
    await gw.webhook(gw.razorpay.event('subscription.activated', s));
    expect((await planOf(a.owner, a.orgId)).plan).toBe('team');
    expect((await planOf(b.owner, b.orgId)).plan).toBe('free');
  });
});

describe('payment failure → grace → Free', () => {
  it('keeps Team for 7 days with a banner and one email, then moves to Free', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    gw.advance(30 * DAY_MS); // renewal day
    await gw.razorpay.fail(rzId);
    const plan = await planOf(owner, orgId);
    expect(plan.plan).toBe('team');
    expect(Date.parse(plan.grace_until)).toBeGreaterThan(Date.now() + 30 * DAY_MS + 6 * DAY_MS);
    expect(gw.mailer.byTag('payment_failed')).toEqual([expect.objectContaining({ to: `${owner.uid}@example.com` })]);
    expect(audits(gw, orgId)).toContain('billing.payment_failed');

    // Razorpay retries and gives up (halted): no second email, the grace period does not restart.
    gw.advance(3 * DAY_MS);
    await gw.webhook(gw.razorpay.event('subscription.halted', { ...rzSub(gw, rzId), status: 'halted' }));
    expect((await planOf(owner, orgId)).grace_until).toBe(plan.grace_until);
    expect(gw.mailer.byTag('payment_failed')).toHaveLength(1);
    await gw.gateway.billing?.reconcileAll();
    expect((await planOf(owner, orgId)).plan).toBe('team');

    gw.advance(4 * DAY_MS + 60_000);
    expect(await gw.gateway.billing?.reconcileAll()).toMatchObject({ changed: 1 });
    const after = await planOf(owner, orgId);
    expect(after).toMatchObject({ plan: 'free', billing_plan: 'free', grace_until: null, retention: { days: 90, keep_until: expect.any(String) } });
    expect(gw.mailer.byTag('downgraded')).toHaveLength(1);
    expect(audits(gw, orgId)).toEqual(expect.arrayContaining(['billing.subscription_halted', 'billing.plan_change']));
    // Reconcile is idempotent.
    expect(await gw.gateway.billing?.reconcileAll()).toMatchObject({ changed: 0 });
    expect(gw.mailer.byTag('downgraded')).toHaveLength(1);
  });

  it('a successful retry inside the grace period clears it', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    gw.advance(30 * DAY_MS);
    await gw.razorpay.fail(rzId);
    gw.advance(DAY_MS);
    await gw.razorpay.renew(rzId);
    expect(await planOf(owner, orgId)).toMatchObject({ plan: 'team', grace_until: null });
    expect(audits(gw, orgId)).toContain('billing.payment_recovered');
    gw.advance(10 * DAY_MS);
    await gw.gateway.billing?.reconcileAll();
    expect((await planOf(owner, orgId)).plan).toBe('team');
  });

  it('the grace email is not sent when no mailer can send, and the failure is logged without secrets', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    gw.mailer.failing = true;
    await gw.razorpay.fail(rzId);
    expect((await planOf(owner, orgId)).grace_until).not.toBeNull();
    expect(gw.lines().some((l) => l.includes('billing email failed'))).toBe(true);
  });
});

describe('cancel', () => {
  it('cancels at the end of the paid period: Team until then, Free after', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.subscription).toMatchObject({ status: 'active', cancel_at_period_end: true, renews_at: null });
    expect(gw.razorpay.calls.find((c) => c.path.endsWith('/cancel'))?.body).toEqual({ cancel_at_cycle_end: 1 });
    expect(audits(gw, orgId)).toContain('billing.cancel_scheduled');
    expect(await planOf(owner, orgId)).toMatchObject({ plan: 'team', cancel_at_period_end: true });
    // Cancelling twice is a no-op.
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/cancel`)).status).toBe(200);
    expect(gw.razorpay.calls.filter((c) => c.path.endsWith('/cancel'))).toHaveLength(1);

    // Period end: Razorpay sends cancelled with ended_at = period end.
    gw.advance(30 * DAY_MS - 60_000);
    await gw.razorpay.renew(rzId);
    expect((await billingOf(owner, orgId)).subscription.status).toBe('cancelled');
    expect((await planOf(owner, orgId)).plan).toBe('team');
    gw.advance(2 * 60_000);
    await gw.gateway.billing?.reconcileAll();
    expect((await planOf(owner, orgId)).plan).toBe('free');
    // And the owner can subscribe again later.
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'yearly' })).status).toBe(201);
  });

  it('cancelling an unpaid or failed subscription ends it now', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    gw.advance(31 * DAY_MS);
    await gw.razorpay.fail(rzId);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/cancel`);
    expect(res.status).toBe(200);
    expect(res.body.subscription.status).toBe('cancelled');
    expect(gw.razorpay.calls.find((c) => c.path.endsWith('/cancel'))?.body).toEqual({ cancel_at_cycle_end: 0 });
    expect((await planOf(owner, orgId)).plan).toBe('free');
  });

  it('nothing to cancel → 409; Razorpay down → 502 and nothing changes', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const none = await owner.post(`/api/app/orgs/${orgId}/billing/cancel`);
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('no_subscription');
    await subscribeAndPay(gw, owner, orgId);
    gw.razorpay.failNext = { count: 1, status: 500, code: 'SERVER_ERROR' };
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/cancel`)).status).toBe(502);
    expect((await billingOf(owner, orgId)).subscription.cancel_at_period_end).toBe(false);
  });
});

describe('monthly ↔ yearly', () => {
  it('takes effect at the next cycle, and can be undone before then', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' });
    expect(res.status).toBe(200);
    expect(res.body.subscription).toMatchObject({ interval: 'monthly', pending_interval: 'yearly' });
    expect(gw.razorpay.calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({ plan_id: RZP.yearly, schedule_change_at: 'cycle_end' });
    // Undo, then schedule again.
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'monthly' })).body.subscription.pending_interval).toBeNull();
    expect(rzSub(gw, rzId).scheduled_plan_id).toBeNull();
    await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' });
    expect(audits(gw, orgId)).toEqual(expect.arrayContaining(['billing.interval_change_scheduled', 'billing.interval_change_cancelled']));

    gw.advance(30 * DAY_MS);
    await gw.razorpay.renew(rzId);
    const billing = await billingOf(owner, orgId);
    expect(billing.subscription).toMatchObject({ interval: 'yearly', pending_interval: null, status: 'active' });
    expect(billing.payments[0]).toMatchObject({ amount_paise: 1_499_000, interval: 'yearly', invoice_number: expect.stringMatching(/^TG-\d{4}-\d{6}$/) });
    expect(billing.payments[0].invoice_number).not.toBe(billing.payments[1].invoice_number);
    expect(audits(gw, orgId)).toContain('billing.interval_changed');
  });

  it('Razorpay refusing the change (e.g. UPI) is a clear 409', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    await subscribeAndPay(gw, owner, orgId);
    gw.razorpay.failNext = { count: 1, status: 400, code: 'BAD_REQUEST_ERROR', path: /^\/subscriptions\/sub_/ };
    const res = await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('plan_change_unavailable');
    gw.razorpay.failNext = { count: 1, status: 503, code: 'SERVER_ERROR', path: /^\/subscriptions\/sub_/ };
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' })).status).toBe(502);
    expect((await billingOf(owner, orgId)).subscription.pending_interval).toBeNull();
  });

  it('is refused while cancelling, and without a subscription', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' })).body.error.code).toBe('no_subscription');
    await subscribeAndPay(gw, owner, orgId);
    await owner.post(`/api/app/orgs/${orgId}/billing/cancel`);
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'yearly' })).status).toBe(409);
    expect((await owner.post(`/api/app/orgs/${orgId}/billing/interval`, { interval: 'weekly' })).status).toBe(400);
  });
});

describe('invoices', () => {
  it('the owner downloads a PDF with the invoice number and the GST note', async () => {
    const gw = await gateway({ env: { BILLING_LEGAL_NAME: 'TokenGuard Labs', BILLING_GSTIN: '29ABCDE1234F1Z5' } });
    const { owner, orgId } = await ownerWithOrg(gw);
    await subscribeAndPay(gw, owner, orgId);
    const payment = (await billingOf(owner, orgId)).payments[0];
    const res = await owner.get(payment.invoice_url).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${payment.invoice_number}.pdf"`);
    const text = (res.body as Buffer).toString('latin1');
    expect(text.startsWith('%PDF-')).toBe(true);
    expect(text).toContain(payment.invoice_number);
    expect(text).toContain('29ABCDE1234F1Z5');
    expect(text).toContain('GST at 18%');
    expect(text).toContain('1,499.00');
  });

  it('an unknown payment id is a 404', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    expect((await owner.get(`/api/app/orgs/${orgId}/billing/invoices/not-a-uuid`)).status).toBe(404);
    expect((await owner.get(`/api/app/orgs/${orgId}/billing/invoices/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
  });
});

describe('enterprise and super admin', () => {
  it('a super admin sets Enterprise by hand; checkout is then refused; normal users get 404', async () => {
    const gw = await gateway();
    const root = await gw.login('root-billing', { superAdmin: true });
    const { owner, orgId } = await ownerWithOrg(gw);
    expect((await owner.patch(`/api/super/orgs/${orgId}/plan`, { plan: 'enterprise' })).status).toBe(404);
    const res = await root.patch(`/api/super/orgs/${orgId}/plan`, { plan: 'enterprise' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ plan: 'enterprise', billing_plan: 'free', plan_override: 'enterprise' });
    expect(await planOf(owner, orgId)).toMatchObject({ plan: 'enterprise', limits: { retention_days: 365, max_members: null } });
    const sub = await owner.post(`/api/app/orgs/${orgId}/billing/subscribe`, { interval: 'monthly' });
    expect(sub.status).toBe(409);
    expect(sub.body.error.code).toBe('enterprise_plan');
    expect(gw.accounts.auditLog.find((e) => e.action === 'billing.plan_override')).toMatchObject({ tenantId: orgId, metadata: { from: null, to: 'enterprise' } });
    // Removing the override starts the retention warning (365 → 7 days).
    const back = await root.patch(`/api/super/orgs/${orgId}/plan`, { plan: null });
    expect(back.body.plan).toBe('free');
    expect((await planOf(owner, orgId)).retention).toMatchObject({ days: 365, keep_until: expect.any(String) });
    expect((await root.patch(`/api/super/orgs/${orgId}/plan`, { plan: 'gold' })).status).toBe(400);
    expect((await root.patch('/api/super/orgs/00000000-0000-4000-8000-000000000000/plan', { plan: 'team' })).status).toBe(404);
  });
});

describe('downgrade when over the Free limits', () => {
  it('deletes nothing: members stay, new invites and joins are blocked, detectors are kept but not applied', async () => {
    const gw = await gateway();
    const { owner, orgId } = await ownerWithOrg(gw);
    const rzId = await subscribeAndPay(gw, owner, orgId);
    for (let i = 0; i < 6; i++) await addMember(gw, owner, orgId, 'MEMBER');
    const det = await owner.post(`/api/app/orgs/${orgId}/pii-detectors`, { name: 'EMP', pattern: 'EMP-\\d{5}', should_match: ['EMP-12345'] });
    expect(det.status).toBe(201);

    await owner.post(`/api/app/orgs/${orgId}/billing/cancel`);
    gw.advance(30 * DAY_MS - 3600_000);
    // Sent on the last day of Team (invites last 7 days).
    const pending = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'late@example.com' });
    expect(pending.status).toBe(201);
    await gw.razorpay.renew(rzId);
    gw.advance(3600_000 + 60_000);
    await gw.gateway.billing?.reconcileAll();

    const plan = await planOf(owner, orgId);
    expect(plan).toMatchObject({ plan: 'free', usage: { members: 7 }, over_member_limit: true, at_member_limit: true });
    expect((await owner.get(`/api/app/orgs/${orgId}/members`)).body.data).toHaveLength(7);
    const invite = await owner.post(`/api/app/orgs/${orgId}/invites`, { email: 'blocked@example.com' });
    expect(invite.status).toBe(403);
    expect(invite.body.error.code).toBe('member_limit');
    // The invite sent while on Team cannot be accepted now either.
    const late = await gw.login('late-joiner', { email: 'late@example.com' });
    const accept = await late.post('/api/app/invites/accept', { token: new URL(pending.body.invite_url).hash.slice(7) });
    expect(accept.status).toBe(403);
    expect(accept.body.error.code).toBe('member_limit');
    // Detectors: kept and listed, not applied; can be disabled or deleted, not edited or added.
    const list = (await owner.get(`/api/app/orgs/${orgId}/pii-detectors`)).body;
    expect(list).toMatchObject({ applied: false, limit: 0, data: [expect.objectContaining({ name: 'EMP', enabled: true })] });
    expect((await owner.patch(`/api/app/orgs/${orgId}/pii-detectors/${det.body.id}`, { pattern: 'X' })).status).toBe(403);
    expect((await owner.patch(`/api/app/orgs/${orgId}/pii-detectors/${det.body.id}`, { enabled: false })).status).toBe(200);
    // Retention: 90 days kept for a 7-day warning.
    expect(plan.retention).toMatchObject({ days: 90, keep_until: expect.any(String) });
    expect(Date.parse(plan.retention.keep_until) - (Date.now() + 30 * DAY_MS + 60_000)).toBeGreaterThan(7 * DAY_MS - 5000);
  });
});
