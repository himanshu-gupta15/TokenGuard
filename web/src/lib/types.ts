/** Shapes of the gateway's web-app API (snake_case, as sent). */
export type Role = "OWNER" | "ADMIN" | "MEMBER";

export interface ApiUser {
  id: string;
  email: string;
  name: string | null;
  email_verified: boolean;
  created_at: string;
}

export interface OrgSummary {
  id: string;
  name: string;
  status: "active" | "disabled";
  monthly_budget_usd: number | null;
  created_at: string;
  role: Role;
  /** The plan in force (Phase 11). */
  plan: "free" | "team" | "enterprise";
  billing_plan: "free" | "team";
  plan_override: "free" | "team" | "enterprise" | null;
}

export interface Me {
  user: ApiUser;
  super_admin: boolean;
  orgs: OrgSummary[];
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  allowed_models: string[];
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  rpm_limit: number | null;
  tpm_limit: number | null;
  monthly_budget_usd: number | null;
  created_by: string | null;
  spent_usd_this_month?: number | null;
  /** Only in the create response, once. */
  key?: string;
}

export interface Member {
  user_id: string;
  email: string;
  name: string | null;
  role: Role;
  joined_at: string;
}

export interface Invite {
  id: string;
  email: string;
  role: Role;
  expires_at: string;
  invited_by: string | null;
  created_at: string;
  invite_url?: string;
  emailed?: boolean;
}

export interface ProviderKey {
  provider: string;
  configured: boolean;
  masked_key: string | null;
}

export interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
}

export interface UsageStats {
  range?: string;
  from: string;
  to: string;
  bucket_seconds: number;
  totals: {
    requests: number;
    errors: number;
    rejected: number;
    error_rate: number;
    cache_lookups: number;
    cache_hits_exact: number;
    cache_hits_semantic: number;
    cache_hit_rate: number;
    cost_usd: number;
    cost_saved_usd: number;
    prompt_tokens: number;
    completion_tokens: number;
    fallbacks: number;
  };
  latency_ms: Percentiles;
  overhead_ms: Percentiles;
  providers: { provider: string; requests: number; errors: number; error_rate: number }[];
  route_tiers: { tier: string; requests: number }[];
  models: { model: string; requests: number; cost_usd: number }[];
  pii: Record<string, number>;
  timeline: { start: number; requests: number; errors: number; cache_hits: number; cost_usd: number }[];
}

export type UsageStatus = "ok" | "client_cancelled" | "error" | "upstream_failed_midstream" | "server_shutdown" | "rejected";

export interface UsageRow {
  timestamp: string;
  request_id: string;
  key_id: string;
  key_prefix: string;
  requested_model: string;
  final_model: string;
  provider: string;
  route_tier: string;
  cache_status: "hit-exact" | "hit-semantic" | "miss" | "bypass" | "none";
  similarity: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  usage_estimated: boolean;
  cost_usd: number;
  cost_saved_usd: number;
  price_missing: boolean;
  latency_ms: number;
  ttft_ms: number | null;
  gateway_overhead_ms: number;
  status: UsageStatus;
  error_code: string | null;
  retries: number;
  fallback: boolean;
  stream: boolean;
  pii_counts: Record<string, number>;
}

export interface UsagePage {
  data: UsageRow[];
  next_cursor: string | null;
}

export interface AuditEntry {
  id: string;
  action: string;
  actor_type: "user" | "admin_token" | "system";
  actor_user_id: string | null;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, string | number | boolean | null>;
  created_at: string;
}

export interface ModelRoute {
  provider: string;
  upstream_model: string;
  context_window: number;
  max_output_tokens: number | null;
  supports_tools: boolean;
  supports_vision: boolean;
  supports_json_mode: boolean;
}

export interface ModelRecord {
  id: string;
  enabled: boolean;
  routes: ModelRoute[];
}

export interface ModelPrice {
  id: string;
  provider: string;
  upstream_model: string;
  input_per_mtok: number;
  output_per_mtok: number;
  effective_from: string;
  created_at: string;
}

export interface AdminOrg {
  id: string;
  name: string;
  status: "active" | "disabled";
  monthly_budget_usd: number | null;
  created_at: string;
  deleted_at: string | null;
  plan: "free" | "team" | "enterprise";
  billing_plan: "free" | "team";
  plan_override: "free" | "team" | "enterprise" | null;
}

export interface List<T> {
  object: "list";
  data: T[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | { type: string; text?: string }[];
}

/** The `tokenguard` event at the end of a playground stream. */
export interface Inspection {
  messages: ChatMessage[];
  event: UsageRow & { tenant_id?: string } | null;
  routes: { provider: string; upstreamModel: string; position: number; outcome: "ok" | "failed" | "skipped"; reason: string; attempts: number }[];
  route: { tier: string; reason: string; planned_tier: string; skipped: string[] } | null;
}

export interface OrgStats extends UsageStats {
  budget: { month: string; spent_usd: number | null; monthly_budget_usd: number | null };
}

/** Upstream providers the gateway knows (mirrors the gateway's PROVIDERS). */
export const PROVIDERS = ["openai", "groq", "openrouter", "gemini", "mock"] as const;
export type ProviderName = (typeof PROVIDERS)[number];
