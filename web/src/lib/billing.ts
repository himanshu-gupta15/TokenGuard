/** Plans, billing, custom detectors, SSO and contact: shapes of the gateway's API (Phase 11). */
export type PlanId = "free" | "team" | "enterprise";
export type Interval = "monthly" | "yearly";

export const PLAN_NAMES: Record<PlanId, string> = { free: "Free", team: "Team", enterprise: "Enterprise" };

export interface PlanLimits {
  max_members: number | null;
  retention_days: number;
  custom_pii_detectors: number;
  sso: boolean;
  email_support: boolean;
}

export interface PlanInfo {
  id: PlanId;
  name: string;
  prices: { monthly_paise: number; yearly_paise: number } | null;
  yearly_saving: { paise: number; percent: number } | null;
  limits: PlanLimits;
}

export interface PlansResponse {
  currency: "INR";
  billing_configured: boolean;
  plans: PlanInfo[];
}

/** GET /api/app/orgs/:id/plan: what every member sees. */
export interface OrgPlan {
  plan: PlanId;
  billing_plan: "free" | "team";
  plan_override: PlanId | null;
  limits: PlanLimits;
  usage: { members: number; pending_invites: number };
  over_member_limit: boolean;
  at_member_limit: boolean;
  retention: { days: number; keep_until: string | null };
  grace_until: string | null;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
}

export type SubscriptionStatus = "creating" | "created" | "authenticated" | "active" | "pending" | "halted" | "paused" | "cancelled" | "completed" | "expired";

export interface Subscription {
  id: string;
  status: SubscriptionStatus;
  interval: Interval;
  pending_interval: Interval | null;
  cancel_at_period_end: boolean;
  current_period_start: string | null;
  current_period_end: string | null;
  renews_at: string | null;
  grace_until: string | null;
  razorpay_subscription_id: string | null;
}

export interface Payment {
  id: string;
  status: "captured" | "failed" | "refunded";
  amount_paise: number;
  currency: string;
  interval: Interval;
  method: string | null;
  paid_at: string;
  period_start: string | null;
  period_end: string | null;
  invoice_number: string | null;
  invoice_url: string | null;
}

export interface BillingInfo {
  plan: PlanId;
  plan_override: PlanId | null;
  configured: boolean;
  test_mode: boolean;
  razorpay_key_id: string | null;
  prices: { currency: "INR"; monthly_paise: number; yearly_paise: number };
  subscription: Subscription | null;
  payments: Payment[];
}

export interface CheckoutResponse {
  subscription: Subscription;
  checkout: { key_id: string; subscription_id: string; name: string; description: string };
  reused: boolean;
}

export interface Detector {
  id: string;
  name: string;
  placeholder: string;
  pattern: string;
  case_insensitive: boolean;
  should_match: string[];
  should_not_match: string[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface DetectorList {
  data: Detector[];
  limit: number;
  applied: boolean;
}

export interface DetectorTest {
  valid: boolean;
  error: string | null;
  passed: boolean;
  examples: { text: string; expected: "match" | "no_match"; matched: boolean; ok: boolean; matches: { start: number; end: number }[] }[];
}

export interface SsoDomain {
  id: string;
  domain: string;
  verified: boolean;
  verified_at: string | null;
  txt_name: string;
  txt_value: string;
}

export interface SsoSettings {
  available: boolean;
  domains: SsoDomain[];
  connection: { provider_id: string; type: "oidc" | "saml"; display_name: string; enabled: boolean } | null;
  saml: { acs_url: string; entity_id: string };
}

export interface ContactRequest {
  id: string;
  name: string;
  email: string;
  company: string;
  team_size: string;
  monthly_requests: string;
  message: string;
  status: "new" | "handled";
  created_at: string;
}

export const TEAM_SIZES = ["1-10", "11-50", "51-200", "201-1000", "1000+"] as const;
export const MONTHLY_REQUESTS = ["<100k", "100k-1M", "1M-10M", "10M-100M", "100M+"] as const;

/** "₹1,499" from paise (Indian digit grouping; paise shown only when not whole). */
export function inr(paise: number): string {
  const rupees = Math.floor(paise / 100);
  const rest = paise % 100;
  return `₹${rupees.toLocaleString("en-IN")}${rest ? `.${String(rest).padStart(2, "0")}` : ""}`;
}

/** Defaults used when the gateway cannot be reached (the page still renders). */
export const FALLBACK_PLANS: PlansResponse = {
  currency: "INR",
  billing_configured: false,
  plans: [
    { id: "free", name: "Free", prices: { monthly_paise: 0, yearly_paise: 0 }, yearly_saving: null, limits: { max_members: 5, retention_days: 7, custom_pii_detectors: 0, sso: false, email_support: false } },
    { id: "team", name: "Team", prices: { monthly_paise: 149_900, yearly_paise: 1_499_000 }, yearly_saving: { paise: 299_800, percent: 16 }, limits: { max_members: null, retention_days: 90, custom_pii_detectors: 20, sso: true, email_support: true } },
    { id: "enterprise", name: "Enterprise", prices: null, yearly_saving: null, limits: { max_members: null, retention_days: 365, custom_pii_detectors: 20, sso: true, email_support: true } },
  ],
};

export const STATUS_LABEL: Record<SubscriptionStatus, string> = {
  creating: "Starting checkout",
  created: "Awaiting payment",
  authenticated: "Payment authorised",
  active: "Active",
  pending: "Payment failed, retrying",
  halted: "Payment failed",
  paused: "Paused",
  cancelled: "Cancelled",
  completed: "Completed",
  expired: "Expired",
};
