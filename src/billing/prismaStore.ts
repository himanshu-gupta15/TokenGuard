/**
 * Postgres BillingStore. Each method that decides what an org pays for locks the org's Tenant
 * row first (SELECT ... FOR UPDATE), so webhooks, checkouts, cancels and the reconcile job for
 * one org run one at a time. The partial unique index "Subscription_one_live_per_tenant" backs
 * the one-live-subscription rule even if a code path forgot the lock.
 *
 * Webhook idempotency: the event id is inserted with ON CONFLICT DO NOTHING inside the same
 * transaction as its effects. A concurrent duplicate waits on the first insert, then sees the
 * row and changes nothing; if the first transaction fails, the retry is processed normally.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient, Prisma } from '../generated/prisma/client.js';
import type { Payment as PaymentRow, Subscription as SubscriptionRow, Tenant as TenantRow } from '../generated/prisma/client.js';
import type { AuditActor } from '../accounts/store.js';
import { isUuid, toTenant } from '../db/prismaStore.js';
import { CHECKOUT_CREATING_MS, CHECKOUT_REUSE_MS, type BillingInterval } from './plans.js';
import { recomputePlan, type BillingStore, type CheckoutStart, type PlanChange, type ReconcileResult, type WebhookResult } from './store.js';
import { decidingSubscription, invoiceNumber, isStatus, PAID_STATUSES, TERMINAL_STATUSES, type BillingEventInput, type Payment, type Reduction, type Subscription } from './subscription.js';

type Tx = Prisma.TransactionClient;
type Metadata = Record<string, string | number | boolean | null>;

const interval = (v: string): BillingInterval => (v === 'yearly' ? 'yearly' : 'monthly');

const toSubscription = (r: SubscriptionRow): Subscription => ({
  id: r.id,
  tenantId: r.tenantId,
  razorpaySubscriptionId: r.razorpaySubscriptionId,
  razorpayPlanId: r.razorpayPlanId,
  interval: interval(r.interval),
  status: isStatus(r.status) ? r.status : 'expired',
  currentStart: r.currentStart,
  currentEnd: r.currentEnd,
  cancelAtPeriodEnd: r.cancelAtPeriodEnd,
  pendingInterval: r.pendingInterval === null ? null : interval(r.pendingInterval),
  graceUntil: r.graceUntil,
  graceNotifiedAt: r.graceNotifiedAt,
  lastEventAt: r.lastEventAt,
  endedAt: r.endedAt,
  createdById: r.createdById,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const toPayment = (r: PaymentRow): Payment => ({
  id: r.id,
  tenantId: r.tenantId,
  subscriptionId: r.subscriptionId,
  razorpayPaymentId: r.razorpayPaymentId,
  razorpayInvoiceId: r.razorpayInvoiceId,
  invoiceNumber: r.invoiceNumber,
  amountPaise: r.amountPaise,
  currency: r.currency,
  status: r.status === 'captured' || r.status === 'refunded' ? r.status : 'failed',
  method: r.method,
  interval: interval(r.interval),
  periodStart: r.periodStart,
  periodEnd: r.periodEnd,
  paidAt: r.paidAt,
  createdAt: r.createdAt,
});

/** Columns of a Subscription that a reduction may change. */
const subscriptionData = (s: Subscription) => ({
  razorpayPlanId: s.razorpayPlanId,
  interval: s.interval,
  status: s.status,
  currentStart: s.currentStart,
  currentEnd: s.currentEnd,
  cancelAtPeriodEnd: s.cancelAtPeriodEnd,
  pendingInterval: s.pendingInterval,
  graceUntil: s.graceUntil,
  graceNotifiedAt: s.graceNotifiedAt,
  lastEventAt: s.lastEventAt,
  endedAt: s.endedAt,
});

async function lockTenant(tx: Tx, tenantId: string): Promise<TenantRow | null> {
  const rows = await tx.$queryRaw<TenantRow[]>`SELECT * FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
  return rows[0] ?? null;
}

const LIVE = { notIn: [...TERMINAL_STATUSES] };

export class PrismaBillingStore implements BillingStore {
  constructor(private readonly prisma: PrismaClient) {}

  private async audit(tx: Tx, actor: AuditActor, tenantId: string, action: string, targetId: string, metadata: Metadata): Promise<void> {
    await tx.auditLog.create({
      data: { actorType: actor.type, actorUserId: actor.type === 'user' ? actor.userId : null, tenantId, action, targetType: 'subscription', targetId, metadata },
    });
  }

  /** Recomputes the locked org's billing plan; audits a change in the plan in force. */
  private async applyPlan(tx: Tx, tenantRow: TenantRow, actor: AuditActor, now: number): Promise<PlanChange | null> {
    const subs = (await tx.subscription.findMany({ where: { tenantId: tenantRow.id } })).map(toSubscription);
    const { fields, change } = recomputePlan(toTenant(tenantRow), decidingSubscription(subs), now);
    await tx.tenant.update({ where: { id: tenantRow.id }, data: { billingPlan: fields.billingPlan === 'team' ? 'TEAM' : 'FREE', retentionKeepDays: fields.retentionKeepDays, retentionKeepUntil: fields.retentionKeepUntil } });
    if (change) await this.audit(tx, actor, tenantRow.id, 'billing.plan_change', tenantRow.id, { from: change.before, to: change.after, retention_keep_until: change.retentionKeepUntil?.toISOString() ?? null });
    return change;
  }

  async beginCheckout(input: { tenantId: string; interval: BillingInterval; planId: string; userId: string; now: number }): Promise<CheckoutStart> {
    if (!isUuid(input.tenantId)) throw new Error('tenant not found');
    return this.prisma.$transaction(async (tx) => {
      const tenant = await lockTenant(tx, input.tenantId);
      if (!tenant || tenant.deletedAt) throw new Error('tenant not found');
      let replaced: Subscription | null = null;
      const liveRow = await tx.subscription.findFirst({ where: { tenantId: input.tenantId, status: LIVE } });
      if (liveRow) {
        const live = toSubscription(liveRow);
        const age = input.now - live.createdAt.getTime();
        if (PAID_STATUSES.has(live.status)) return { kind: 'subscribed', subscription: live };
        if (live.status === 'creating') {
          if (age < CHECKOUT_CREATING_MS) return { kind: 'busy' };
          await tx.subscription.delete({ where: { id: live.id } });
        } else if (live.status === 'created') {
          if (live.interval === input.interval && age < CHECKOUT_REUSE_MS) return { kind: 'reuse', subscription: live };
          replaced = toSubscription(await tx.subscription.update({ where: { id: live.id }, data: { status: 'expired', endedAt: new Date(input.now) } }));
        }
      }
      const row = await tx.subscription.create({
        data: { id: randomUUID(), tenantId: input.tenantId, razorpayPlanId: input.planId, interval: input.interval, status: 'creating', createdById: input.userId, createdAt: new Date(input.now) },
      });
      return { kind: 'started', subscription: toSubscription(row), replaced };
    });
  }

  async completeCheckout(subscriptionId: string, razorpaySubscriptionId: string): Promise<Subscription> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.subscription.updateMany({ where: { id: subscriptionId, status: 'creating' }, data: { razorpaySubscriptionId, status: 'created' } });
      if (count !== 1) {
        // A webhook can link the row first (it matches the org's "creating" row): that is fine.
        const linked = await tx.subscription.findFirst({ where: { id: subscriptionId, razorpaySubscriptionId } });
        if (!linked) throw new Error('checkout not found');
        return toSubscription(linked);
      }
      const sub = toSubscription(await tx.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }));
      await this.audit(tx, sub.createdById ? { type: 'user', userId: sub.createdById } : { type: 'system' }, sub.tenantId, 'billing.checkout_start', sub.id, { interval: sub.interval });
      return sub;
    });
  }

  async abortCheckout(subscriptionId: string): Promise<void> {
    if (!isUuid(subscriptionId)) return;
    await this.prisma.subscription.deleteMany({ where: { id: subscriptionId, status: 'creating' } });
  }

  async currentSubscription(tenantId: string): Promise<Subscription | null> {
    if (!isUuid(tenantId)) return null;
    const rows = await this.prisma.subscription.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take: 20 });
    return decidingSubscription(rows.map(toSubscription));
  }

  async listPayments(tenantId: string, limit: number): Promise<Payment[]> {
    if (!isUuid(tenantId)) return [];
    return (await this.prisma.payment.findMany({ where: { tenantId }, orderBy: { paidAt: 'desc' }, take: limit })).map(toPayment);
  }

  async getPayment(tenantId: string, paymentId: string): Promise<Payment | null> {
    if (!isUuid(tenantId) || !isUuid(paymentId)) return null;
    const row = await this.prisma.payment.findFirst({ where: { id: paymentId, tenantId } });
    return row ? toPayment(row) : null;
  }

  async applyWebhook(input: { event: BillingEventInput; reduce: (current: Subscription, event: BillingEventInput) => Reduction; now: number }): Promise<WebhookResult> {
    const { event } = input;
    return this.prisma.$transaction(async (tx) => {
      const claimed = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "BillingEvent" (id, type, "eventAt", outcome, "receivedAt")
        VALUES (${event.id}, ${event.type}, ${event.eventAt}, 'processing', ${new Date(input.now)})
        ON CONFLICT (id) DO NOTHING RETURNING id`;
      if (claimed.length === 0) return { outcome: 'duplicate', tenantId: null, subscription: null, reduction: null, planChange: null };

      const setOutcome = (outcome: string, tenantId: string | null) => tx.billingEvent.update({ where: { id: event.id }, data: { outcome, tenantId } });
      let found = await tx.subscription.findUnique({ where: { razorpaySubscriptionId: event.subscription.id } });
      const hint = event.subscription.notes.tenant_id;
      if (!found && hint && isUuid(hint)) {
        // The webhook can only beat completeCheckout by a moment; match the org's "creating" row.
        found = await tx.subscription.findFirst({ where: { tenantId: hint, status: 'creating', razorpayPlanId: event.subscription.plan_id } });
      }
      if (!found) {
        await setOutcome('unknown_subscription', null);
        return { outcome: 'unknown_subscription', tenantId: null, subscription: null, reduction: null, planChange: null };
      }
      const tenantRow = await lockTenant(tx, found.tenantId);
      // Re-read under the org lock: another event for this org may have just committed.
      const current = await tx.subscription.findUnique({ where: { id: found.id } });
      if (!tenantRow || !current) {
        await setOutcome('unknown_subscription', null);
        return { outcome: 'unknown_subscription', tenantId: null, subscription: null, reduction: null, planChange: null };
      }
      const base = toSubscription(current);
      if (base.status === 'creating') {
        base.status = 'created';
        base.razorpaySubscriptionId = event.subscription.id;
      }
      const reduction = input.reduce(base, event);
      const actor: AuditActor = { type: 'system' };

      if (reduction.payment) {
        const exists = await tx.payment.findUnique({ where: { razorpayPaymentId: reduction.payment.razorpayPaymentId }, select: { id: true } });
        if (exists) {
          reduction.audit = reduction.audit.filter((a) => !a.action.startsWith('billing.charged') && !a.action.startsWith('billing.payment_captured'));
        } else {
          let number: string | null = null;
          if (reduction.payment.status === 'captured') {
            const year = reduction.payment.paidAt.getUTCFullYear();
            // Incremented in this transaction: a rollback gives the number back (no gaps).
            const rows = await tx.$queryRaw<{ last: number }[]>`
              INSERT INTO "InvoiceCounter" (year, last) VALUES (${year}, 1)
              ON CONFLICT (year) DO UPDATE SET last = "InvoiceCounter".last + 1 RETURNING last`;
            number = invoiceNumber(year, Number(rows[0]?.last ?? 1));
          }
          await tx.payment.create({ data: { ...reduction.payment, tenantId: base.tenantId, subscriptionId: base.id, invoiceNumber: number, createdAt: new Date(input.now) } });
        }
      }
      const updated = toSubscription(
        await tx.subscription.update({ where: { id: base.id }, data: { ...subscriptionData(reduction.next), razorpaySubscriptionId: base.razorpaySubscriptionId } }),
      );
      for (const a of reduction.audit) await this.audit(tx, actor, base.tenantId, a.action, base.id, a.metadata);
      const planChange = await this.applyPlan(tx, tenantRow, actor, input.now);
      const outcome = reduction.applied ? 'applied' : 'stale';
      await setOutcome(outcome, base.tenantId);
      return { outcome, tenantId: base.tenantId, subscription: updated, reduction, planChange };
    });
  }

  async markCancelAtPeriodEnd(tenantId: string, subscriptionId: string, actor: AuditActor, now: number): Promise<Subscription | null> {
    if (!isUuid(tenantId) || !isUuid(subscriptionId)) return null;
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockTenant(tx, tenantId))) return null;
      const { count } = await tx.subscription.updateMany({ where: { id: subscriptionId, tenantId, status: LIVE }, data: { cancelAtPeriodEnd: true, pendingInterval: null, updatedAt: new Date(now) } });
      if (count !== 1) return null;
      const sub = toSubscription(await tx.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }));
      await this.audit(tx, actor, tenantId, 'billing.cancel_scheduled', sub.id, { period_end: sub.currentEnd?.toISOString() ?? null });
      return sub;
    });
  }

  async markCancelledNow(tenantId: string, subscriptionId: string, actor: AuditActor, now: number): Promise<ReconcileResult> {
    if (!isUuid(tenantId) || !isUuid(subscriptionId)) return { subscription: null, planChange: null };
    return this.prisma.$transaction(async (tx) => {
      const tenantRow = await lockTenant(tx, tenantId);
      const row = await tx.subscription.findFirst({ where: { id: subscriptionId, tenantId, status: LIVE } });
      if (!tenantRow || !row) return { subscription: null, planChange: null };
      const sub = toSubscription(
        await tx.subscription.update({ where: { id: row.id }, data: { status: 'cancelled', cancelAtPeriodEnd: true, pendingInterval: null, endedAt: new Date(now) } }),
      );
      await this.audit(tx, actor, tenantId, 'billing.cancelled_now', sub.id, { from: row.status });
      const planChange = await this.applyPlan(tx, tenantRow, actor, now);
      return { subscription: sub, planChange };
    });
  }

  async setPendingInterval(tenantId: string, subscriptionId: string, value: BillingInterval | null, actor: AuditActor): Promise<Subscription | null> {
    if (!isUuid(tenantId) || !isUuid(subscriptionId)) return null;
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockTenant(tx, tenantId))) return null;
      const { count } = await tx.subscription.updateMany({ where: { id: subscriptionId, tenantId, status: LIVE }, data: { pendingInterval: value } });
      if (count !== 1) return null;
      const sub = toSubscription(await tx.subscription.findUniqueOrThrow({ where: { id: subscriptionId } }));
      await this.audit(tx, actor, tenantId, value ? 'billing.interval_change_scheduled' : 'billing.interval_change_cancelled', sub.id, { from: sub.interval, to: value });
      return sub;
    });
  }

  async reconcile(tenantId: string, now: number): Promise<ReconcileResult> {
    if (!isUuid(tenantId)) return { subscription: null, planChange: null };
    return this.prisma.$transaction(async (tx) => {
      const tenantRow = await lockTenant(tx, tenantId);
      if (!tenantRow) return { subscription: null, planChange: null };
      const planChange = await this.applyPlan(tx, tenantRow, { type: 'system' }, now);
      const subs = (await tx.subscription.findMany({ where: { tenantId } })).map(toSubscription);
      return { subscription: decidingSubscription(subs), planChange };
    });
  }

  async tenantsToReconcile(): Promise<string[]> {
    const [subs, team] = await Promise.all([
      this.prisma.subscription.findMany({ where: { status: LIVE }, select: { tenantId: true }, distinct: ['tenantId'] }),
      this.prisma.tenant.findMany({ where: { billingPlan: 'TEAM' }, select: { id: true } }),
    ]);
    return [...new Set([...subs.map((s) => s.tenantId), ...team.map((t) => t.id)])];
  }

  async claimGraceNotice(subscriptionId: string, now: number): Promise<boolean> {
    if (!isUuid(subscriptionId)) return false;
    const { count } = await this.prisma.subscription.updateMany({ where: { id: subscriptionId, graceNotifiedAt: null, graceUntil: { not: null } }, data: { graceNotifiedAt: new Date(now) } });
    return count === 1;
  }
}
