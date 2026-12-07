/**
 * Billing: checkout, cancel, monthly↔yearly changes, Razorpay webhooks and the reconcile job.
 *
 * The plan an org gets is decided only by verified webhooks (and by time passing, in reconcile),
 * never by the browser. Side effects that must not block billing (key-cache invalidation,
 * emails) run after the store has committed, and their failures are logged, not thrown.
 */
import { createHash } from 'node:crypto';
import type { AccountsStore, AuditActor } from '../accounts/store.js';
import type { KeyCache } from '../auth/keyCache.js';
import type { Store } from '../db/store.js';
import { ApiError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { Mailer } from '../notify/mailer.js';
import { downgradedEmail, paymentFailedEmail } from '../notify/templates.js';
import { DAY_MS, PLAN_IDS, PLAN_LIMITS, TOTAL_CYCLES, type BillingInterval, type PlanId, type TeamPrices } from './plans.js';
import { parseWebhook, RazorpayError, verifyWebhookSignature, type RazorpayApi } from './razorpay.js';
import type { BillingStore, PlanChange } from './store.js';
import { reduceEvent, TERMINAL_STATUSES, type BillingEventInput, type Subscription } from './subscription.js';

export interface RazorpayPlans {
  monthly: string;
  yearly: string;
}

export interface BillingDeps {
  store: BillingStore;
  tenants: Store;
  accounts: AccountsStore;
  keyCache: KeyCache;
  logger: Logger;
  prices: TeamPrices;
  /** Null = billing not configured (no Razorpay keys): checkout answers 503. */
  razorpay: RazorpayApi | null;
  plans: RazorpayPlans | null;
  webhookSecret: string | null;
  mailer: Mailer | null;
  /** The web app's origin, for links in emails. */
  webOrigin: string;
  /** Called after an org's plan in force changed (e.g. drop cached custom detectors). */
  onPlanChange?: (tenantId: string) => void;
  now?: () => number;
}

const PLAN_CHECK_TTL_MS = 10 * 60_000;
/** An "active" subscription this long past its period end is re-read from Razorpay (lost webhooks). */
const STALE_ACTIVE_MS = DAY_MS;
const RANK: Record<PlanId, number> = { free: 0, team: 1, enterprise: 2 };

export const billingErrors = {
  unavailable: () => new ApiError(503, 'Billing is not available right now. Please try again later.', 'service_unavailable_error', 'billing_unavailable'),
  misconfigured: () => new ApiError(503, 'Billing is temporarily unavailable. Please try again later.', 'service_unavailable_error', 'billing_misconfigured'),
  razorpay: () => new ApiError(502, 'The payment provider did not respond. Please try again.', 'server_error', 'payment_provider_error'),
  subscribed: () => new ApiError(409, 'This organization already has a subscription. Manage it from the billing page.', 'invalid_request_error', 'already_subscribed'),
  busy: () => new ApiError(409, 'A checkout is already being created. Try again in a moment.', 'invalid_request_error', 'checkout_in_progress', null, { 'retry-after': '2' }),
  noSubscription: () => new ApiError(409, 'This organization has no active subscription.', 'invalid_request_error', 'no_subscription'),
  notActive: () => new ApiError(409, 'Only an active subscription can switch between monthly and yearly.', 'invalid_request_error', 'subscription_not_active'),
  cancelled: () => new ApiError(409, 'This subscription is cancelled. It stays active until the end of the paid period.', 'invalid_request_error', 'subscription_cancelled'),
  changeUnavailable: () =>
    new ApiError(409, 'Razorpay cannot change the plan of this subscription (for example, UPI mandates). Cancel it and subscribe again when it ends.', 'invalid_request_error', 'plan_change_unavailable'),
};

export interface CheckoutResult {
  subscription: Subscription;
  keyId: string;
  reused: boolean;
}

export type WebhookResponse = { status: number; body: { status: string } | { error: { message: string; type: string; code: string } } };

export class BillingService {
  private readonly now: () => number;
  private readonly planChecks = new Map<string, { at: number; ok: boolean }>();

  constructor(private readonly deps: BillingDeps) {
    this.now = deps.now ?? Date.now;
  }

  get configured(): boolean {
    return this.deps.razorpay !== null && this.deps.plans !== null && this.deps.webhookSecret !== null;
  }

  get testMode(): boolean {
    return this.deps.razorpay?.keyId.startsWith('rzp_test_') ?? false;
  }

  get keyId(): string | null {
    return this.deps.razorpay?.keyId ?? null;
  }

  intervalOfPlan = (planId: string): BillingInterval | null => {
    if (!this.deps.plans) return null;
    if (planId === this.deps.plans.monthly) return 'monthly';
    if (planId === this.deps.plans.yearly) return 'yearly';
    return null;
  };

  private ready(): { razorpay: RazorpayApi; plans: RazorpayPlans } {
    if (!this.deps.razorpay || !this.deps.plans || !this.deps.webhookSecret) throw billingErrors.unavailable();
    return { razorpay: this.deps.razorpay, plans: this.deps.plans };
  }

  /** The Razorpay plan must charge exactly the configured price (checked, then cached). */
  private async checkPlanPrice(razorpay: RazorpayApi, planId: string, interval: BillingInterval): Promise<void> {
    const cached = this.planChecks.get(planId);
    if (cached && this.now() - cached.at < PLAN_CHECK_TTL_MS) {
      if (!cached.ok) throw billingErrors.misconfigured();
      return;
    }
    let plan;
    try {
      plan = await razorpay.fetchPlan(planId);
    } catch {
      throw billingErrors.razorpay();
    }
    const expected = this.deps.prices[interval];
    const ok = plan.amount === expected && plan.currency === 'INR' && plan.period === interval && plan.interval === 1;
    this.planChecks.set(planId, { at: this.now(), ok });
    if (!ok) {
      this.deps.logger.error({ plan_id: planId, interval, razorpay_amount: plan.amount, configured_amount: expected, period: plan.period }, 'razorpay plan does not match the configured price; checkout refused');
      throw billingErrors.misconfigured();
    }
  }

  async subscribe(tenantId: string, interval: BillingInterval, userId: string): Promise<CheckoutResult> {
    const { razorpay, plans } = this.ready();
    const planId = plans[interval];
    await this.checkPlanPrice(razorpay, planId, interval);
    const start = await this.deps.store.beginCheckout({ tenantId, interval, planId, userId, now: this.now() });
    if (start.kind === 'subscribed') throw billingErrors.subscribed();
    if (start.kind === 'busy') throw billingErrors.busy();
    if (start.kind === 'reuse') return { subscription: start.subscription, keyId: razorpay.keyId, reused: true };
    if (start.replaced?.razorpaySubscriptionId) {
      // An unpaid checkout for the other interval (or an old one): end it at Razorpay too.
      await razorpay.cancelSubscription(start.replaced.razorpaySubscriptionId, false).catch((err: unknown) => {
        this.deps.logger.warn({ error: err instanceof Error ? err.message : String(err), subscription_id: start.replaced?.id }, 'could not cancel a replaced unpaid checkout at razorpay');
      });
    }
    let created;
    try {
      created = await razorpay.createSubscription({ planId, totalCount: TOTAL_CYCLES[interval], notes: { tenant_id: tenantId } });
    } catch (err) {
      await this.deps.store.abortCheckout(start.subscription.id);
      this.deps.logger.warn({ error: err instanceof Error ? err.message : String(err), status: err instanceof RazorpayError ? err.status : null }, 'razorpay subscription create failed');
      throw billingErrors.razorpay();
    }
    const subscription = await this.deps.store.completeCheckout(start.subscription.id, created.id);
    return { subscription, keyId: razorpay.keyId, reused: false };
  }

  async cancel(tenantId: string, actor: AuditActor): Promise<Subscription> {
    const { razorpay } = this.ready();
    const sub = await this.deps.store.currentSubscription(tenantId);
    if (!sub || TERMINAL_STATUSES.has(sub.status) || !sub.razorpaySubscriptionId) {
      if (sub?.status === 'creating') throw billingErrors.busy();
      throw billingErrors.noSubscription();
    }
    if (sub.cancelAtPeriodEnd) return sub;
    const atCycleEnd = sub.status === 'active';
    try {
      await razorpay.cancelSubscription(sub.razorpaySubscriptionId, atCycleEnd);
    } catch (err) {
      this.deps.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'razorpay cancel failed');
      throw billingErrors.razorpay();
    }
    if (atCycleEnd) {
      return (await this.deps.store.markCancelAtPeriodEnd(tenantId, sub.id, actor, this.now())) ?? sub;
    }
    // Not paid, or the payment failed: nothing left to honour, end it now.
    const result = await this.deps.store.markCancelledNow(tenantId, sub.id, actor, this.now());
    if (result.planChange) await this.afterPlanChange(result.planChange);
    return result.subscription ?? sub;
  }

  async changeInterval(tenantId: string, interval: BillingInterval, actor: AuditActor): Promise<Subscription> {
    const { razorpay, plans } = this.ready();
    const sub = await this.deps.store.currentSubscription(tenantId);
    if (!sub || TERMINAL_STATUSES.has(sub.status) || !sub.razorpaySubscriptionId) throw billingErrors.noSubscription();
    if (sub.status !== 'active') throw billingErrors.notActive();
    if (sub.cancelAtPeriodEnd) throw billingErrors.cancelled();
    const rzId = sub.razorpaySubscriptionId;
    const call = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (err) {
        if (err instanceof RazorpayError && err.status >= 400 && err.status < 500) throw billingErrors.changeUnavailable();
        throw billingErrors.razorpay();
      }
    };
    if (interval === sub.interval) {
      if (sub.pendingInterval === null) return sub;
      await call(() => razorpay.cancelScheduledChanges(rzId));
      return (await this.deps.store.setPendingInterval(tenantId, sub.id, null, actor)) ?? sub;
    }
    if (sub.pendingInterval === interval) return sub;
    await this.checkPlanPrice(razorpay, plans[interval], interval);
    await call(() => razorpay.changePlanAtCycleEnd(rzId, plans[interval]));
    return (await this.deps.store.setPendingInterval(tenantId, sub.id, interval, actor)) ?? sub;
  }

  /** POST /api/billing/razorpay/webhook. `raw` is the exact request body. */
  async handleWebhook(raw: Buffer | undefined, signature: string | undefined, eventIdHeader: string | undefined): Promise<WebhookResponse> {
    const secret = this.deps.webhookSecret;
    if (!secret) return { status: 404, body: { error: { message: 'Not found.', type: 'invalid_request_error', code: 'not_found' } } };
    if (!raw || !verifyWebhookSignature(raw, signature, secret)) {
      return { status: 400, body: { error: { message: 'Invalid webhook signature.', type: 'invalid_request_error', code: 'invalid_signature' } } };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      return { status: 400, body: { error: { message: 'Invalid webhook payload.', type: 'invalid_request_error', code: 'invalid_payload' } } };
    }
    // Razorpay sends a unique id per event; without one, the body's hash still dedupes resends.
    const eventId = typeof eventIdHeader === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(eventIdHeader) ? eventIdHeader : `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    const parsed = parseWebhook(json, eventId);
    if (!parsed) return { status: 400, body: { error: { message: 'Invalid webhook payload.', type: 'invalid_request_error', code: 'invalid_payload' } } };
    if (parsed.kind === 'ignored') return { status: 200, body: { status: 'ignored' } };
    const outcome = await this.apply(parsed.event);
    return { status: 200, body: { status: outcome } };
  }

  private async apply(event: BillingEventInput): Promise<string> {
    const result = await this.deps.store.applyWebhook({ event, reduce: (current, e) => reduceEvent(current, e, this.intervalOfPlan), now: this.now() });
    this.deps.logger.info({ event_type: event.type, outcome: result.outcome, tenant_id: result.tenantId }, 'razorpay webhook processed');
    if (result.planChange) await this.afterPlanChange(result.planChange);
    else if (result.tenantId) await this.invalidate(result.tenantId);
    if (result.reduction?.graceStarted && result.subscription && result.tenantId) await this.notifyGrace(result.tenantId, result.subscription);
    return result.outcome;
  }

  /** Hourly: plan changes due to time passing, and re-reading subscriptions whose events were lost. */
  async reconcileAll(): Promise<{ checked: number; changed: number }> {
    let changed = 0;
    const ids = await this.deps.store.tenantsToReconcile();
    for (const tenantId of ids) {
      try {
        const { subscription, planChange } = await this.deps.store.reconcile(tenantId, this.now());
        if (planChange) {
          changed++;
          await this.afterPlanChange(planChange);
        }
        if (subscription?.graceUntil && !subscription.graceNotifiedAt) await this.notifyGrace(tenantId, subscription);
        if (subscription && this.isStaleActive(subscription)) await this.sync(subscription);
      } catch (err) {
        this.deps.logger.error({ error: err instanceof Error ? err.message : String(err), tenant_id: tenantId }, 'billing reconcile failed for an organization');
      }
    }
    return { checked: ids.length, changed };
  }

  private isStaleActive(sub: Subscription): boolean {
    return sub.status === 'active' && sub.currentEnd !== null && this.now() - sub.currentEnd.getTime() > STALE_ACTIVE_MS && sub.razorpaySubscriptionId !== null;
  }

  /** Applies Razorpay's current view of a subscription as an event (missed webhooks). */
  private async sync(sub: Subscription): Promise<void> {
    if (!this.deps.razorpay || !sub.razorpaySubscriptionId) return;
    const live = await this.deps.razorpay.fetchSubscription(sub.razorpaySubscriptionId);
    const e = live.entity;
    await this.apply({
      id: `sync:${sub.id}:${e.status}:${e.current_end ?? 0}`,
      type: 'subscription.sync',
      eventAt: new Date(this.now()),
      subscription: { id: e.id, plan_id: e.plan_id, status: e.status, current_start: e.current_start, current_end: e.current_end, ended_at: e.ended_at, notes: e.notes },
      payment: null,
    });
  }

  private async invalidate(tenantId: string): Promise<void> {
    await this.deps.keyCache.invalidateTenant(tenantId).catch((err: unknown) => {
      this.deps.logger.warn({ error: err instanceof Error ? err.message : String(err), tenant_id: tenantId }, 'key cache invalidation failed after a plan change');
    });
    this.deps.onPlanChange?.(tenantId);
  }

  private async ownerEmails(tenantId: string): Promise<string[]> {
    const members = await this.deps.accounts.listMembers(tenantId);
    return members.filter((m) => m.role === 'OWNER').map((m) => m.user.email);
  }

  private billingUrl(tenantId: string) {
    return `${this.deps.webOrigin}/app/${tenantId}/billing`;
  }

  private async send(tenantId: string, build: (to: string, orgName: string) => Parameters<Mailer['send']>[0]): Promise<void> {
    const mailer = this.deps.mailer;
    if (!mailer) return;
    try {
      const tenant = await this.deps.tenants.getTenant(tenantId);
      if (!tenant || tenant.deletedAt) return;
      for (const to of await this.ownerEmails(tenantId)) {
        const message = build(to, tenant.name);
        await mailer.send(message).catch((err: unknown) => {
          this.deps.logger.warn({ error: err instanceof Error ? err.message : String(err), tag: message.tag, tenant_id: tenantId }, 'billing email failed');
        });
      }
    } catch (err) {
      this.deps.logger.warn({ error: err instanceof Error ? err.message : String(err), tenant_id: tenantId }, 'billing email skipped');
    }
  }

  private async notifyGrace(tenantId: string, sub: Subscription): Promise<void> {
    if (!sub.graceUntil || !(await this.deps.store.claimGraceNotice(sub.id, this.now()))) return;
    const graceUntil = sub.graceUntil;
    await this.send(tenantId, (to, orgName) => paymentFailedEmail(to, { orgName, graceUntil, billingUrl: this.billingUrl(tenantId) }));
  }

  private async afterPlanChange(change: PlanChange): Promise<void> {
    await this.invalidate(change.tenantId);
    this.deps.logger.info({ tenant_id: change.tenantId, from: change.before, to: change.after }, 'plan changed');
    if (RANK[change.after] < RANK[change.before]) {
      const retentionStartsAt = change.retentionKeepUntil;
      await this.send(change.tenantId, (to, orgName) =>
        downgradedEmail(to, { orgName, from: change.before, to: change.after, retentionDays: PLAN_LIMITS[change.after].retentionDays, retentionStartsAt, billingUrl: this.billingUrl(change.tenantId) }),
      );
    }
  }
}

export const isPlanId = (v: string): v is PlanId => (PLAN_IDS as readonly string[]).includes(v);
