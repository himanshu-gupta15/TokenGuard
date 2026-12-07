/**
 * ClickHouse: the usage_events table, batch inserts and spend queries.
 *
 * Deduplication: every batch is inserted with insert_deduplication_token = batch id, and the
 * table sets non_replicated_deduplication_window (plain MergeTree ignores the token without it).
 * A batch retried after a timeout whose first attempt actually succeeded is therefore stored once.
 */
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { BudgetScopeKind } from '../accounting/budget.js';
import { ERROR_STATUSES, fillTimeline, rate, roundUsd, TOP_MODELS, type StatsQuery, type StatsSource, type UsageStats } from '../accounting/stats.js';
import type { UsageBatch } from '../accounting/usageEvent.js';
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
export class ClickHouseUsageStore implements UsageSink, SpendSource, StatsSource {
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
    const result = await this.client.query({
      query: `SELECT toString(sum(cost_usd)) AS spent FROM usage_events
              WHERE ${column} = {id:String} AND timestamp >= fromUnixTimestamp64Milli({start:Int64})
                AND timestamp < fromUnixTimestamp64Milli({end:Int64})`,
      query_params: { id, start, end },
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ spent: string }>();
    const usd = Number(rows[0]?.spent ?? '0');
    return Math.max(0, Math.ceil(usd * 1_000_000 - 1e-6));
  }

  async stats(query: StatsQuery): Promise<UsageStats> {
    await this.ensureSchema();
    return clickhouseStats(this.client, query);
  }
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
