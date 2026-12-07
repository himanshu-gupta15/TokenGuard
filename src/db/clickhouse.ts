/**
 * ClickHouse: the usage_events table, batch inserts and spend queries.
 *
 * Deduplication: every batch is inserted with insert_deduplication_token = batch id, and the
 * table sets non_replicated_deduplication_window (plain MergeTree ignores the token without it).
 * A batch retried after a timeout whose first attempt actually succeeded is therefore stored once.
 */
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { BudgetScopeKind } from '../accounting/budget.js';
import { ERROR_STATUSES, fillTimeline, rate, roundUsd, TOP_MODELS, type StatsQuery, type StatsSource, type UsageLogPage, type UsageLogQuery, type UsageStats } from '../accounting/stats.js';
import type { UsageBatch, UsageEvent } from '../accounting/usageEvent.js';
import type { ComponentCheck } from '../routes/health.js';

export interface ClickHouseOptions {
  url: string;
  username: string;
  password: string;
  database: string;
}

/** How many recent insert tokens each table remembers for deduplication. */
export const DEDUP_WINDOW = 10_000;

export function usageEventsDdl(database: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${database}.usage_events (
  timestamp DateTime64(3, 'UTC'),
  request_id String,
  tenant_id String,
  key_id String,
  key_prefix String,
  requested_model LowCardinality(String),
  final_model LowCardinality(String),
  provider LowCardinality(String),
  route_tier LowCardinality(String),
  cache_status LowCardinality(String),
  similarity Nullable(Float32),
  prompt_tokens UInt32,
  completion_tokens UInt32,
  usage_estimated Bool,
  cost_usd Decimal(18, 9),
  cost_saved_usd Decimal(18, 9),
  price_missing Bool,
  latency_ms UInt32,
  ttft_ms Nullable(UInt32),
  gateway_overhead_ms UInt32,
  status LowCardinality(String),
  error_code Nullable(String),
  retries UInt8,
  fallback Bool,
  stream Bool,
  pii_counts Map(LowCardinality(String), UInt32)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(timestamp)
ORDER BY (tenant_id, timestamp, request_id)
SETTINGS non_replicated_deduplication_window = ${DEDUP_WINDOW}`;
}

/**
 * Daily spend per (tenant, key, day), written by the retention job just before it deletes those
 * days' events, so month-to-date spend stays exact after deletion. ReplacingMergeTree keeps the
 * row with the most requests: re-running a rollup, even after a partial delete, never replaces
 * a complete day with a smaller one.
 */
export function spendDailyDdl(database: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${database}.usage_spend_daily (
  tenant_id String,
  key_id String,
  day Date,
  cost_usd Decimal(18, 9),
  requests UInt64
)
ENGINE = ReplacingMergeTree(requests)
ORDER BY (tenant_id, key_id, day)`;
}

/** Retention per org: `defaultDays` for every org not listed in `overrides`. */
export interface RetentionPlan {
  defaultDays: number;
  overrides: { tenantId: string; days: number }[];
}

export interface RetentionTarget {
  /** Rolls up, then deletes, events older than each org's retention (whole UTC days). */
  applyRetention(plan: RetentionPlan, now: number): Promise<void>;
}

/** Start of the UTC day `days` days before `now`'s day: events before it are deleted. */
export const retentionCutoff = (now: number, days: number): number => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - days * 24 * 3600_000;
};

const IDENTIFIER = /^[A-Za-z0-9_]{1,64}$/;

export function createClickHouse(options: ClickHouseOptions): ClickHouseClient {
  if (!IDENTIFIER.test(options.database)) throw new Error('invalid ClickHouse database name');
  return createClient({
    url: options.url,
    username: options.username,
    password: options.password,
    database: options.database,
    request_timeout: 10_000,
    clickhouse_settings: { date_time_input_format: 'best_effort' },
  });
}

/** Creates the database and the usage_events table if they do not exist. */
export async function ensureClickHouseSchema(options: ClickHouseOptions): Promise<void> {
  if (!IDENTIFIER.test(options.database)) throw new Error('invalid ClickHouse database name');
  // The target database may not exist yet, so connect to "default" for the DDL.
  const admin = createClient({ url: options.url, username: options.username, password: options.password, database: 'default', request_timeout: 10_000 });
  try {
    await admin.command({ query: `CREATE DATABASE IF NOT EXISTS ${options.database}` });
    await admin.command({ query: usageEventsDdl(options.database) });
    await admin.command({ query: spendDailyDdl(options.database) });
  } finally {
    await admin.close();
  }
}

export interface UsageSink {
  insert(batch: UsageBatch): Promise<void>;
}

export interface SpendSource {
  /** Total cost_usd in micro-dollars for one key or tenant in [start, end). */
  spendMicros(kind: BudgetScopeKind, id: string, start: number, end: number): Promise<number>;
}

/** Writes batches and answers spend queries. Creates the schema lazily on first use. */
export class ClickHouseUsageStore implements UsageSink, SpendSource, StatsSource, RetentionTarget {
  private schemaReady: Promise<void> | null = null;

  constructor(
    private readonly client: ClickHouseClient,
    private readonly options: ClickHouseOptions,
  ) {}

  private ensureSchema(): Promise<void> {
    this.schemaReady ??= ensureClickHouseSchema(this.options).catch((err: unknown) => {
      this.schemaReady = null;
      throw err;
    });
    return this.schemaReady;
  }

  async insert(batch: UsageBatch): Promise<void> {
    await this.ensureSchema();
    await this.client.insert({
      table: 'usage_events',
      values: batch.events,
      format: 'JSONEachRow',
      clickhouse_settings: { insert_deduplicate: 1, insert_deduplication_token: batch.id },
    });
  }

  async spendMicros(kind: BudgetScopeKind, id: string, start: number, end: number): Promise<number> {
    await this.ensureSchema();
    const column = kind === 'key' ? 'key_id' : 'tenant_id';
    // Events in range, plus rolled-up days whose events retention already deleted (days before
    // the scope's oldest remaining event). Budget ranges are whole UTC months, so whole days.
    const result = await this.client.query({
      query: `SELECT toString(
                (SELECT sum(cost_usd) FROM usage_events
                  WHERE ${column} = {id:String} AND timestamp >= fromUnixTimestamp64Milli({start:Int64})
                    AND timestamp < fromUnixTimestamp64Milli({end:Int64}))
                + (SELECT sum(cost_usd) FROM usage_spend_daily FINAL
                  WHERE ${column} = {id:String}
                    AND day >= toDate(fromUnixTimestamp64Milli({start:Int64}, 'UTC'))
                    AND day < toDate(fromUnixTimestamp64Milli({end:Int64}, 'UTC'))
                    AND day < ifNull((SELECT toDate(minOrNull(timestamp), 'UTC') FROM usage_events WHERE ${column} = {id:String}), toDate('2149-06-06')))
              ) AS spent`,
      query_params: { id, start, end },
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ spent: string }>();
    const usd = Number(rows[0]?.spent ?? '0');
    return Math.max(0, Math.ceil(usd * 1_000_000 - 1e-6));
  }

  async applyRetention(plan: RetentionPlan, now: number): Promise<void> {
    await this.ensureSchema();
    const groups = new Map<number, string[]>();
    for (const o of plan.overrides) if (o.days !== plan.defaultDays) groups.set(o.days, [...(groups.get(o.days) ?? []), o.tenantId]);
    const listed = [...groups.values()].flat();
    const run = async (where: string, params: Record<string, unknown>, days: number) => {
      const cutoff = retentionCutoff(now, days);
      const scope = `${where} AND timestamp < fromUnixTimestamp64Milli({cutoff:Int64})`;
      const query_params = { ...params, cutoff };
      await this.client.command({
        query: `INSERT INTO usage_spend_daily (tenant_id, key_id, day, cost_usd, requests)
                SELECT tenant_id, key_id, toDate(timestamp, 'UTC') AS day, sum(cost_usd), count()
                FROM usage_events WHERE ${scope} GROUP BY tenant_id, key_id, day`,
        query_params,
      });
      await this.client.command({ query: `DELETE FROM usage_events WHERE ${scope}`, query_params, clickhouse_settings: { lightweight_deletes_sync: '2' } });
    };
    for (const [days, ids] of groups) await run('tenant_id IN {ids:Array(String)}', { ids }, days);
    await run(listed.length > 0 ? 'tenant_id NOT IN {ids:Array(String)}' : '1 = 1', { ids: listed }, plan.defaultDays);
  }

  async stats(query: StatsQuery): Promise<UsageStats> {
    await this.ensureSchema();
    return clickhouseStats(this.client, query);
  }

  async logs(query: UsageLogQuery): Promise<UsageLogPage> {
    await this.ensureSchema();
    return clickhouseLogs(this.client, query);
  }
}

/** Usage logs: fixed SQL text, every value bound; one extra row tells whether a next page exists. */
export async function clickhouseLogs(client: ClickHouseClient, q: UsageLogQuery): Promise<UsageLogPage> {
  const result = await client.query({
    query: `SELECT *, toUnixTimestamp64Milli(timestamp) AS ts FROM usage_events
      WHERE tenant_id = {tenant:String}
        AND timestamp >= fromUnixTimestamp64Milli({from:Int64}) AND timestamp < fromUnixTimestamp64Milli({to:Int64})
        AND (length({statuses:Array(String)}) = 0 OR has({statuses:Array(String)}, status))
        AND ({model:String} = '' OR requested_model = {model:String})
        AND ({provider:String} = '' OR provider = {provider:String})
        AND ({key:String} = '' OR key_id = {key:String})
        AND ({cache:String} = '' OR cache_status = {cache:String})
        AND ({paged:UInt8} = 0 OR (timestamp, request_id) < (fromUnixTimestamp64Milli({before_ts:Int64}), {before_id:String}))
      ORDER BY timestamp DESC, request_id DESC
      LIMIT {limit:UInt32}`,
    query_params: {
      tenant: q.tenantId,
      from: q.from,
      to: q.to,
      statuses: q.statuses,
      model: q.model ?? '',
      provider: q.provider ?? '',
      key: q.keyId ?? '',
      cache: q.cacheStatus ?? '',
      paged: q.before ? 1 : 0,
      before_ts: q.before?.timestamp ?? 0,
      before_id: q.before?.requestId ?? '',
      limit: q.limit + 1,
    },
    format: 'JSONEachRow',
  });
  const raw = await result.json<Row>();
  const rows = raw.slice(0, q.limit).map(toUsageEvent);
  const last = rows.at(-1);
  return { rows, next: raw.length > q.limit && last ? { timestamp: Date.parse(last.timestamp), requestId: last.request_id } : null };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const bool = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';

/** A ClickHouse row back into a UsageEvent (decimals arrive as strings, Float32 is rounded). */
function toUsageEvent(r: Row): UsageEvent {
  const pii: Record<string, number> = {};
  if (r.pii_counts && typeof r.pii_counts === 'object') for (const [k, v] of Object.entries(r.pii_counts as Record<string, unknown>)) pii[k] = num(v);
  return {
    timestamp: new Date(num(r.ts)).toISOString(),
    request_id: str(r.request_id),
    tenant_id: str(r.tenant_id),
    key_id: str(r.key_id),
    key_prefix: str(r.key_prefix),
    requested_model: str(r.requested_model),
    final_model: str(r.final_model),
    provider: str(r.provider),
    route_tier: str(r.route_tier),
    cache_status: str(r.cache_status) as UsageEvent['cache_status'],
    similarity: r.similarity === null || r.similarity === undefined ? null : Math.round(num(r.similarity) * 1e4) / 1e4,
    prompt_tokens: num(r.prompt_tokens),
    completion_tokens: num(r.completion_tokens),
    usage_estimated: bool(r.usage_estimated),
    cost_usd: num(r.cost_usd),
    cost_saved_usd: num(r.cost_saved_usd),
    price_missing: bool(r.price_missing),
    latency_ms: num(r.latency_ms),
    ttft_ms: r.ttft_ms === null || r.ttft_ms === undefined ? null : num(r.ttft_ms),
    gateway_overhead_ms: num(r.gateway_overhead_ms),
    status: str(r.status) as UsageEvent['status'],
    error_code: r.error_code === null || r.error_code === undefined ? null : str(r.error_code),
    retries: num(r.retries),
    fallback: bool(r.fallback),
    stream: bool(r.stream),
    pii_counts: pii,
  };
}

/** ClickHouse JSON quotes 64-bit integers and decimals; numbers are read through this. */
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

type Row = Record<string, unknown>;

/** Dashboard queries. Every value is a bound parameter; the WHERE clause is fixed text. */
export async function clickhouseStats(client: ClickHouseClient, query: StatsQuery): Promise<UsageStats> {
  const where = `timestamp >= fromUnixTimestamp64Milli({from:Int64}) AND timestamp < fromUnixTimestamp64Milli({to:Int64})
    AND ({tenant:String} = '' OR tenant_id = {tenant:String})`;
  const params = { from: query.from, to: query.to, tenant: query.tenantId ?? '', bucket: query.bucketSeconds, errs: [...ERROR_STATUSES] };
  const isError = 'status IN {errs:Array(String)}';
  const run = async (sql: string): Promise<Row[]> => {
    const result = await client.query({ query: sql, query_params: params, format: 'JSONEachRow' });
    return result.json<Row>();
  };

  const [totalsRows, providers, tiers, models, pii, timeline] = await Promise.all([
    run(`SELECT count() AS requests, countIf(${isError}) AS errors, countIf(status = 'rejected') AS rejected,
           countIf(cache_status IN ('hit-exact', 'hit-semantic', 'miss')) AS lookups,
           countIf(cache_status = 'hit-exact') AS exact, countIf(cache_status = 'hit-semantic') AS semantic,
           toString(sum(cost_usd)) AS cost, toString(sum(cost_saved_usd)) AS saved,
           sum(prompt_tokens) AS prompt_tokens, sum(completion_tokens) AS completion_tokens, countIf(fallback) AS fallbacks,
           quantilesExactIf(0.5, 0.95, 0.99)(latency_ms, status = 'ok') AS latency,
           quantilesExactIf(0.5, 0.95, 0.99)(gateway_overhead_ms, status = 'ok') AS overhead
         FROM usage_events WHERE ${where}`),
    run(`SELECT provider, count() AS requests, countIf(${isError}) AS errors FROM usage_events
         WHERE ${where} AND provider NOT IN ('', 'cache') GROUP BY provider ORDER BY requests DESC, provider`),
    run(`SELECT route_tier AS tier, count() AS requests FROM usage_events
         WHERE ${where} AND route_tier != '' GROUP BY tier ORDER BY requests DESC, tier`),
    run(`SELECT requested_model AS model, count() AS requests, toString(sum(cost_usd)) AS cost FROM usage_events
         WHERE ${where} GROUP BY model ORDER BY sum(cost_usd) DESC, requests DESC, model LIMIT ${TOP_MODELS}`),
    run(`SELECT k AS type, sum(v) AS n FROM usage_events ARRAY JOIN mapKeys(pii_counts) AS k, mapValues(pii_counts) AS v
         WHERE ${where} GROUP BY k`),
    run(`SELECT toUnixTimestamp(toStartOfInterval(timestamp, toIntervalSecond({bucket:UInt32}))) * 1000 AS start,
           count() AS requests, countIf(${isError}) AS errors,
           countIf(cache_status IN ('hit-exact', 'hit-semantic')) AS hits, toString(sum(cost_usd)) AS cost
         FROM usage_events WHERE ${where} GROUP BY start ORDER BY start`),
  ]);

  const t = totalsRows[0] ?? {};
  const q = (v: unknown) => {
    const list = Array.isArray(v) ? v.map(num) : [];
    return { p50: list[0] ?? 0, p95: list[1] ?? 0, p99: list[2] ?? 0 };
  };
  const requests = num(t.requests);
  const errors = num(t.errors);
  const lookups = num(t.lookups);
  return {
    totals: {
      requests,
      errors,
      rejected: num(t.rejected),
      error_rate: rate(errors, requests),
      cache_lookups: lookups,
      cache_hits_exact: num(t.exact),
      cache_hits_semantic: num(t.semantic),
      cache_hit_rate: rate(num(t.exact) + num(t.semantic), lookups),
      cost_usd: roundUsd(num(t.cost)),
      cost_saved_usd: roundUsd(num(t.saved)),
      prompt_tokens: num(t.prompt_tokens),
      completion_tokens: num(t.completion_tokens),
      fallbacks: num(t.fallbacks),
    },
    // With no successful rows ClickHouse returns NaN quantiles; num() turns them into 0.
    latency_ms: requests > 0 ? q(t.latency) : q(null),
    overhead_ms: requests > 0 ? q(t.overhead) : q(null),
    providers: providers.map((r) => ({ provider: String(r.provider), requests: num(r.requests), errors: num(r.errors), error_rate: rate(num(r.errors), num(r.requests)) })),
    route_tiers: tiers.map((r) => ({ tier: String(r.tier), requests: num(r.requests) })),
    models: models.map((r) => ({ model: String(r.model), requests: num(r.requests), cost_usd: roundUsd(num(r.cost)) })),
    pii: Object.fromEntries(pii.map((r) => [String(r.type), num(r.n)])),
    timeline: fillTimeline(
      timeline.map((r) => ({ start: num(r.start), requests: num(r.requests), errors: num(r.errors), cache_hits: num(r.hits), cost_usd: roundUsd(num(r.cost)) })),
      query,
    ),
  };
}

export function clickhouseCheck(client: ClickHouseClient, critical: boolean): ComponentCheck {
  return {
    name: 'clickhouse',
    critical,
    check: async () => {
      const result = await client.ping();
      if (!result.success) throw result.error;
    },
  };
}
