/**
 * Phase 11 store behaviour that MemoryBillingStore / PrismaBillingStore and the Phase 11 parts of
 * the accounts store must share. Run against Postgres, the concurrent cases exercise the Tenant
 * row lock, the partial unique indexes and the BillingEvent primary key.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { AccountsError, type AccountsErrorCode, type AccountsStore, type User } from '../../src/accounts/store.js';
import { DAY_MS } from '../../src/billing/plans.js';
import type { BillingStore } from '../../src/billing/store.js';
import { reduceEvent, type BillingEventInput } from '../../src/billing/subscription.js';
import type { NewCustomPiiDetector } from '../../src/pii/custom.js';
import type { Store } from '../../src/db/store.js';

export interface BillingFixture {
  store: Store;
  accounts: AccountsStore;
  billing: BillingStore;
}

const MISSING = '00000000-0000-4000-8000-000000000000';
const NOW = Date.UTC(2026, 11, 7, 12);
const intervalOf = (id: string) => (id === 'plan_m' ? 'monthly' : id === 'plan_y' ? 'yearly' : null);
const reduce = (current: Parameters<typeof reduceEvent>[0], e: BillingEventInput) => reduceEvent(current, e, intervalOf);

async function code(p: Promise<unknown>): Promise<AccountsErrorCode | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof AccountsError) return err.code;
    throw err;
  }
}

export function defineBillingContract(name: string, setup: () => Promise<BillingFixture>) {
  describe(`billing store contract (${name})`, () => {
    let f: BillingFixture;
    let seq = 0;
    const user = (): Promise<User> => {
      const uid = `bu-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
      return f.accounts.upsertUser({ firebaseUid: uid, email: `${uid}@example.com`, name: null, emailVerified: true });
    };
    const org = async () => {
      const owner = await user();
      const m = await f.accounts.createOrg(owner.id, `Org ${seq}`);
      return { tenantId: m.tenantId, owner };
    };
    const event = (rzId: string, status: string, at: number, p: { tenantHint?: string; plan?: string; end?: number; payment?: { id: string; amount: number; status?: string } } = {}): BillingEventInput => ({
      id: `evt-${rzId}-${status}-${at}-${p.payment?.id ?? ''}`,
      type: `subscription.${status}`,
      eventAt: new Date(at),
      subscription: {
        id: rzId,
        plan_id: p.plan ?? 'plan_m',
        status,
        current_start: p.end ? Math.floor((p.end - 30 * DAY_MS) / 1000) : null,
        current_end: p.end ? Math.floor(p.end / 1000) : null,
        ended_at: null,
        notes: p.tenantHint ? { tenant_id: p.tenantHint } : {},
      },
      payment: p.payment ? { id: p.payment.id, amount: p.payment.amount, currency: 'INR', status: p.payment.status ?? 'captured', invoice_id: null, method: 'card', created_at: Math.floor(at / 1000) } : null,
    });
    const checkout = async (tenantId: string, userId: string, rzId: string, interval: 'monthly' | 'yearly' = 'monthly', now = NOW) => {
      const start = await f.billing.beginCheckout({ tenantId, interval, planId: interval === 'monthly' ? 'plan_m' : 'plan_y', userId, now });
      if (start.kind !== 'started') throw new Error(`expected started, got ${start.kind}`);
      return f.billing.completeCheckout(start.subscription.id, rzId);
    };
    const paid = async (tenantId: string, userId: string, rzId: string, end = NOW + 30 * DAY_MS) => {
      await checkout(tenantId, userId, rzId);
      return f.billing.applyWebhook({ event: event(rzId, 'active', NOW, { end, payment: { id: `pay_${rzId}`, amount: 149_900 } }), reduce, now: NOW });
    };
    const rz = () => `sub_${++seq}${Math.random().toString(36).slice(2, 8)}`;

    beforeEach(async () => {
      f = await setup();
    });

    describe('checkout', () => {
      it('started → created; reused while recent; replaced for the other interval or when old', async () => {
        const { tenantId, owner } = await org();
        const start = await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW });
        expect(start).toMatchObject({ kind: 'started', replaced: null, subscription: { status: 'creating', razorpaySubscriptionId: null } });
        if (start.kind !== 'started') return;
        expect(await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW + 1000 })).toEqual({ kind: 'busy' });
        const done = await f.billing.completeCheckout(start.subscription.id, 'sub_contract1');
        expect(done).toMatchObject({ status: 'created', razorpaySubscriptionId: 'sub_contract1' });
        // Completing again with the same id is a no-op; with another id it fails.
        expect(await f.billing.completeCheckout(start.subscription.id, 'sub_contract1')).toMatchObject({ id: start.subscription.id });
        await expect(f.billing.completeCheckout(start.subscription.id, 'sub_other')).rejects.toThrow();
        expect(await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW + 60_000 })).toMatchObject({ kind: 'reuse', subscription: { id: start.subscription.id } });
        const other = await f.billing.beginCheckout({ tenantId, interval: 'yearly', planId: 'plan_y', userId: owner.id, now: NOW + 60_000 });
        expect(other).toMatchObject({ kind: 'started', replaced: { id: start.subscription.id, razorpaySubscriptionId: 'sub_contract1' } });
        if (other.kind !== 'started') return;
        await f.billing.completeCheckout(other.subscription.id, 'sub_contract2');
        // 31 minutes later the yearly checkout is replaced by a fresh one for the same interval.
        expect(await f.billing.beginCheckout({ tenantId, interval: 'yearly', planId: 'plan_y', userId: owner.id, now: NOW + 92 * 60_000 })).toMatchObject({ kind: 'started', replaced: { id: other.subscription.id } });
      });

      it('a stuck "creating" row blocks for two minutes, then is replaced; abort removes it', async () => {
        const { tenantId, owner } = await org();
        const a = await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW });
        expect((await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW + 119_000 })).kind).toBe('busy');
        expect((await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW + 121_000 })).kind).toBe('started');
        const { tenantId: t2, owner: o2 } = await org();
        const b = await f.billing.beginCheckout({ tenantId: t2, interval: 'monthly', planId: 'plan_m', userId: o2.id, now: NOW });
        if (b.kind !== 'started' || a.kind !== 'started') throw new Error('expected started');
        await f.billing.abortCheckout(b.subscription.id);
        expect(await f.billing.currentSubscription(t2)).toBeNull();
        expect((await f.billing.beginCheckout({ tenantId: t2, interval: 'monthly', planId: 'plan_m', userId: o2.id, now: NOW + 1 })).kind).toBe('started');
      });

      it('concurrent checkouts for one org: exactly one starts', async () => {
        const { tenantId, owner } = await org();
        const results = await Promise.all(Array.from({ length: 8 }, () => f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW })));
        expect(results.filter((r) => r.kind === 'started')).toHaveLength(1);
        expect(results.filter((r) => r.kind === 'busy')).toHaveLength(7);
      });

      it('a paid subscription refuses a new checkout', async () => {
        const { tenantId, owner } = await org();
        await paid(tenantId, owner.id, rz());
        expect(await f.billing.beginCheckout({ tenantId, interval: 'yearly', planId: 'plan_y', userId: owner.id, now: NOW + 1 })).toMatchObject({ kind: 'subscribed' });
      });
    });

    describe('webhooks', () => {
      it('applies, records the payment with an invoice number, moves the org to Team, audits', async () => {
        const { tenantId, owner } = await org();
        const id = rz();
        const r = await paid(tenantId, owner.id, id);
        expect(r).toMatchObject({ outcome: 'applied', tenantId, planChange: { tenantId, before: 'free', after: 'team' }, subscription: { status: 'active' } });
        expect((await f.store.getTenant(tenantId))?.billingPlan).toBe('team');
        const payments = await f.billing.listPayments(tenantId, 10);
        expect(payments).toEqual([expect.objectContaining({ razorpayPaymentId: `pay_${id}`, amountPaise: 149_900, status: 'captured', invoiceNumber: expect.stringMatching(/^TG-2026-\d{6}$/) })]);
        expect(await f.billing.getPayment(tenantId, payments[0]?.id ?? '')).toMatchObject({ id: payments[0]?.id });
        expect(await f.billing.getPayment(tenantId, 'nope')).toBeNull();
        const { tenantId: other } = await org();
        expect(await f.billing.getPayment(other, payments[0]?.id ?? '')).toBeNull();
        const actions = (await f.accounts.listAudit(tenantId, 50)).map((a) => a.action);
        expect(actions).toEqual(expect.arrayContaining(['billing.checkout_start', 'billing.subscription_active', 'billing.charged', 'billing.plan_change']));
      });

      it('duplicates and unknown subscriptions', async () => {
        const { tenantId, owner } = await org();
        const id = rz();
        await checkout(tenantId, owner.id, id);
        const e = event(id, 'active', NOW, { end: NOW + DAY_MS });
        expect((await f.billing.applyWebhook({ event: e, reduce, now: NOW })).outcome).toBe('applied');
        expect((await f.billing.applyWebhook({ event: e, reduce, now: NOW })).outcome).toBe('duplicate');
        expect((await f.billing.applyWebhook({ event: event('sub_nobody01', 'active', NOW), reduce, now: NOW })).outcome).toBe('unknown_subscription');
      });

      it('the same event delivered concurrently is applied once', async () => {
        const { tenantId, owner } = await org();
        const id = rz();
        await checkout(tenantId, owner.id, id);
        const e = event(id, 'active', NOW, { end: NOW + DAY_MS, payment: { id: 'pay_conc0001', amount: 100 } });
        const results = await Promise.all(Array.from({ length: 6 }, () => f.billing.applyWebhook({ event: e, reduce, now: NOW })));
        expect(results.filter((r) => r.outcome === 'applied')).toHaveLength(1);
        expect(results.filter((r) => r.outcome === 'duplicate')).toHaveLength(5);
        expect(await f.billing.listPayments(tenantId, 10)).toHaveLength(1);
      });

      it('invoice numbers are unique and sequential, also under concurrency', async () => {
        const ids: string[] = [];
        await Promise.all(
          Array.from({ length: 5 }, async (_, i) => {
            const { tenantId, owner } = await org();
            const id = rz();
            await checkout(tenantId, owner.id, id);
            await f.billing.applyWebhook({ event: event(id, 'active', NOW, { end: NOW + DAY_MS, payment: { id: `pay_seq${i}`, amount: 100 } }), reduce, now: NOW });
            ids.push(tenantId);
          }),
        );
        const numbers = (await Promise.all(ids.map((t) => f.billing.listPayments(t, 1)))).map((p) => p[0]?.invoiceNumber ?? '');
        expect(new Set(numbers).size).toBe(5);
        const seqs = numbers.map((n) => Number(n.slice(-6))).sort((a, b) => a - b);
        expect(seqs[4]! - seqs[0]!).toBe(4);
      });

      it('a failed payment gets no invoice number', async () => {
        const { tenantId, owner } = await org();
        const id = rz();
        await checkout(tenantId, owner.id, id);
        await f.billing.applyWebhook({ event: event(id, 'pending', NOW, { payment: { id: 'pay_fail0001', amount: 100, status: 'failed' } }), reduce, now: NOW });
        expect(await f.billing.listPayments(tenantId, 5)).toEqual([expect.objectContaining({ status: 'failed', invoiceNumber: null })]);
      });

      it('a webhook arriving before completeCheckout links the org\'s "creating" row', async () => {
        const { tenantId, owner } = await org();
        const start = await f.billing.beginCheckout({ tenantId, interval: 'monthly', planId: 'plan_m', userId: owner.id, now: NOW });
        if (start.kind !== 'started') throw new Error('expected started');
        const r = await f.billing.applyWebhook({ event: event('sub_early0001', 'authenticated', NOW, { tenantHint: tenantId }), reduce, now: NOW });
        expect(r.outcome).toBe('applied');
        expect(await f.billing.completeCheckout(start.subscription.id, 'sub_early0001')).toMatchObject({ status: 'authenticated' });
        // A hint naming an org without a matching "creating" row links nothing.
        const { tenantId: other } = await org();
        expect((await f.billing.applyWebhook({ event: event('sub_stray0001', 'active', NOW, { tenantHint: other }), reduce, now: NOW })).outcome).toBe('unknown_subscription');
      });
    });

    describe('cancel, interval, reconcile, grace', () => {
      it('cancel at period end keeps Team until the end; reconcile then moves to Free with a retention warning', async () => {
        const { tenantId, owner } = await org();
        const end = NOW + 30 * DAY_MS;
        const id = rz();
        const r = await paid(tenantId, owner.id, id, end);
        const subId = r.subscription?.id ?? '';
        expect(await f.billing.markCancelAtPeriodEnd(tenantId, subId, { type: 'user', userId: owner.id }, NOW)).toMatchObject({ cancelAtPeriodEnd: true });
        expect(await f.billing.markCancelAtPeriodEnd(tenantId, MISSING, { type: 'system' }, NOW)).toBeNull();
        expect((await f.billing.reconcile(tenantId, NOW + DAY_MS)).planChange).toBeNull();
        await f.billing.applyWebhook({ event: event(id, 'cancelled', end - 1000, { end }), reduce, now: end - 1000 });
        expect((await f.store.getTenant(tenantId))?.billingPlan).toBe('team');
        expect(await f.billing.tenantsToReconcile()).toContain(tenantId);
        const after = await f.billing.reconcile(tenantId, end + 1);
        expect(after.planChange).toMatchObject({ before: 'team', after: 'free', retentionKeepUntil: new Date(end + 1 + 7 * DAY_MS) });
        expect(await f.store.getTenant(tenantId)).toMatchObject({ billingPlan: 'free', retentionKeepDays: 90 });
        expect((await f.billing.reconcile(tenantId, end + 2)).planChange).toBeNull();
        expect(await f.billing.tenantsToReconcile()).not.toContain(tenantId);
      });

      it('cancel now ends an unpaid subscription and recomputes the plan', async () => {
        const { tenantId, owner } = await org();
        const sub = await checkout(tenantId, owner.id, rz());
        const r = await f.billing.markCancelledNow(tenantId, sub.id, { type: 'user', userId: owner.id }, NOW);
        expect(r.subscription).toMatchObject({ status: 'cancelled', endedAt: new Date(NOW) });
        expect(r.planChange).toBeNull();
        expect((await f.accounts.listAudit(tenantId, 10)).map((a) => a.action)).toContain('billing.cancelled_now');
      });

      it('pending interval is stored and audited', async () => {
        const { tenantId, owner } = await org();
        const r = await paid(tenantId, owner.id, rz());
        const subId = r.subscription?.id ?? '';
        expect(await f.billing.setPendingInterval(tenantId, subId, 'yearly', { type: 'user', userId: owner.id })).toMatchObject({ pendingInterval: 'yearly' });
        expect(await f.billing.setPendingInterval(tenantId, subId, null, { type: 'user', userId: owner.id })).toMatchObject({ pendingInterval: null });
        const { tenantId: other } = await org();
        expect(await f.billing.setPendingInterval(other, subId, 'yearly', { type: 'system' })).toBeNull();
      });

      it('the grace notice is claimed once, even concurrently', async () => {
        const { tenantId, owner } = await org();
        const id = rz();
        await paid(tenantId, owner.id, id);
        const r = await f.billing.applyWebhook({ event: event(id, 'pending', NOW + 1000), reduce, now: NOW + 1000 });
        expect(r.reduction?.graceStarted).toBe(true);
        const claims = await Promise.all(Array.from({ length: 5 }, () => f.billing.claimGraceNotice(r.subscription?.id ?? '', NOW + 2000)));
        expect(claims.filter(Boolean)).toHaveLength(1);
      });
    });

    describe('plan override (Store)', () => {
      it('sets and clears an override; keys carry the plan in force', async () => {
        const { tenantId } = await org();
        expect(await f.store.setPlanOverride(tenantId, 'enterprise', NOW)).toMatchObject({ planOverride: 'enterprise', billingPlan: 'free' });
        const back = await f.store.setPlanOverride(tenantId, null, NOW);
        expect(back).toMatchObject({ planOverride: null, retentionKeepDays: 365, retentionKeepUntil: new Date(NOW + 7 * DAY_MS) });
        expect(await f.store.setPlanOverride(MISSING, 'team', NOW)).toBeNull();
        await f.store.setPlanOverride(tenantId, 'team', NOW);
        const key = await f.store.createApiKey({ tenantId, name: 'k', prefix: 'tg_live_contract', keyHash: `h-${tenantId}`, allowedModels: [], expiresAt: null });
        expect((await f.store.findKeyByHash(`h-${tenantId}`))?.tenantPlan).toBe('team');
        expect(key.tenantId).toBe(tenantId);
      });
    });
  });
}

export function defineAccountsPhase11Contract(name: string, setup: () => Promise<BillingFixture>) {
  describe(`accounts store phase 11 contract (${name})`, () => {
    let f: BillingFixture;
    let seq = 0;
    const user = (email?: string): Promise<User> => {
      const uid = `pu-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
      return f.accounts.upsertUser({ firebaseUid: uid, email: email ?? `${uid}@example.com`, name: null, emailVerified: true });
    };
    const org = async () => {
      const owner = await user();
      return { tenantId: (await f.accounts.createOrg(owner.id, `P11 ${seq}`)).tenantId, owner };
    };
    const invite = (tenantId: string, email: string, tokenHash: string) =>
      f.accounts.createInvite({ tenantId, email, role: 'MEMBER', tokenHash, expiresAt: new Date(Date.now() + 7 * DAY_MS), invitedById: null });

    beforeEach(async () => {
      f = await setup();
    });

    describe('member limit (Free: 5)', () => {
      it('invites count pending ones; accepts and SSO joins stop at the cap; Team has no cap', async () => {
        const { tenantId } = await org();
        for (let i = 0; i < 3; i++) expect(await f.accounts.joinViaSso(tenantId, (await user()).id)).toBe(true);
        await invite(tenantId, 'p1@example.com', `th-${tenantId}-1`);
        expect(await code(invite(tenantId, 'p2@example.com', `th-${tenantId}-2`))).toBe('member_limit');
        // Re-sending the pending invite replaces it and is allowed.
        expect(await code(invite(tenantId, 'p1@example.com', `th-${tenantId}-1b`))).toBe('ok');
        expect(await code(f.accounts.joinViaSso(tenantId, (await user()).id))).toBe('ok'); // 5th member
        expect(await code(f.accounts.joinViaSso(tenantId, (await user()).id))).toBe('member_limit');
        const p1 = await user('p1@example.com');
        expect(await code(f.accounts.acceptInvite(`th-${tenantId}-1b`, p1, new Date()))).toBe('member_limit');
        expect(await f.accounts.listPendingInvites(tenantId, new Date())).toHaveLength(1);
        await f.store.setPlanOverride(tenantId, 'team', Date.now());
        expect(await code(f.accounts.acceptInvite(`th-${tenantId}-1b`, p1, new Date()))).toBe('ok');
        expect(await code(invite(tenantId, 'p9@example.com', `th-${tenantId}-9`))).toBe('ok');
        expect(await f.accounts.listMembers(tenantId)).toHaveLength(6);
        // Joining twice is not an error.
        expect(await f.accounts.joinViaSso(tenantId, p1.id)).toBe(false);
      });

      it('concurrent accepts and joins cannot pass the cap', async () => {
        const { tenantId } = await org();
        await f.store.setPlanOverride(tenantId, 'team', Date.now());
        const invited = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
          const email = `race${i}-${tenantId.slice(0, 6)}@example.com`;
          await invite(tenantId, email, `race-${tenantId}-${i}`);
          return { u: await user(email), hash: `race-${tenantId}-${i}` };
        }));
        await f.store.setPlanOverride(tenantId, null, Date.now());
        const results = await Promise.all([
          ...invited.map(({ u, hash }) => code(f.accounts.acceptInvite(hash, u, new Date()))),
          ...Array.from({ length: 3 }, async () => code(f.accounts.joinViaSso(tenantId, (await user()).id))),
        ]);
        expect(results.filter((r) => r === 'ok')).toHaveLength(4);
        expect(results.filter((r) => r === 'member_limit')).toHaveLength(5);
        expect(await f.accounts.listMembers(tenantId)).toHaveLength(5);
      });

      it('joinViaSso on a deleted org fails', async () => {
        const { tenantId } = await org();
        await f.accounts.deleteOrg(tenantId);
        expect(await code(f.accounts.joinViaSso(tenantId, (await user()).id))).toBe('org_deleted');
      });
    });

    describe('custom PII detectors', () => {
      const d = (name: string, p: Partial<NewCustomPiiDetector> = {}): NewCustomPiiDetector => ({ name, pattern: 'X-\\d+', caseInsensitive: false, shouldMatch: ['X-1'], shouldNotMatch: [], enabled: true, ...p });

      it('create, list oldest first, update, delete; scoped to the org', async () => {
        const { tenantId } = await org();
        const a = await f.accounts.createPiiDetector(tenantId, d('ALPHA', { shouldNotMatch: ['Y'] }), 20);
        const b = await f.accounts.createPiiDetector(tenantId, d('BETA'), 20);
        expect(a).toMatchObject({ tenantId, name: 'ALPHA', pattern: 'X-\\d+', shouldMatch: ['X-1'], shouldNotMatch: ['Y'], enabled: true });
        expect((await f.accounts.listPiiDetectors(tenantId)).map((x) => x.name)).toEqual(['ALPHA', 'BETA']);
        const u = await f.accounts.updatePiiDetector(tenantId, a.id, { enabled: false, caseInsensitive: true });
        expect(u).toMatchObject({ name: 'ALPHA', enabled: false, caseInsensitive: true, shouldNotMatch: ['Y'] });
        expect(await code(f.accounts.updatePiiDetector(tenantId, b.id, { name: 'AL_PHA' }))).toBe('detector_name_taken');
        expect(await f.accounts.updatePiiDetector(tenantId, b.id, { name: 'BETA' })).toMatchObject({ name: 'BETA' });
        const { tenantId: other } = await org();
        expect(await f.accounts.updatePiiDetector(other, a.id, { enabled: true })).toBeNull();
        expect(await f.accounts.deletePiiDetector(other, a.id)).toBe(false);
        expect(await f.accounts.listPiiDetectors(other)).toEqual([]);
        expect(await f.accounts.updatePiiDetector(tenantId, 'not-a-uuid', { enabled: true })).toBeNull();
        expect(await f.accounts.deletePiiDetector(tenantId, a.id)).toBe(true);
        expect(await f.accounts.deletePiiDetector(tenantId, a.id)).toBe(false);
        // Another org may use the same name.
        expect(await code(f.accounts.createPiiDetector(other, d('ALPHA'), 20))).toBe('ok');
      });

      it('names unique ignoring underscores; the limit holds under concurrency', async () => {
        const { tenantId } = await org();
        await f.accounts.createPiiDetector(tenantId, d('EMP_ID'), 20);
        expect(await code(f.accounts.createPiiDetector(tenantId, d('EMPID'), 20))).toBe('detector_name_taken');
        const results = await Promise.all(Array.from({ length: 6 }, (_, i) => code(f.accounts.createPiiDetector(tenantId, d(`D${i}`), 3))));
        expect(results.filter((r) => r === 'ok')).toHaveLength(2);
        expect(results.filter((r) => r === 'detector_limit')).toHaveLength(4);
        expect(await f.accounts.listPiiDetectors(tenantId)).toHaveLength(3);
      });
    });

    describe('SSO', () => {
      it('domains: add (idempotent), verify, one verified owner per domain, lookup, delete', async () => {
        const a = await org();
        const b = await org();
        const domain = `corp${seq}.example`;
        const da = await f.accounts.addSsoDomain(a.tenantId, domain, 'tok-a');
        expect(await f.accounts.addSsoDomain(a.tenantId, domain, 'tok-other')).toMatchObject({ id: da.id, verificationToken: 'tok-a' });
        const db = await f.accounts.addSsoDomain(b.tenantId, domain, 'tok-b');
        expect(await f.accounts.findVerifiedSsoDomain(domain)).toBeNull();
        const results = await Promise.all([
          code(f.accounts.markSsoDomainVerified(a.tenantId, da.id, new Date(NOW))),
          code(f.accounts.markSsoDomainVerified(b.tenantId, db.id, new Date(NOW))),
        ]);
        expect(results.sort()).toEqual(['domain_taken', 'ok']);
        const winner = await f.accounts.findVerifiedSsoDomain(domain);
        expect(winner?.verifiedAt).toEqual(new Date(NOW));
        expect(await f.accounts.markSsoDomainVerified(a.tenantId, db.id, new Date(NOW))).toBeNull();
        expect(await f.accounts.deleteSsoDomain(b.tenantId, da.id)).toBe(false);
        const loserTenant = winner?.tenantId === a.tenantId ? b.tenantId : a.tenantId;
        const winnerDomain = winner?.tenantId === a.tenantId ? da : db;
        expect(await f.accounts.deleteSsoDomain(winner?.tenantId ?? '', winnerDomain.id)).toBe(true);
        // Once released, the other org can verify it.
        const loserDomain = winner?.tenantId === a.tenantId ? db : da;
        expect(await f.accounts.markSsoDomainVerified(loserTenant, loserDomain.id, new Date(NOW))).toMatchObject({ tenantId: loserTenant });
        expect((await f.accounts.listSsoDomains(loserTenant)).map((x) => x.domain)).toEqual([domain]);
      });

      it('connections: one per org, provider ids unique', async () => {
        const { tenantId } = await org();
        expect(await f.accounts.getSsoConnection(tenantId)).toBeNull();
        const c = await f.accounts.setSsoConnection({ tenantId, providerId: `oidc.tg-${tenantId}`, type: 'oidc', displayName: 'Okta', enabled: true });
        expect(c).toMatchObject({ providerId: `oidc.tg-${tenantId}`, enabled: true });
        expect(await f.accounts.setSsoConnection({ tenantId, providerId: `saml.tg-${tenantId}`, type: 'saml', displayName: 'ADFS', enabled: false })).toMatchObject({ type: 'saml', enabled: false });
        expect(await f.accounts.getSsoConnectionByProvider(`saml.tg-${tenantId}`)).toMatchObject({ tenantId });
        expect(await f.accounts.getSsoConnectionByProvider(`oidc.tg-${tenantId}`)).toBeNull();
        expect(await f.accounts.deleteSsoConnection(tenantId)).toBe(true);
        expect(await f.accounts.deleteSsoConnection(tenantId)).toBe(false);
      });
    });

    describe('contact requests', () => {
      it('create, list newest first, mark handled', async () => {
        const first = await f.accounts.createContactRequest({ name: 'A', email: 'a@x.example', company: 'X', teamSize: '1-10', monthlyRequests: '<100k', message: 'one', ipHash: 'h' });
        await new Promise((r) => setTimeout(r, 5));
        const second = await f.accounts.createContactRequest({ name: 'B', email: 'b@x.example', company: 'Y', teamSize: '1000+', monthlyRequests: '100M+', message: 'two', ipHash: null });
        expect(first).toMatchObject({ status: 'new', teamSize: '1-10' });
        const list = await f.accounts.listContactRequests(10);
        expect(list.slice(0, 2).map((r) => r.id)).toEqual([second.id, first.id]);
        expect(await f.accounts.listContactRequests(1)).toHaveLength(1);
        expect(await f.accounts.setContactRequestStatus(first.id, 'handled')).toMatchObject({ status: 'handled' });
        expect(await f.accounts.setContactRequestStatus(MISSING, 'handled')).toBeNull();
        expect(await f.accounts.setContactRequestStatus('nope', 'handled')).toBeNull();
      });
    });
  });
}
