/**
 * Dashboard numbers from usage events. One definition, two implementations: ClickHouse (SQL)
 * and memory (this file's `computeStats`). Both use the same rules:
 * - errors: status error | upstream_failed_midstream | server_shutdown; rejected (rate limit,
 *   budget) is counted on its own and is not an error;
 * - cache hit rate: hits / requests where the cache was consulted (hit-exact, hit-semantic, miss);
 * - latency and overhead percentiles: successful requests only, nearest-rank like
 *   ClickHouse quantileExact (sorted[floor(q * n)]).
 */
import type { CacheStatus, UsageEvent, UsageStatus } from './usageEvent.js';

export interface StatsQuery {
  /** Unix ms, inclusive. */
  from: number;
  /** Unix ms, exclusive. */
  to: number;
  tenantId: string | null;
  bucketSeconds: number;
}

export interface Percentiles {
  p50: number;
  p95: number;
  p99: number;
}

export interface TimelinePoint {
  /** Unix ms of the bucket start. */
  start: number;
  requests: number;
  errors: number;
  cache_hits: number;
  cost_usd: number;
}

export interface UsageStats {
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
  timeline: TimelinePoint[];
}

export interface StatsSource {
  stats(query: StatsQuery): Promise<UsageStats>;
  /** One tenant's usage events, newest first, filtered and paged (usage logs page). */
  logs(query: UsageLogQuery): Promise<UsageLogPage>;
}

/** Position in the log: rows strictly older than this (timestamp, then request id) come next. */
export interface UsageLogCursor {
  timestamp: number;
  requestId: string;
}

export interface UsageLogQuery {
  tenantId: string;
  /** Unix ms, [from, to). */
  from: number;
  to: number;
  /** Empty = every status. */
  statuses: UsageStatus[];
  model: string | null;
  provider: string | null;
  keyId: string | null;
  cacheStatus: CacheStatus | null;
  before: UsageLogCursor | null;
  limit: number;
}

export interface UsageLogPage {
  rows: UsageEvent[];
  /** Cursor for the next (older) page, or null when this is the last one. */
  next: UsageLogCursor | null;
}

export const MAX_LOG_PAGE = 200;

export function encodeLogCursor(c: UsageLogCursor): string {
  return Buffer.from(JSON.stringify([c.timestamp, c.requestId])).toString('base64url');
}

/** Decodes a cursor from a query string; null if it is malformed. */
export function decodeLogCursor(raw: string): UsageLogCursor | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && typeof v[1] === 'string' && v[1].length <= 128) return { timestamp: v[0] as number, requestId: v[1] };
  } catch {
    // fall through
  }
  return null;
}

/** Newest first: by timestamp, then request id, both descending. */
function olderFirst(a: UsageEvent, b: UsageEvent): number {
  const t = Date.parse(b.timestamp) - Date.parse(a.timestamp);
  return t !== 0 ? t : a.request_id < b.request_id ? 1 : a.request_id > b.request_id ? -1 : 0;
}

/** The in-memory implementation of StatsSource.logs (and the reference for ClickHouse). */
export function filterLogs(events: UsageEvent[], q: UsageLogQuery): UsageLogPage {
  const matching = events
    .filter((e) => {
      const ts = Date.parse(e.timestamp);
      if (e.tenant_id !== q.tenantId || ts < q.from || ts >= q.to) return false;
      if (q.statuses.length > 0 && !q.statuses.includes(e.status)) return false;
      if (q.model !== null && e.requested_model !== q.model) return false;
      if (q.provider !== null && e.provider !== q.provider) return false;
      if (q.keyId !== null && e.key_id !== q.keyId) return false;
      if (q.cacheStatus !== null && e.cache_status !== q.cacheStatus) return false;
      if (q.before && (ts > q.before.timestamp || (ts === q.before.timestamp && e.request_id >= q.before.requestId))) return false;
      return true;
    })
    .sort(olderFirst);
  const rows = matching.slice(0, q.limit);
  const last = rows.at(-1);
  return { rows, next: matching.length > q.limit && last ? { timestamp: Date.parse(last.timestamp), requestId: last.request_id } : null };
}

export const ERROR_STATUSES = ['error', 'upstream_failed_midstream', 'server_shutdown'] as const;
export const MAX_RANGE_MS = 92 * 24 * 3600_000;
export const TOP_MODELS = 10;

const BUCKETS = [60, 300, 900, 3600, 3 * 3600, 6 * 3600, 86_400];

/** The smallest bucket that keeps the timeline at or under ~300 points. */
export function pickBucketSeconds(rangeMs: number): number {
  return BUCKETS.find((b) => rangeMs / (b * 1000) <= 300) ?? 86_400;
}

export const rate = (part: number, whole: number): number => (whole > 0 ? part / whole : 0);
/** Money as stored in ClickHouse (9 decimals), so both implementations print the same values. */
export const roundUsd = (usd: number): number => Math.round(usd * 1e9) / 1e9;

/** Every bucket in [from, to), with zeros where there was no traffic. */
export function fillTimeline(points: TimelinePoint[], query: StatsQuery): TimelinePoint[] {
  const step = query.bucketSeconds * 1000;
  const byStart = new Map(points.map((p) => [p.start, p]));
  const out: TimelinePoint[] = [];
  for (let t = Math.floor(query.from / step) * step; t < query.to; t += step) {
    out.push(byStart.get(t) ?? { start: t, requests: 0, errors: 0, cache_hits: 0, cost_usd: 0 });
  }
  return out;
}

function percentiles(values: number[]): Percentiles {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

const isError = (e: UsageEvent) => (ERROR_STATUSES as readonly string[]).includes(e.status);
const isHit = (e: UsageEvent) => e.cache_status === 'hit-exact' || e.cache_status === 'hit-semantic';

/** The memory implementation (tests, and runs without ClickHouse). */
export function computeStats(all: UsageEvent[], query: StatsQuery): UsageStats {
  const events = all.filter((e) => {
    const t = Date.parse(e.timestamp);
    return t >= query.from && t < query.to && (query.tenantId === null || e.tenant_id === query.tenantId);
  });
  const ok = events.filter((e) => e.status === 'ok');
  const errors = events.filter(isError).length;
  const lookups = events.filter((e) => isHit(e) || e.cache_status === 'miss').length;
  const exact = events.filter((e) => e.cache_status === 'hit-exact').length;
  const semantic = events.filter((e) => e.cache_status === 'hit-semantic').length;
  const sum = (f: (e: UsageEvent) => number, list = events) => list.reduce((s, e) => s + f(e), 0);

  const group = <T>(key: (e: UsageEvent) => string, make: (list: UsageEvent[], k: string) => T): T[] => {
    const map = new Map<string, UsageEvent[]>();
    for (const e of events) {
      const k = key(e);
      const list = map.get(k);
      if (list) list.push(e);
      else map.set(k, [e]);
    }
    return [...map].map(([k, list]) => make(list, k));
  };

  const providers = group(
    (e) => e.provider,
    (list, provider) => ({ provider, requests: list.length, errors: list.filter(isError).length, error_rate: rate(list.filter(isError).length, list.length) }),
  )
    .filter((p) => p.provider !== '' && p.provider !== 'cache')
    .sort((a, b) => b.requests - a.requests || a.provider.localeCompare(b.provider));
  const routeTiers = group(
    (e) => e.route_tier,
    (list, tier) => ({ tier, requests: list.length }),
  )
    .filter((t) => t.tier !== '')
    .sort((a, b) => b.requests - a.requests || a.tier.localeCompare(b.tier));
  const models = group(
    (e) => e.requested_model,
    (list, model) => ({ model, requests: list.length, cost_usd: roundUsd(sum((e) => e.cost_usd, list)) }),
  )
    .sort((a, b) => b.cost_usd - a.cost_usd || b.requests - a.requests || a.model.localeCompare(b.model))
    .slice(0, TOP_MODELS);

  const pii: Record<string, number> = {};
  for (const e of events) for (const [type, n] of Object.entries(e.pii_counts)) pii[type] = (pii[type] ?? 0) + n;

  const step = query.bucketSeconds * 1000;
  const timeline = group(
    (e) => String(Math.floor(Date.parse(e.timestamp) / step) * step),
    (list, start) => ({
      start: Number(start),
      requests: list.length,
      errors: list.filter(isError).length,
      cache_hits: list.filter(isHit).length,
      cost_usd: roundUsd(sum((e) => e.cost_usd, list)),
    }),
  );

  return {
    totals: {
      requests: events.length,
      errors,
      rejected: events.filter((e) => e.status === 'rejected').length,
      error_rate: rate(errors, events.length),
      cache_lookups: lookups,
      cache_hits_exact: exact,
      cache_hits_semantic: semantic,
      cache_hit_rate: rate(exact + semantic, lookups),
      cost_usd: roundUsd(sum((e) => e.cost_usd)),
      cost_saved_usd: roundUsd(sum((e) => e.cost_saved_usd)),
      prompt_tokens: sum((e) => e.prompt_tokens),
      completion_tokens: sum((e) => e.completion_tokens),
      fallbacks: events.filter((e) => e.fallback).length,
    },
    latency_ms: percentiles(ok.map((e) => e.latency_ms)),
    overhead_ms: percentiles(ok.map((e) => e.gateway_overhead_ms)),
    providers,
    route_tiers: routeTiers,
    models,
    pii,
    timeline: fillTimeline(timeline, query),
  };
}
