/**
 * One row of the ClickHouse usage_events table. Field names match the column names.
 * Holds counts and identifiers only: never prompts, responses, keys or PII values.
 */
export type CacheStatus = 'hit-exact' | 'hit-semantic' | 'miss' | 'bypass' | 'none';

export type UsageStatus = 'ok' | 'client_cancelled' | 'error' | 'upstream_failed_midstream' | 'server_shutdown' | 'rejected';

export interface UsageEvent {
  /** ISO time the request started. */
  timestamp: string;
  request_id: string;
  tenant_id: string;
  key_id: string;
  key_prefix: string;
  requested_model: string;
  /** Upstream model that answered ('' if none). */
  final_model: string;
  provider: string;
  /** cheap | standard | strong for model "auto" (Phase 6); '' otherwise. */
  route_tier: string;
  cache_status: CacheStatus;
  similarity: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  usage_estimated: boolean;
  cost_usd: number;
  cost_saved_usd: number;
  /** True when no price row matched and the default price was billed. */
  price_missing: boolean;
  latency_ms: number;
  ttft_ms: number | null;
  /** latency minus time spent waiting on providers and on the client. */
  gateway_overhead_ms: number;
  status: UsageStatus;
  error_code: string | null;
  retries: number;
  fallback: boolean;
  stream: boolean;
  /** Redactions by detector type (Phase 5). Counts only. */
  pii_counts: Record<string, number>;
}

export interface UsageBatch {
  /** Sent as insert_deduplication_token, so a retried batch is stored once. */
  id: string;
  events: UsageEvent[];
}
