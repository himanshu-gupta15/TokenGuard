/**
 * Phase 11 billing rules, pure: plan limits and retention, entitlement per subscription state,
 * the webhook reducer (ordering, terminal states, grace), signatures, payload parsing,
 * invoices (paise, GST) and the PDF writer.
 */
import { describe, expect, it } from 'vitest';
import { gstBreakup, gstNote, invoicePdf, rupees } from '../../src/billing/invoice.js';
import { renderPdf } from '../../src/billing/pdf.js';
import {
  DAY_MS,
  effectivePlan,
  formatInr,
  limitsOf,
  PLAN_LIMITS,
  plansJson,
  retentionAfterChange,
  retentionDaysOf,
  yearlySaving,
  type PlanState,
} from '../../src/billing/plans.js';
import { parseWebhook, verifyWebhookSignature, webhookSignature } from '../../src/billing/razorpay.js';
import { billingPlanFor, decidingSubscription, invoiceNumber, reduceEvent, SUBSCRIPTION_STATUSES, type BillingEventInput, type Payment, type Subscription } from '../../src/billing/subscription.js';
import { billingPlansCommand } from '../../src/cli/billingPlansCommand.js';

const NOW = Date.UTC(2026, 11, 7, 12);
const state = (p: Partial<PlanState> = {}): PlanState => ({ billingPlan: 'free', planOverride: null, retentionKeepDays: null, retentionKeepUntil: null, ...p });

describe('plans', () => {
  it('limits live in one table', () => {
    expect(PLAN_LIMITS.free).toMatchObject({ maxMembers: 5, retentionDays: 7, customPiiDetectors: 0, sso: false, emailSupport: false });
    expect(PLAN_LIMITS.team).toMatchObject({ maxMembers: null, retentionDays: 90, customPiiDetectors: 20, sso: true, emailSupport: true });
    expect(PLAN_LIMITS.enterprise.maxMembers).toBeNull();
  });

  it('an override beats the billing plan', () => {
    expect(effectivePlan(state({ billingPlan: 'team' }))).toBe('team');
    expect(effectivePlan(state({ billingPlan: 'team', planOverride: 'free' }))).toBe('free');
    expect(effectivePlan(state({ planOverride: 'enterprise' }))).toBe('enterprise');
    expect(limitsOf(state({ planOverride: 'team' })).customPiiDetectors).toBe(20);
  });

  it('retention: the longer, older retention is kept during the warning, then the plan applies', () => {
    const until = new Date(NOW + 7 * DAY_MS);
    const s = state({ retentionKeepDays: 90, retentionKeepUntil: until });
    expect(retentionDaysOf(s, NOW)).toBe(90);
    expect(retentionDaysOf(s, until.getTime() - 1)).toBe(90);
    expect(retentionDaysOf(s, until.getTime())).toBe(7);
    expect(retentionDaysOf(state({ billingPlan: 'team', retentionKeepDays: 365, retentionKeepUntil: until }), NOW)).toBe(365);
    expect(retentionDaysOf(state({ billingPlan: 'team', retentionKeepDays: 30, retentionKeepUntil: until }), NOW)).toBe(90);
  });

  it('retentionAfterChange: warns on a shorter retention, never extends a running warning, clears on upgrade', () => {
    expect(retentionAfterChange(state({ billingPlan: 'team' }), { billingPlan: 'free', planOverride: null }, NOW)).toEqual({ retentionKeepDays: 90, retentionKeepUntil: new Date(NOW + 7 * DAY_MS) });
    const running = state({ retentionKeepDays: 365, retentionKeepUntil: new Date(NOW + DAY_MS) });
    expect(retentionAfterChange(running, { billingPlan: 'free', planOverride: null }, NOW + 1000)).toEqual({ retentionKeepDays: 365, retentionKeepUntil: new Date(NOW + DAY_MS) });
    // Free → Team during a 365-day warning: 90 < 365, so the running warning still applies.
    expect(retentionAfterChange(running, { billingPlan: 'team', planOverride: null }, NOW)).toEqual({ retentionKeepDays: 365, retentionKeepUntil: new Date(NOW + DAY_MS) });
    expect(retentionAfterChange(running, { billingPlan: 'free', planOverride: 'enterprise' }, NOW)).toEqual({ retentionKeepDays: null, retentionKeepUntil: null });
    expect(retentionAfterChange(state(), { billingPlan: 'team', planOverride: null }, NOW)).toEqual({ retentionKeepDays: null, retentionKeepUntil: null });
  });

  it('prices: paise, Indian grouping, the yearly saving', () => {
    expect(formatInr(149_900)).toBe('₹1,499');
    expect(formatInr(1_499_000)).toBe('₹14,990');
    expect(formatInr(1_00_00_000_00)).toBe('₹1,00,00,000');
    expect(formatInr(149_950)).toBe('₹1,499.50');
    expect(yearlySaving({ monthly: 149_900, yearly: 1_499_000 })).toEqual({ paise: 299_800, percent: 16 });
    expect(yearlySaving({ monthly: 100, yearly: 5000 })).toEqual({ paise: 0, percent: 0 });
    expect(yearlySaving({ monthly: 0, yearly: 0 })).toEqual({ paise: 0, percent: 0 });
    expect(plansJson({ monthly: 1, yearly: 2 }, false).plans.map((p) => p.id)).toEqual(['free', 'team', 'enterprise']);
  });
});

// ------------------------------------------------------------------ subscriptions

const sub = (p: Partial<Subscription> = {}): Subscription => ({
  id: 's1',
  tenantId: 't1',
  razorpaySubscriptionId: 'sub_1',
  razorpayPlanId: 'plan_m',
  interval: 'monthly',
  status: 'created',
  currentStart: null,
  currentEnd: null,
  cancelAtPeriodEnd: false,
  pendingInterval: null,
  graceUntil: null,
  graceNotifiedAt: null,
  lastEventAt: null,
  endedAt: null,
  createdById: null,
  createdAt: new Date(NOW),
  updatedAt: new Date(NOW),
  ...p,
});

const intervalOf = (id: string) => (id === 'plan_m' ? 'monthly' : id === 'plan_y' ? 'yearly' : null);
const sec = (ms: number) => Math.floor(ms / 1000);
const ev = (status: string, at: number, p: { end?: number; plan?: string; payment?: BillingEventInput['payment']; endedAt?: number } = {}): BillingEventInput => ({
  id: `e-${status}-${at}`,
  type: `subscription.${status}`,
  eventAt: new Date(at),
  subscription: { id: 'sub_1', plan_id: p.plan ?? 'plan_m', status, current_start: p.end ? sec(p.end - 30 * DAY_MS) : null, current_end: p.end ? sec(p.end) : null, ended_at: p.endedAt ? sec(p.endedAt) : null, notes: {} },
  payment: p.payment ?? null,
});

describe('billingPlanFor (every state)', () => {
  const end = new Date(NOW + 10 * DAY_MS);
  it.each([
    ['creating', 'free'],
    ['created', 'free'],
    ['authenticated', 'free'],
    ['active', 'team'],
    ['pending', 'team'],
    ['halted', 'team'],
    ['paused', 'team'],
    ['cancelled', 'team'],
    ['completed', 'team'],
    ['expired', 'free'],
  ] as const)('%s → %s while the period runs', (status, plan) => {
    expect(billingPlanFor(sub({ status, currentEnd: end }), NOW)).toBe(plan);
  });

  it('after the paid period: cancelled/completed/paused fall to Free; failed ones after grace', () => {
    const later = end.getTime() + 1;
    for (const status of ['cancelled', 'completed', 'paused'] as const) expect(billingPlanFor(sub({ status, currentEnd: end }), later)).toBe('free');
    const grace = new Date(end.getTime() + 7 * DAY_MS);
    expect(billingPlanFor(sub({ status: 'pending', currentEnd: end, graceUntil: grace }), later)).toBe('team');
    expect(billingPlanFor(sub({ status: 'halted', currentEnd: end, graceUntil: grace }), grace.getTime())).toBe('free');
    expect(billingPlanFor(sub({ status: 'active', currentEnd: end }), later + 100 * DAY_MS)).toBe('team'); // reconcile re-syncs stale actives
    expect(billingPlanFor(null, NOW)).toBe('free');
  });

  it('every status is covered', () => {
    for (const status of SUBSCRIPTION_STATUSES) expect(['free', 'team']).toContain(billingPlanFor(sub({ status }), NOW));
  });

  it('decidingSubscription prefers the live one, else the newest', () => {
    const old = sub({ id: 'old', status: 'cancelled', createdAt: new Date(NOW - 10) });
    const newer = sub({ id: 'newer', status: 'expired', createdAt: new Date(NOW) });
    const live = sub({ id: 'live', status: 'created', createdAt: new Date(NOW - 100) });
    expect(decidingSubscription([old, newer, live])?.id).toBe('live');
    expect(decidingSubscription([old, newer])?.id).toBe('newer');
    expect(decidingSubscription([])).toBeNull();
  });
});

describe('reduceEvent', () => {
  const end = NOW + 30 * DAY_MS;

  it('applies a newer event and records the period', () => {
    const r = reduceEvent(sub(), ev('active', NOW, { end }), intervalOf);
    expect(r.applied).toBe(true);
    expect(r.next).toMatchObject({ status: 'active', currentEnd: new Date(sec(end) * 1000), lastEventAt: new Date(NOW) });
    expect(r.audit.map((a) => a.action)).toEqual(['billing.subscription_active']);
  });

  it('ignores an older event but still moves the period forward', () => {
    const current = sub({ status: 'active', lastEventAt: new Date(NOW), currentEnd: new Date(end) });
    const r = reduceEvent(current, ev('authenticated', NOW - 1000, { end: end + 30 * DAY_MS }), intervalOf);
    expect(r.applied).toBe(false);
    expect(r.next.status).toBe('active');
    expect(r.next.currentEnd?.getTime()).toBe(sec(end + 30 * DAY_MS) * 1000);
    expect(reduceEvent(current, ev('active', NOW + 1, { end: end - DAY_MS }), intervalOf).next.currentEnd).toEqual(new Date(end));
  });

  it('same second: later lifecycle states win, earlier ones do not', () => {
    const current = sub({ status: 'active', lastEventAt: new Date(NOW) });
    expect(reduceEvent(current, ev('authenticated', NOW), intervalOf).applied).toBe(false);
    expect(reduceEvent(current, ev('active', NOW), intervalOf).applied).toBe(true);
    expect(reduceEvent(current, ev('halted', NOW), intervalOf).applied).toBe(true);
  });

  it('terminal states are never left', () => {
    for (const status of ['cancelled', 'completed', 'expired'] as const) {
      const r = reduceEvent(sub({ status, lastEventAt: new Date(NOW) }), ev('active', NOW + DAY_MS), intervalOf);
      expect(r.applied).toBe(false);
      expect(r.next.status).toBe(status);
    }
  });

  it('an unknown status is not applied', () => {
    expect(reduceEvent(sub(), ev('mystery', NOW), intervalOf)).toMatchObject({ applied: false, next: { status: 'created' } });
  });

  it('the first failure starts a 7-day grace once; recovery clears it', () => {
    const active = sub({ status: 'active', lastEventAt: new Date(NOW - 1000) });
    const failed = reduceEvent(active, ev('pending', NOW), intervalOf);
    expect(failed).toMatchObject({ graceStarted: true, next: { status: 'pending', graceUntil: new Date(NOW + 7 * DAY_MS) } });
    expect(failed.audit.map((a) => a.action)).toEqual(['billing.payment_failed', 'billing.subscription_pending']);
    const halted = reduceEvent(failed.next, ev('halted', NOW + DAY_MS), intervalOf);
    expect(halted).toMatchObject({ graceStarted: false, next: { graceUntil: new Date(NOW + 7 * DAY_MS) } });
    const recovered = reduceEvent({ ...halted.next, graceNotifiedAt: new Date(NOW) }, ev('active', NOW + 2 * DAY_MS), intervalOf);
    expect(recovered.next).toMatchObject({ graceUntil: null, graceNotifiedAt: null });
    expect(recovered.audit.map((a) => a.action)).toContain('billing.payment_recovered');
  });

  it('a plan change (at the cycle) switches the interval and clears the pending one', () => {
    const current = sub({ status: 'active', pendingInterval: 'yearly', lastEventAt: new Date(NOW - 1) });
    const r = reduceEvent(current, ev('active', NOW, { plan: 'plan_y' }), intervalOf);
    expect(r.next).toMatchObject({ interval: 'yearly', razorpayPlanId: 'plan_y', pendingInterval: null });
    expect(r.audit[0]).toEqual({ action: 'billing.interval_changed', metadata: { from: 'monthly', to: 'yearly' } });
    // An unknown plan id is not trusted to change the interval.
    expect(reduceEvent(current, ev('active', NOW, { plan: 'plan_other' }), intervalOf).next.interval).toBe('monthly');
  });

  it('ending: records ended_at and drops a pending change', () => {
    const r = reduceEvent(sub({ status: 'active', pendingInterval: 'yearly' }), ev('cancelled', NOW, { endedAt: NOW - 5000 }), intervalOf);
    expect(r.next).toMatchObject({ status: 'cancelled', pendingInterval: null, endedAt: new Date(sec(NOW - 5000) * 1000) });
  });

  it('payments: captured, failed and refunded are recorded in paise; others are not', () => {
    const pay = (status: string) => ({ id: 'pay_1', amount: 149_900, currency: 'INR', status, invoice_id: 'inv_1', method: 'card', created_at: sec(NOW) });
    const r = reduceEvent(sub(), ev('active', NOW, { end, payment: pay('captured') }), intervalOf);
    expect(r.payment).toMatchObject({ razorpayPaymentId: 'pay_1', amountPaise: 149_900, status: 'captured', interval: 'monthly', paidAt: new Date(sec(NOW) * 1000) });
    expect(r.audit.map((a) => a.action)).toContain('billing.charged');
    expect(reduceEvent(sub(), ev('active', NOW, { payment: pay('failed') }), intervalOf).payment?.status).toBe('failed');
    expect(reduceEvent(sub(), ev('active', NOW, { payment: pay('authorized') }), intervalOf).payment).toBeNull();
  });

  it('invoice numbers are sequential per year', () => {
    expect(invoiceNumber(2026, 1)).toBe('TG-2026-000001');
    expect(invoiceNumber(2027, 123_456)).toBe('TG-2027-123456');
  });
});

// ------------------------------------------------------------------ webhooks

describe('webhook signature', () => {
  const body = Buffer.from('{"entity":"event"}');
  const secret = 'whsec-test-1234';
  const sig = webhookSignature(body, secret);

  it('accepts the exact HMAC-SHA256 hex of the raw body (any hex case)', () => {
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
    expect(verifyWebhookSignature(body, sig.toUpperCase(), secret)).toBe(true);
  });

  it('rejects anything else without throwing', () => {
    for (const bad of [undefined, '', 'zz', sig.slice(1), `${sig}00`, sig.replace(/.$/, sig.endsWith('0') ? '1' : '0'), webhookSignature(body, 'other-secret'), 'g'.repeat(64)]) {
      expect(verifyWebhookSignature(body, bad, secret)).toBe(false);
    }
    expect(verifyWebhookSignature(Buffer.from('{"entity":"event"} '), sig, secret)).toBe(false);
  });
});

describe('parseWebhook', () => {
  const entity = { id: 'sub_1', plan_id: 'plan_m', status: 'active', current_start: 1, current_end: 2, ended_at: null, notes: [] };
  it('parses subscription events (notes may be [] when empty)', () => {
    const parsed = parseWebhook({ entity: 'event', event: 'subscription.activated', created_at: 1_765_000_000, payload: { subscription: { entity } } }, 'evt_1');
    expect(parsed).toMatchObject({ kind: 'subscription', event: { id: 'evt_1', type: 'subscription.activated', eventAt: new Date(1_765_000_000_000), subscription: { id: 'sub_1', notes: {} }, payment: null } });
  });

  it('keeps only string notes', () => {
    const parsed = parseWebhook({ entity: 'event', event: 'subscription.activated', created_at: 1, payload: { subscription: { entity: { ...entity, notes: { tenant_id: 't', n: 5 } } } } }, 'e');
    expect(parsed?.kind === 'subscription' && parsed.event.subscription.notes).toEqual({ tenant_id: 't' });
  });

  it('acknowledges other events without reading them', () => {
    expect(parseWebhook({ entity: 'event', event: 'payment.captured', created_at: 1, payload: { anything: true } }, 'e')).toEqual({ kind: 'ignored', type: 'payment.captured' });
  });

  it('null for bodies that are not events', () => {
    for (const body of [null, [], 'x', {}, { entity: 'event', event: 'subscription.activated', created_at: 1, payload: {} }, { entity: 'event', event: 'subscription.activated', created_at: -1, payload: { subscription: { entity } } }]) {
      expect(parseWebhook(body, 'e')).toBeNull();
    }
  });
});

// ------------------------------------------------------------------ invoices

describe('invoices', () => {
  it('GST breakup in paise always adds up', () => {
    expect(gstBreakup(149_900)).toEqual({ taxablePaise: 127_034, gstPaise: 22_866 });
    for (const amount of [0, 1, 99, 149_900, 1_499_000, 123_457]) {
      const { taxablePaise, gstPaise } = gstBreakup(amount);
      expect(taxablePaise + gstPaise).toBe(amount);
      expect(Number.isInteger(taxablePaise)).toBe(true);
    }
    expect(rupees(149_900)).toBe('1,499.00');
    expect(rupees(5)).toBe('0.05');
    expect(rupees(-150)).toBe('-1.50');
  });

  it('the GST note depends on registration', () => {
    expect(gstNote({ legalName: 'X', address: null, gstin: '29ABCDE1234F1Z5' })).toContain('GSTIN: 29ABCDE1234F1Z5');
    expect(gstNote({ legalName: 'X', address: null, gstin: null })).toContain('not registered under GST');
  });

  const payment: Payment = {
    id: 'p1',
    tenantId: 't',
    subscriptionId: 's',
    razorpayPaymentId: 'pay_1',
    razorpayInvoiceId: null,
    invoiceNumber: 'TG-2026-000007',
    amountPaise: 1_499_000,
    currency: 'INR',
    status: 'captured',
    method: 'card',
    interval: 'yearly',
    periodStart: new Date(NOW),
    periodEnd: new Date(NOW + 365 * DAY_MS),
    paidAt: new Date(NOW),
    createdAt: new Date(NOW),
  };

  it('renders a valid PDF with the amounts', () => {
    const pdf = invoicePdf(payment, { legalName: 'TokenGuard (Pvt)', address: 'Line 1, Line 2', gstin: '29ABCDE1234F1Z5' }, { orgName: 'Acme ₹ Ltd', email: 'o@acme.example' }).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    for (const s of ['TG-2026-000007', '14,990.00', '12,703.39', '2,286.61', 'TokenGuard \\(Pvt\\)', 'Acme ? Ltd']) expect(pdf).toContain(s);
    // xref offsets point at the objects.
    const xref = Number(/startxref\s+(\d+)/.exec(pdf)?.[1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
  });

  it('only captured payments have invoices', () => {
    expect(() => invoicePdf({ ...payment, status: 'failed' }, { legalName: 'X', address: null, gstin: null }, { orgName: 'A', email: null })).toThrow();
    expect(() => invoicePdf({ ...payment, invoiceNumber: null }, { legalName: 'X', address: null, gstin: null }, { orgName: 'A', email: null })).toThrow();
  });

  it('the PDF writer escapes parentheses and backslashes', () => {
    const out = renderPdf([{ text: 'a(b)c\\d', x: 10, y: 10 }]).toString('latin1');
    expect(out).toContain('(a\\(b\\)c\\\\d)');
  });
});

describe('npm run billing:plans', () => {
  const fake = () => {
    const calls: { period: string; amount: number }[] = [];
    return {
      calls,
      createPlan: async (p: { period: 'monthly' | 'yearly'; amount: number }) => {
        calls.push(p);
        return { id: `plan_${p.period}0001`, period: p.period, interval: 1, amount: p.amount, currency: 'INR' };
      },
    };
  };

  it('creates both plans and prints the env lines', async () => {
    const f = fake();
    const r = await billingPlansCommand(f, { keyId: 'rzp_test_abcdef', monthlyPaise: 149_900, yearlyPaise: 1_499_000, argv: [] });
    expect(r.exitCode).toBe(0);
    expect(f.calls).toEqual([expect.objectContaining({ period: 'monthly', amount: 149_900 }), expect.objectContaining({ period: 'yearly', amount: 1_499_000 })]);
    expect(r.message).toContain('RAZORPAY_PLAN_TEAM_MONTHLY=plan_monthly0001');
    expect(r.message).toContain('RAZORPAY_PLAN_TEAM_YEARLY=plan_yearly0001');
  });

  it('refuses live keys without --live', async () => {
    const f = fake();
    expect(await billingPlansCommand(f, { keyId: 'rzp_live_abcdef', monthlyPaise: 1, yearlyPaise: 2, argv: [] })).toMatchObject({ exitCode: 2 });
    expect(f.calls).toEqual([]);
    expect((await billingPlansCommand(f, { keyId: 'rzp_live_abcdef', monthlyPaise: 100, yearlyPaise: 200, argv: ['--live'] })).message).toContain('LIVE');
  });
});
