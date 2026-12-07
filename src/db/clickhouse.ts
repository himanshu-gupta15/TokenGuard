/**
 * ClickHouse: the usage_events table, batch inserts and spend queries.
 *
 * Deduplication: every batch is inserted with insert_deduplication_token = batch id, and the
 * table sets non_replicated_deduplication_window (plain MergeTree ignores the token without it).
 * A batch retried after a timeout whose first attempt actually succeeded is therefore stored once.
 */
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { BudgetScopeKind } from '../accounting/budget.js';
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
export class ClickHouseUsageStore implements UsageSink, SpendSource {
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
