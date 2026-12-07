/**
 * Subscription state and the rules that turn Razorpay events into it. Everything here is pure:
 * the stores run it inside their transaction, and unit tests run it directly.
 *
 * Razorpay statuses: created → authenticated → active ⇄ pending → halted; paused; cancelled,
 * completed, expired (terminal). "creating" is ours: the row exists before the Razorpay call
 * returns, so two concurrent checkouts cannot both create a subscription.
 */
import { DAY_MS, GRACE_DAYS, type BillingInterval, type BillingPlan } from './plans.js';

export const SUBSCRIPTION_STATUSES = ['creating', 'created', 'authenticated', 'active', 'pending', 'halted', 'paused', 'cancelled', 'completed', 'expired'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** Never left once reached. */
export const TERMINAL_STATUSES: ReadonlySet<SubscriptionStatus> = new Set(['cancelled', 'completed', 'expired']);
/** Payment failed: Team is kept during the grace period. */
export const FAILED_STATUSES: ReadonlySet<SubscriptionStatus> = new Set(['pending', 'halted']);
/** Paid or being collected: a new checkout is refused while one of these is live. */
export const PAID_STATUSES: ReadonlySet<SubscriptionStatus> = new Set(['authenticated', 'active', 'pending', 'halted', 'paused']);

/**
 * Lifecycle order, used only to break ties between events with the same timestamp (Razorpay
 * event times have one-second resolution, and activated + charged often share a second).
 */
const RANK: Record<SubscriptionStatus, number> = {
  creating: 0,
  created: 1,
  authenticated: 2,
  active: 3,
  pending: 4,
  halted: 5,
  paused: 6,
  cancelled: 7,
  completed: 8,
  expired: 9,
};

export const isStatus = (s: string): s is SubscriptionStatus => (SUBSCRIPTION_STATUSES as readonly string[]).includes(s);

export interface Subscription {
  id: string;
  tenantId: string;
  razorpaySubscriptionId: string | null;
  razorpayPlanId: string;
  interval: BillingInterval;
  status: SubscriptionStatus;
  currentStart: Date | null;
  currentEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  pendingInterval: BillingInterval | null;
  graceUntil: Date | null;
  graceNotifiedAt: Date | null;
  lastEventAt: Date | null;
  endedAt: Date | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type PaymentStatus = 'captured' | 'failed' | 'refunded';

export interface Payment {
  id: string;
  tenantId: string;
  subscriptionId: string;
  razorpayPaymentId: string;
  razorpayInvoiceId: string | null;
  /** Set for captured payments: our own sequential number (TG-2026-000001). */
  invoiceNumber: string | null;
  amountPaise: number;
  currency: string;
  status: PaymentStatus;
  method: string | null;
  interval: BillingInterval;
  periodStart: Date | null;
  periodEnd: Date | null;
  paidAt: Date;
  createdAt: Date;
}

export type NewPayment = Omit<Payment, 'id' | 'tenantId' | 'subscriptionId' | 'invoiceNumber' | 'createdAt'>;

/** What billing grants for this subscription at `now`. */
export function billingPlanFor(sub: Pick<Subscription, 'status' | 'currentEnd' | 'graceUntil'> | null, now: number): BillingPlan {
  if (!sub) return 'free';
  const paidUntil = sub.currentEnd?.getTime() ?? 0;
  switch (sub.status) {
    case 'active':
      return 'team';
    case 'pending':
    case 'halted':
      // A failed renewal: Team until the grace period ends (or the paid period, if later).
      return now < Math.max(sub.graceUntil?.getTime() ?? 0, paidUntil) ? 'team' : 'free';
    case 'cancelled':
    case 'completed':
    case 'paused':
      // Already paid for: Team until the end of the period.
      return now < paidUntil ? 'team' : 'free';
    case 'creating':
    case 'created':
    case 'authenticated':
    case 'expired':
      return 'free';
  }
}

/** The subscription that decides an org's plan: the live one, else the most recent. */
export function decidingSubscription(subs: readonly Subscription[]): Subscription | null {
  const live = subs.find((s) => !TERMINAL_STATUSES.has(s.status));
  if (live) return live;
  return [...subs].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
}

// ------------------------------------------------------------------ Razorpay webhook events

/** The fields of Razorpay's subscription entity that we use (validated in webhook.ts). */
export interface RazorpaySubscriptionEntity {
  id: string;
  plan_id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  ended_at: number | null;
  notes: Record<string, string>;
}

export interface RazorpayPaymentEntity {
  id: string;
  amount: number;
  currency: string;
  status: string;
  invoice_id: string | null;
  method: string | null;
  created_at: number;
}

export interface BillingEventInput {
  id: string;
  type: string;
  /** Razorpay's created_at for the event. */
  eventAt: Date;
  subscription: RazorpaySubscriptionEntity;
  payment: RazorpayPaymentEntity | null;
}

export interface Reduction {
  next: Subscription;
  /** False when the event is older than the state already applied (its payment may still count). */
  applied: boolean;
  payment: NewPayment | null;
  /** Audit actions for this event (billing.*), with their metadata. */
  audit: { action: string; metadata: Record<string, string | number | boolean | null> }[];
  /** The org entered the payment-failed grace period with this event. */
  graceStarted: boolean;
}

const fromUnix = (s: number | null): Date | null => (s === null ? null : new Date(s * 1000));

/**
 * Applies one event to a subscription.
 *
 * - Terminal states are never left.
 * - An event older than the last applied one does not change the status (out-of-order delivery),
 *   but its payment is still recorded and the paid period only ever moves forward.
 * - Same-second events are ordered by lifecycle rank.
 */
export function reduceEvent(current: Subscription, event: BillingEventInput, intervalOfPlan: (planId: string) => BillingInterval | null): Reduction {
  const s = event.subscription;
  const status = isStatus(s.status) ? s.status : current.status;
  const at = event.eventAt.getTime();
  const last = current.lastEventAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const terminal = TERMINAL_STATUSES.has(current.status);
  const fresh = at > last || (at === last && RANK[status] >= RANK[current.status]);
  const applies = !terminal && fresh && isStatus(s.status);

  const next: Subscription = { ...current };
  const audit: Reduction['audit'] = [];
  let graceStarted = false;

  // The paid period only moves forward, whatever the order.
  const end = fromUnix(s.current_end);
  if (end && (!next.currentEnd || end > next.currentEnd)) {
    next.currentEnd = end;
    next.currentStart = fromUnix(s.current_start) ?? next.currentStart;
  }

  if (applies) {
    const before = current.status;
    next.status = status;
    next.lastEventAt = event.eventAt;
    const interval = intervalOfPlan(s.plan_id);
    if (s.plan_id !== current.razorpayPlanId && interval) {
      next.razorpayPlanId = s.plan_id;
      next.interval = interval;
      if (next.pendingInterval === interval) next.pendingInterval = null;
      audit.push({ action: 'billing.interval_changed', metadata: { from: current.interval, to: interval } });
    }
    if (FAILED_STATUSES.has(status)) {
      if (!next.graceUntil) {
        next.graceUntil = new Date(at + GRACE_DAYS * DAY_MS);
        graceStarted = true;
        audit.push({ action: 'billing.payment_failed', metadata: { status, grace_until: next.graceUntil.toISOString() } });
      }
    } else if (status === 'active') {
      if (next.graceUntil) audit.push({ action: 'billing.payment_recovered', metadata: {} });
      next.graceUntil = null;
      next.graceNotifiedAt = null;
    }
    if (TERMINAL_STATUSES.has(status)) {
      next.endedAt = fromUnix(s.ended_at) ?? event.eventAt;
      next.pendingInterval = null;
    }
    if (status !== before) audit.push({ action: `billing.subscription_${status}`, metadata: { from: before, event: event.type } });
  }

  let payment: NewPayment | null = null;
  const p = event.payment;
  if (p && (p.status === 'captured' || p.status === 'failed' || p.status === 'refunded')) {
    const paidInterval = intervalOfPlan(s.plan_id) ?? current.interval;
    payment = {
      razorpayPaymentId: p.id,
      razorpayInvoiceId: p.invoice_id,
      amountPaise: p.amount,
      currency: p.currency,
      status: p.status,
      method: p.method,
      interval: paidInterval,
      periodStart: fromUnix(s.current_start),
      periodEnd: fromUnix(s.current_end),
      paidAt: new Date(p.created_at * 1000),
    };
    audit.push({ action: p.status === 'captured' ? 'billing.charged' : `billing.payment_${p.status}`, metadata: { amount_paise: p.amount, currency: p.currency } });
  }

  return { next, applied: applies, payment, audit, graceStarted };
}

/** "TG-2026-000042". */
export const invoiceNumber = (year: number, seq: number): string => `TG-${year}-${String(seq).padStart(6, '0')}`;
