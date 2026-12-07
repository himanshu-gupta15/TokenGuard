/**
 * In-memory BillingStore over MemoryStore (tenants) and MemoryAccountsStore (audit log). Each
 * method does all its work synchronously after its checks, so it is atomic like a transaction.
 */
import { randomUUID } from 'node:crypto';
import type { MemoryAccountsStore } from '../accounts/memoryStore.js';
import type { AuditActor, AuditRecord } from '../accounts/store.js';
import type { MemoryStore } from '../db/memoryStore.js';
import type { Tenant } from '../db/store.js';
import { CHECKOUT_CREATING_MS, CHECKOUT_REUSE_MS, type BillingInterval } from './plans.js';
import { recomputePlan, type BillingStore, type CheckoutStart, type PlanChange, type ReconcileResult, type WebhookResult } from './store.js';
import { decidingSubscription, invoiceNumber, PAID_STATUSES, TERMINAL_STATUSES, type BillingEventInput, type Payment, type Reduction, type Subscription } from './subscription.js';

export class MemoryBillingStore implements BillingStore {
  readonly subscriptions: Subscription[] = [];
  readonly payments: Payment[] = [];
  readonly events = new Map<string, { type: string; outcome: string; tenantId: string | null }>();
  private readonly invoiceCounters = new Map<number, number>();

  constructor(
    private readonly store: MemoryStore,
    private readonly accounts: MemoryAccountsStore,
  ) {}

  private check(): void {
    if (this.store.failing) throw new Error('connect ECONNREFUSED (memory store failing)');
  }

  private auditNow(actor: AuditActor, tenantId: string, action: string, targetId: string, metadata: Record<string, string | number | boolean | null>): void {
    const row: AuditRecord = {
      id: randomUUID(),
      actorType: actor.type,
      actorUserId: actor.type === 'user' ? actor.userId : null,
      tenantId,
      action,
      targetType: 'subscription',
      targetId,
      ip: null,
      metadata,
      createdAt: new Date(),
    };
    this.accounts.auditLog.push(row);
  }

  private tenantSubs(tenantId: string): Subscription[] {
    return this.subscriptions.filter((s) => s.tenantId === tenantId);
  }

  private live(tenantId: string): Subscription | undefined {
    return this.tenantSubs(tenantId).find((s) => !TERMINAL_STATUSES.has(s.status));
  }

  /** Recomputes and stores the org's billing plan; audits a change in the plan in force. */
  private applyPlan(tenant: Tenant, actor: AuditActor, now: number): PlanChange | null {
    const { fields, change } = recomputePlan(tenant, decidingSubscription(this.tenantSubs(tenant.id)), now);
    Object.assign(tenant, fields);
    if (change) this.auditNow(actor, tenant.id, 'billing.plan_change', tenant.id, { from: change.before, to: change.after, retention_keep_until: change.retentionKeepUntil?.toISOString() ?? null });
    return change;
  }

  async beginCheckout(input: { tenantId: string; interval: BillingInterval; planId: string; userId: string; now: number }): Promise<CheckoutStart> {
    this.check();
    const tenant = this.store.tenants.get(input.tenantId);
    if (!tenant || tenant.deletedAt) throw new Error('tenant not found');
    let replaced: Subscription | null = null;
    const live = this.live(input.tenantId);
    if (live) {
      const age = input.now - live.createdAt.getTime();
      if (PAID_STATUSES.has(live.status)) return { kind: 'subscribed', subscription: { ...live } };
      if (live.status === 'creating') {
        if (age < CHECKOUT_CREATING_MS) return { kind: 'busy' };
        this.subscriptions.splice(this.subscriptions.indexOf(live), 1);
      } else if (live.status === 'created') {
        if (live.interval === input.interval && age < CHECKOUT_REUSE_MS) return { kind: 'reuse', subscription: { ...live } };
        live.status = 'expired';
        live.endedAt = new Date(input.now);
        live.updatedAt = new Date(input.now);
        replaced = { ...live };
      }
    }
    const sub: Subscription = {
      id: randomUUID(),
      tenantId: input.tenantId,
      razorpaySubscriptionId: null,
      razorpayPlanId: input.planId,
      interval: input.interval,
      status: 'creating',
      currentStart: null,
      currentEnd: null,
      cancelAtPeriodEnd: false,
      pendingInterval: null,
      graceUntil: null,
      graceNotifiedAt: null,
      lastEventAt: null,
      endedAt: null,
      createdById: input.userId,
      createdAt: new Date(input.now),
      updatedAt: new Date(input.now),
    };
    this.subscriptions.push(sub);
    return { kind: 'started', subscription: { ...sub }, replaced };
  }

  async completeCheckout(subscriptionId: string, razorpaySubscriptionId: string): Promise<Subscription> {
    this.check();
    const sub = this.subscriptions.find((s) => s.id === subscriptionId);
    // A webhook can link the row first (it matches the org's "creating" row): that is fine.
    if (sub && sub.razorpaySubscriptionId === razorpaySubscriptionId) return { ...sub };
    if (!sub || sub.status !== 'creating') throw new Error('checkout not found');
    if (this.subscriptions.some((s) => s.razorpaySubscriptionId === razorpaySubscriptionId)) throw new Error('razorpay subscription already stored');
    sub.razorpaySubscriptionId = razorpaySubscriptionId;
    sub.status = 'created';
    sub.updatedAt = new Date();
    this.auditNow(sub.createdById ? { type: 'user', userId: sub.createdById } : { type: 'system' }, sub.tenantId, 'billing.checkout_start', sub.id, { interval: sub.interval });
    return { ...sub };
  }

  async abortCheckout(subscriptionId: string): Promise<void> {
    this.check();
    const i = this.subscriptions.findIndex((s) => s.id === subscriptionId && s.status === 'creating');
    if (i >= 0) this.subscriptions.splice(i, 1);
  }

  async currentSubscription(tenantId: string): Promise<Subscription | null> {
    this.check();
    const sub = decidingSubscription(this.tenantSubs(tenantId));
    return sub ? { ...sub } : null;
  }

  async listPayments(tenantId: string, limit: number): Promise<Payment[]> {
    this.check();
    return this.payments
      .filter((p) => p.tenantId === tenantId)
      .sort((a, b) => b.paidAt.getTime() - a.paidAt.getTime())
      .slice(0, limit)
      .map((p) => ({ ...p }));
  }

  async getPayment(tenantId: string, paymentId: string): Promise<Payment | null> {
    this.check();
    const p = this.payments.find((x) => x.id === paymentId && x.tenantId === tenantId);
    return p ? { ...p } : null;
  }

  async applyWebhook(input: { event: BillingEventInput; reduce: (current: Subscription, event: BillingEventInput) => Reduction; now: number }): Promise<WebhookResult> {
    this.check();
    const { event } = input;
    if (this.events.has(event.id)) return { outcome: 'duplicate', tenantId: null, subscription: null, reduction: null, planChange: null };
    let sub = this.subscriptions.find((s) => s.razorpaySubscriptionId === event.subscription.id);
    if (!sub) {
      // The webhook can only beat completeCheckout by a moment; match the org's "creating" row.
      const hint = event.subscription.notes.tenant_id;
      const creating = hint ? this.tenantSubs(hint).find((s) => s.status === 'creating' && s.razorpayPlanId === event.subscription.plan_id) : undefined;
      if (creating) {
        creating.razorpaySubscriptionId = event.subscription.id;
        creating.status = 'created';
        sub = creating;
      }
    }
    const tenant = sub ? this.store.tenants.get(sub.tenantId) : undefined;
    if (!sub || !tenant) {
      this.events.set(event.id, { type: event.type, outcome: 'unknown_subscription', tenantId: null });
      return { outcome: 'unknown_subscription', tenantId: null, subscription: null, reduction: null, planChange: null };
    }
    const reduction = input.reduce({ ...sub }, event);
    const actor: AuditActor = { type: 'system' };
    if (reduction.payment && !this.payments.some((p) => p.razorpayPaymentId === reduction.payment?.razorpayPaymentId)) {
      let number: string | null = null;
      if (reduction.payment.status === 'captured') {
        const year = reduction.payment.paidAt.getUTCFullYear();
        const seq = (this.invoiceCounters.get(year) ?? 0) + 1;
        this.invoiceCounters.set(year, seq);
        number = invoiceNumber(year, seq);
      }
      this.payments.push({ ...reduction.payment, id: randomUUID(), tenantId: sub.tenantId, subscriptionId: sub.id, invoiceNumber: number, createdAt: new Date(input.now) });
    } else if (reduction.payment) {
      // Already recorded (the same payment arrived in another event): do not audit it twice.
      reduction.audit = reduction.audit.filter((a) => !a.action.startsWith('billing.charged') && !a.action.startsWith('billing.payment_captured'));
    }
    Object.assign(sub, reduction.next, { updatedAt: new Date(input.now) });
    for (const a of reduction.audit) this.auditNow(actor, sub.tenantId, a.action, sub.id, a.metadata);
    const planChange = this.applyPlan(tenant, actor, input.now);
    const outcome = reduction.applied ? 'applied' : 'stale';
    this.events.set(event.id, { type: event.type, outcome, tenantId: sub.tenantId });
    return { outcome, tenantId: sub.tenantId, subscription: { ...sub }, reduction, planChange };
  }

  async markCancelAtPeriodEnd(tenantId: string, subscriptionId: string, actor: AuditActor, now: number): Promise<Subscription | null> {
    this.check();
    const sub = this.live(tenantId);
    if (!sub || sub.id !== subscriptionId) return null;
    sub.cancelAtPeriodEnd = true;
    sub.pendingInterval = null;
    sub.updatedAt = new Date(now);
    this.auditNow(actor, tenantId, 'billing.cancel_scheduled', sub.id, { period_end: sub.currentEnd?.toISOString() ?? null });
    return { ...sub };
  }

  async markCancelledNow(tenantId: string, subscriptionId: string, actor: AuditActor, now: number): Promise<ReconcileResult> {
    this.check();
    const sub = this.live(tenantId);
    const tenant = this.store.tenants.get(tenantId);
    if (!sub || sub.id !== subscriptionId || !tenant) return { subscription: null, planChange: null };
    const from = sub.status;
    sub.status = 'cancelled';
    sub.cancelAtPeriodEnd = true;
    sub.pendingInterval = null;
    sub.endedAt = new Date(now);
    sub.updatedAt = new Date(now);
    this.auditNow(actor, tenantId, 'billing.cancelled_now', sub.id, { from });
    const planChange = this.applyPlan(tenant, actor, now);
    return { subscription: { ...sub }, planChange };
  }

  async setPendingInterval(tenantId: string, subscriptionId: string, interval: BillingInterval | null, actor: AuditActor): Promise<Subscription | null> {
    this.check();
    const sub = this.live(tenantId);
    if (!sub || sub.id !== subscriptionId) return null;
    sub.pendingInterval = interval;
    sub.updatedAt = new Date();
    this.auditNow(actor, tenantId, interval ? 'billing.interval_change_scheduled' : 'billing.interval_change_cancelled', sub.id, { from: sub.interval, to: interval });
    return { ...sub };
  }

  async reconcile(tenantId: string, now: number): Promise<ReconcileResult> {
    this.check();
    const tenant = this.store.tenants.get(tenantId);
    if (!tenant) return { subscription: null, planChange: null };
    const planChange = this.applyPlan(tenant, { type: 'system' }, now);
    const sub = decidingSubscription(this.tenantSubs(tenantId));
    return { subscription: sub ? { ...sub } : null, planChange };
  }

  async tenantsToReconcile(): Promise<string[]> {
    this.check();
    const ids = new Set<string>();
    for (const s of this.subscriptions) if (!TERMINAL_STATUSES.has(s.status)) ids.add(s.tenantId);
    for (const t of this.store.tenants.values()) if (t.billingPlan === 'team') ids.add(t.id);
    return [...ids];
  }

  async claimGraceNotice(subscriptionId: string, now: number): Promise<boolean> {
    this.check();
    const sub = this.subscriptions.find((s) => s.id === subscriptionId);
    if (!sub || sub.graceNotifiedAt !== null || sub.graceUntil === null) return false;
    sub.graceNotifiedAt = new Date(now);
    return true;
  }
}
