/**
 * Plans and billing routes (Phase 11), added to the accounts routers:
 *
 *   GET  /api/plans                                  public: plans, prices, limits
 *   POST /api/billing/razorpay/webhook               Razorpay (signature on the raw body)
 *   GET  /api/app/orgs/:orgId/plan                   any member: plan, limits, banners
 *   GET  /api/app/orgs/:orgId/billing                owner: subscription, payments
 *   POST /api/app/orgs/:orgId/billing/subscribe      owner: start (or resume) a checkout
 *   POST /api/app/orgs/:orgId/billing/interval       owner: monthly <-> yearly at the next cycle
 *   POST /api/app/orgs/:orgId/billing/cancel         owner: cancel at the end of the period
 *   GET  /api/app/orgs/:orgId/billing/invoices/:paymentId owner: invoice PDF
 *   PATCH /api/super/orgs/:orgId/plan                super admin: Enterprise / manual plan
 */
import type { Request } from 'express';
import { z } from 'zod';
import { getAccount } from '../accounts/session.js';
import type { AccountsStore } from '../accounts/store.js';
import type { KeyCache } from '../auth/keyCache.js';
import { invoicePdf, type Seller } from '../billing/invoice.js';
import { BILLING_INTERVALS, effectivePlan, limitsOf, PLAN_IDS, plansJson, retentionDaysOf, type TeamPrices } from '../billing/plans.js';
import type { BillingService } from '../billing/service.js';
import type { BillingStore } from '../billing/store.js';
import { billingPlanFor, type Payment, type Subscription } from '../billing/subscription.js';
import type { Store } from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import type { Logger } from '../logger.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import type { AccountsKit } from './accounts.js';
import { parse } from './admin.js';

export interface BillingRouteDeps {
  service: BillingService;
  billing: BillingStore;
  accounts: AccountsStore;
  store: Store;
  keyCache: KeyCache;
  prices: TeamPrices;
  seller: Seller;
  logger: Logger;
  /** Called when a super admin changes a plan (drop cached custom detectors). */
  onPlanChange?: (tenantId: string) => void;
}

const intervalBody = z.object({ interval: z.enum(BILLING_INTERVALS) });
const iso = (d: Date | null) => d?.toISOString() ?? null;

export const subscriptionJson = (s: Subscription | null, now: number) =>
  s
    ? {
        id: s.id,
        status: s.status,
        interval: s.interval,
        pending_interval: s.pendingInterval,
        cancel_at_period_end: s.cancelAtPeriodEnd,
        current_period_start: iso(s.currentStart),
        current_period_end: iso(s.currentEnd),
        // The next charge: only for a live, paid subscription that is not being cancelled.
        renews_at: s.status === 'active' && !s.cancelAtPeriodEnd ? iso(s.currentEnd) : null,
        grace_until: s.graceUntil && billingPlanFor(s, now) === 'team' ? iso(s.graceUntil) : null,
        razorpay_subscription_id: s.razorpaySubscriptionId,
      }
    : null;

const paymentJson = (orgId: string) => (p: Payment) => ({
  id: p.id,
  status: p.status,
  amount_paise: p.amountPaise,
  currency: p.currency,
  interval: p.interval,
  method: p.method,
  paid_at: p.paidAt.toISOString(),
  period_start: iso(p.periodStart),
  period_end: iso(p.periodEnd),
  invoice_number: p.invoiceNumber,
  invoice_url: p.status === 'captured' && p.invoiceNumber ? `/api/app/orgs/${orgId}/billing/invoices/${p.id}` : null,
});

export function billingRoutes(deps: BillingRouteDeps) {
  return (kit: AccountsKit): void => {
    const { pub, app, sup, orgPath: o, org, need } = kit;
    const actor = (req: Request) => ({ type: 'user' as const, userId: getAccount(req).user.id });

    pub.get('/api/plans', (_req, res) => {
      res.set('cache-control', 'public, max-age=60').json(plansJson(deps.prices, deps.service.configured));
    });

    pub.post(
      '/api/billing/razorpay/webhook',
      asyncHandler(async (req, res) => {
        const sig = req.headers['x-razorpay-signature'];
        const id = req.headers['x-razorpay-event-id'];
        const result = await deps.service.handleWebhook(req.rawBody, typeof sig === 'string' ? sig : undefined, typeof id === 'string' ? id : undefined);
        res.status(result.status).json(result.body);
      }),
    );

    // What every member sees: the plan in force, its limits, and anything that needs attention.
    app.get(
      `${o}/plan`,
      asyncHandler(async (req, res) => {
        const m = org(req);
        const now = kit.now();
        const [members, invites, sub] = await Promise.all([
          deps.accounts.listMembers(m.tenantId),
          deps.accounts.listPendingInvites(m.tenantId, new Date(now)),
          deps.billing.currentSubscription(m.tenantId),
        ]);
        const limits = limitsOf(m.org);
        const s = subscriptionJson(sub, now);
        res.set('cache-control', 'no-store').json({
          plan: effectivePlan(m.org),
          billing_plan: m.org.billingPlan,
          plan_override: m.org.planOverride,
          limits: {
            max_members: limits.maxMembers,
            retention_days: limits.retentionDays,
            custom_pii_detectors: limits.customPiiDetectors,
            sso: limits.sso,
            email_support: limits.emailSupport,
          },
          usage: { members: members.length, pending_invites: invites.length },
          over_member_limit: limits.maxMembers !== null && members.length > limits.maxMembers,
          at_member_limit: limits.maxMembers !== null && members.length + invites.length >= limits.maxMembers,
          retention: { days: retentionDaysOf(m.org, now), keep_until: m.org.retentionKeepUntil && m.org.retentionKeepUntil.getTime() > now ? iso(m.org.retentionKeepUntil) : null },
          grace_until: s?.grace_until ?? null,
          cancel_at_period_end: s?.cancel_at_period_end ?? false,
          current_period_end: s?.current_period_end ?? null,
        });
      }),
    );

    app.get(
      `${o}/billing`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const m = org(req);
        const [sub, payments] = await Promise.all([deps.billing.currentSubscription(m.tenantId), deps.billing.listPayments(m.tenantId, 100)]);
        res.set('cache-control', 'no-store').json({
          plan: effectivePlan(m.org),
          plan_override: m.org.planOverride,
          configured: deps.service.configured,
          test_mode: deps.service.testMode,
          razorpay_key_id: deps.service.keyId,
          prices: { currency: 'INR', monthly_paise: deps.prices.monthly, yearly_paise: deps.prices.yearly },
          subscription: subscriptionJson(sub, kit.now()),
          payments: payments.map(paymentJson(m.tenantId)),
        });
      }),
    );

    app.post(
      `${o}/billing/subscribe`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const body = parse(intervalBody, req.body);
        await kit.requireVerified(req);
        const m = org(req);
        if (m.org.status !== 'active') throw new ApiError(403, 'This organization is disabled.', 'permission_error', 'account_disabled');
        if (m.org.planOverride === 'enterprise') throw new ApiError(409, 'This organization is on an Enterprise plan; billing is handled by contract.', 'invalid_request_error', 'enterprise_plan');
        await kit.limit(`billing:subscribe:${m.tenantId}`, 10, 60_000);
        const result = await deps.service.subscribe(m.tenantId, body.interval, getAccount(req).user.id);
        res.status(result.reused ? 200 : 201).json({
          subscription: subscriptionJson(result.subscription, kit.now()),
          checkout: { key_id: result.keyId, subscription_id: result.subscription.razorpaySubscriptionId, name: 'TokenGuard', description: `Team plan (${body.interval})` },
          reused: result.reused,
        });
      }),
    );

    app.post(
      `${o}/billing/interval`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const body = parse(intervalBody, req.body);
        const sub = await deps.service.changeInterval(org(req).tenantId, body.interval, actor(req));
        res.json({ subscription: subscriptionJson(sub, kit.now()) });
      }),
    );

    app.post(
      `${o}/billing/cancel`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const sub = await deps.service.cancel(org(req).tenantId, actor(req));
        res.json({ subscription: subscriptionJson(sub, kit.now()) });
      }),
    );

    app.get(
      `${o}/billing/invoices/:paymentId`,
      asyncHandler(async (req, res) => {
        need(req, 'OWNER');
        const m = org(req);
        const payment = await deps.billing.getPayment(m.tenantId, req.params.paymentId ?? '');
        if (!payment || payment.status !== 'captured' || !payment.invoiceNumber) throw errors.notFound('Invoice not found.', 'invoice_not_found');
        const pdf = invoicePdf(payment, deps.seller, { orgName: m.org.name, email: getAccount(req).user.email });
        res
          .status(200)
          .set({
            'content-type': 'application/pdf',
            'content-disposition': `attachment; filename="${payment.invoiceNumber}.pdf"`,
            'cache-control': 'private, no-store',
          })
          .send(pdf);
      }),
    );

    sup.patch(
      '/api/super/orgs/:orgId/plan',
      asyncHandler(async (req, res) => {
        const body = parse(z.object({ plan: z.enum(PLAN_IDS).nullable() }), req.body);
        const tenant = await deps.store.getTenant(req.params.orgId ?? '');
        if (!tenant || tenant.deletedAt) throw errors.notFound('Organization not found.', 'org_not_found');
        const updated = await deps.store.setPlanOverride(tenant.id, body.plan, kit.now());
        if (!updated) throw errors.notFound('Organization not found.', 'org_not_found');
        await deps.keyCache.invalidateTenant(tenant.id).catch(() => undefined);
        deps.onPlanChange?.(tenant.id);
        await kit.audit(req, { tenantId: tenant.id, action: 'billing.plan_override', targetType: 'org', targetId: tenant.id, metadata: { from: tenant.planOverride, to: body.plan, plan: effectivePlan(updated) } });
        res.json({ id: updated.id, plan: effectivePlan(updated), billing_plan: updated.billingPlan, plan_override: updated.planOverride });
      }),
    );
  };
}
