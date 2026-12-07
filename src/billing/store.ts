/**
 * Billing persistence. PrismaBillingStore is the real one; MemoryBillingStore backs the fast suite.
 * Both run tests/contract/billing.contract.ts.
 *
 * Every write that decides what an org pays for runs in one transaction with the org's Tenant
 * row locked: checkout start, webhook application, cancel/plan change and the reconcile job.
 * Audit rows for billing changes are written inside the same transaction.
 */
import type { AuditActor } from '../accounts/store.js';
import { effectivePlan, retentionAfterChange, type BillingInterval, type BillingPlan, type PlanId, type PlanState } from './plans.js';
import { billingPlanFor, type BillingEventInput, type Payment, type Reduction, type Subscription } from './subscription.js';

export type CheckoutStart =
  /** A placeholder row ("creating") was inserted: call Razorpay, then completeCheckout or abortCheckout. */
  | { kind: 'started'; subscription: Subscription; replaced: Subscription | null }
  /** A recent unpaid checkout for the same interval exists: reuse it (double click, reload). */
  | { kind: 'reuse'; subscription: Subscription }
  /** Another request is creating a checkout right now. */
  | { kind: 'busy' }
  /** A paid (or being-collected) subscription is live. */
  | { kind: 'subscribed'; subscription: Subscription };

export interface PlanChange {
  tenantId: string;
  before: PlanId;
  after: PlanId;
  /** Set when the change shortened retention: the old retention is kept until this time. */
  retentionKeepUntil: Date | null;
}

export type WebhookOutcome = 'applied' | 'stale' | 'duplicate' | 'unknown_subscription';

export interface WebhookResult {
  outcome: WebhookOutcome;
  tenantId: string | null;
  subscription: Subscription | null;
  reduction: Reduction | null;
  planChange: PlanChange | null;
}

export interface ReconcileResult {
  subscription: Subscription | null;
  planChange: PlanChange | null;
}

export interface BillingStore {
  /** Starts a checkout for the org (see CheckoutStart). `now` decides what counts as recent. */
  beginCheckout(input: { tenantId: string; interval: BillingInterval; planId: string; userId: string; now: number }): Promise<CheckoutStart>;
  /** Fills in the Razorpay id of a "creating" row and makes it "created". */
  completeCheckout(subscriptionId: string, razorpaySubscriptionId: string): Promise<Subscription>;
  /** Deletes a "creating" row after the Razorpay call failed. */
  abortCheckout(subscriptionId: string): Promise<void>;

  /** The subscription that decides the org's plan (live, else most recent), or null. */
  currentSubscription(tenantId: string): Promise<Subscription | null>;
  /** Newest first. */
  listPayments(tenantId: string, limit: number): Promise<Payment[]>;
  getPayment(tenantId: string, paymentId: string): Promise<Payment | null>;

  /**
   * Applies a verified webhook event in one transaction: records the event id (a duplicate
   * returns 'duplicate' and changes nothing), locks the org, reduces the subscription, stores the
   * payment (with an invoice number if captured), recomputes the org's billing plan and writes
   * the audit rows. `reduce` is reduceEvent with the plan-id → interval mapping bound.
   */
  applyWebhook(input: {
    event: BillingEventInput;
    reduce: (current: Subscription, event: BillingEventInput) => Reduction;
    now: number;
  }): Promise<WebhookResult>;

  /** Marks a live subscription to end at the period end (after Razorpay accepted it). */
  markCancelAtPeriodEnd(tenantId: string, subscriptionId: string, actor: AuditActor, now: number): Promise<Subscription | null>;
  /** Ends a not-yet-paid or failed subscription now (after Razorpay accepted it). */
  markCancelledNow(tenantId: string, subscriptionId: string, actor: AuditActor, now: number): Promise<ReconcileResult>;
  /** Records (or clears) a monthly↔yearly change scheduled for the next cycle. */
  setPendingInterval(tenantId: string, subscriptionId: string, interval: BillingInterval | null, actor: AuditActor): Promise<Subscription | null>;

  /** Recomputes the org's billing plan for `now` (grace and paid periods end without events). */
  reconcile(tenantId: string, now: number): Promise<ReconcileResult>;
  /** Orgs the reconcile job must look at: a live subscription, or Team granted. */
  tenantsToReconcile(): Promise<string[]>;
  /** Sets graceNotifiedAt once; true only for the call that set it (one email per failure). */
  claimGraceNotice(subscriptionId: string, now: number): Promise<boolean>;
}

export const billingPlanFromDb = (v: string): BillingPlan => (v.toLowerCase() === 'team' ? 'team' : 'free');

/**
 * The org's plan fields after billing recomputes its plan: the new billingPlan plus retention
 * (a shorter retention starts after the warning period), and the change, if any, in the plan in
 * force (an Enterprise override hides billing changes).
 */
export function recomputePlan(
  tenant: { id: string } & PlanState,
  subscription: Subscription | null,
  now: number,
): { fields: Pick<PlanState, 'billingPlan' | 'retentionKeepDays' | 'retentionKeepUntil'>; change: PlanChange | null } {
  const billingPlan = billingPlanFor(subscription, now);
  const retention = retentionAfterChange(tenant, { billingPlan, planOverride: tenant.planOverride }, now);
  const before = effectivePlan(tenant);
  const after = effectivePlan({ billingPlan, planOverride: tenant.planOverride });
  const fields = { billingPlan, ...(before === after ? { retentionKeepDays: tenant.retentionKeepDays, retentionKeepUntil: tenant.retentionKeepUntil } : retention) };
  return {
    fields,
    change: before === after ? null : { tenantId: tenant.id, before, after, retentionKeepUntil: fields.retentionKeepUntil },
  };
}
