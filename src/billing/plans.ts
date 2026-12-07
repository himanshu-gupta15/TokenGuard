/**
 * Plans: every limit and price in one place. The gateway enforces these; the web app only shows
 * them (it reads GET /api/plans). Prices are integers in paise (₹1 = 100 paise).
 *
 * Changing a price: set PLAN_TEAM_MONTHLY_PAISE / PLAN_TEAM_YEARLY_PAISE, create matching Razorpay
 * plans (`npm run billing:plans`) and point RAZORPAY_PLAN_TEAM_* at them. Checkout refuses to start
 * while a Razorpay plan's amount differs from these prices.
 */

export const PLAN_IDS = ['free', 'team', 'enterprise'] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** What billing alone can grant. Enterprise is set by a super admin (planOverride). */
export type BillingPlan = 'free' | 'team';

export const BILLING_INTERVALS = ['monthly', 'yearly'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export interface PlanLimits {
  /** null = unlimited. */
  maxMembers: number | null;
  /** Days of per-request usage events kept. */
  retentionDays: number;
  /** Custom PII detectors an org may use (0 = built-in detectors only). */
  customPiiDetectors: number;
  /** SSO sign-in (also needs SSO_ENABLED on the gateway). */
  sso: boolean;
  emailSupport: boolean;
}

export const PLAN_LIMITS: Readonly<Record<PlanId, Readonly<PlanLimits>>> = {
  free: { maxMembers: 5, retentionDays: 7, customPiiDetectors: 0, sso: false, emailSupport: false },
  team: { maxMembers: null, retentionDays: 90, customPiiDetectors: 20, sso: true, emailSupport: true },
  enterprise: { maxMembers: null, retentionDays: 365, customPiiDetectors: 20, sso: true, emailSupport: true },
};

export const PLAN_NAMES: Readonly<Record<PlanId, string>> = { free: 'Free', team: 'Team', enterprise: 'Enterprise' };

/** Default Team prices in paise: ₹1,499 a month, ₹14,990 a year. */
export const DEFAULT_TEAM_PRICES: Readonly<Record<BillingInterval, number>> = { monthly: 149_900, yearly: 1_499_000 };

/** Days an org keeps Team after a renewal payment fails, before moving to Free. */
export const GRACE_DAYS = 7;
/** Days of warning before a shorter retention (after a downgrade) starts deleting older events. */
export const RETENTION_WARNING_DAYS = 7;
/** An unpaid checkout is reused for this long (double clicks, reloads), then replaced. */
export const CHECKOUT_REUSE_MS = 30 * 60_000;
/** A checkout still being created (Razorpay call in flight) blocks a second one for this long. */
export const CHECKOUT_CREATING_MS = 2 * 60_000;
/** Billing cycles a subscription runs for before Razorpay marks it completed. */
export const TOTAL_CYCLES: Readonly<Record<BillingInterval, number>> = { monthly: 120, yearly: 10 };

export const DAY_MS = 24 * 3600_000;

export interface PlanState {
  billingPlan: BillingPlan;
  planOverride: PlanId | null;
  retentionKeepDays: number | null;
  retentionKeepUntil: Date | null;
}

/** The plan in force: a super admin's override, else what billing grants. */
export const effectivePlan = (t: Pick<PlanState, 'billingPlan' | 'planOverride'>): PlanId => t.planOverride ?? t.billingPlan;

export const limitsOf = (t: Pick<PlanState, 'billingPlan' | 'planOverride'>): PlanLimits => PLAN_LIMITS[effectivePlan(t)];

/**
 * Days of usage events to keep. After a downgrade the old, longer retention is kept until
 * retentionKeepUntil (the warning period), so nothing is deleted without notice.
 */
export function retentionDaysOf(t: PlanState, now: number): number {
  const days = limitsOf(t).retentionDays;
  if (t.retentionKeepDays !== null && t.retentionKeepUntil !== null && now < t.retentionKeepUntil.getTime()) return Math.max(days, t.retentionKeepDays);
  return days;
}

/**
 * Retention fields after a plan change. A shorter retention starts only after the warning
 * period; a longer (or equal) one clears any pending warning.
 */
export function retentionAfterChange(before: PlanState, after: Pick<PlanState, 'billingPlan' | 'planOverride'>, now: number): Pick<PlanState, 'retentionKeepDays' | 'retentionKeepUntil'> {
  const oldDays = retentionDaysOf(before, now);
  const newDays = limitsOf(after).retentionDays;
  if (newDays >= oldDays) return { retentionKeepDays: null, retentionKeepUntil: null };
  // Already warned about at least this much: keep the running warning, do not extend it.
  if (before.retentionKeepUntil !== null && now < before.retentionKeepUntil.getTime()) {
    return { retentionKeepDays: before.retentionKeepDays, retentionKeepUntil: before.retentionKeepUntil };
  }
  return { retentionKeepDays: oldDays, retentionKeepUntil: new Date(now + RETENTION_WARNING_DAYS * DAY_MS) };
}

export interface TeamPrices {
  monthly: number;
  yearly: number;
}

/** What a year costs paid monthly vs yearly, in paise, and the saving as a whole percent. */
export function yearlySaving(prices: TeamPrices): { paise: number; percent: number } {
  const twelve = prices.monthly * 12;
  const paise = Math.max(0, twelve - prices.yearly);
  return { paise, percent: twelve === 0 ? 0 : Math.floor((paise * 100) / twelve) };
}

/** "₹1,499" from 149900 paise (Indian digit grouping; paise shown only when not whole). */
export function formatInr(paise: number): string {
  const rupees = Math.floor(paise / 100);
  const rest = paise % 100;
  const grouped = rupees.toLocaleString('en-IN');
  return rest === 0 ? `₹${grouped}` : `₹${grouped}.${String(rest).padStart(2, '0')}`;
}

/** Public description of the plans (GET /api/plans). */
export function plansJson(prices: TeamPrices, billingConfigured: boolean) {
  const saving = yearlySaving(prices);
  return {
    currency: 'INR',
    billing_configured: billingConfigured,
    plans: PLAN_IDS.map((id) => {
      const l = PLAN_LIMITS[id];
      return {
        id,
        name: PLAN_NAMES[id],
        prices: id === 'free' ? { monthly_paise: 0, yearly_paise: 0 } : id === 'team' ? { monthly_paise: prices.monthly, yearly_paise: prices.yearly } : null,
        yearly_saving: id === 'team' ? { paise: saving.paise, percent: saving.percent } : null,
        limits: {
          max_members: l.maxMembers,
          retention_days: l.retentionDays,
          custom_pii_detectors: l.customPiiDetectors,
          sso: l.sso,
          email_support: l.emailSupport,
        },
      };
    }),
  };
}
