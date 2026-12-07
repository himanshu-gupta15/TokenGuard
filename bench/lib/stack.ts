/**
 * Shared setup for the end-to-end benchmarks: bench datastores, the mock provider and the
 * built gateway (dist/server.js), each in its own process so the load generator does not share
 * an event loop with what it measures.
 *
 * Needs the docker compose datastores and these variables (bench data stays out of dev and test):
 *   BENCH_DATABASE_URL    postgresql://tokenguard:tokenguard@localhost:5432/tokenguard_bench
 *   BENCH_REDIS_URL       redis://localhost:6379/14
 *   BENCH_CLICKHOUSE_URL  http://tokenguard:tokenguard@localhost:8123/tokenguard_bench
 *   BENCH_QDRANT_URL      http://localhost:6333
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpus, totalmem, type as osType, release } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import pg from 'pg';
import { Agent, request } from 'undici';
import { seed } from '../../src/cli/seedData.js';
import { generateApiKey } from '../../src/crypto/apiKeys.js';
import { credentialContext, SecretBox } from '../../src/crypto/secretBox.js';
import { createClickHouse, ensureClickHouseSchema, type ClickHouseOptions } from '../../src/db/clickhouse.js';
import { createPrisma } from '../../src/db/prisma.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import type { ProviderName } from '../../src/db/store.js';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Bench-only secrets: the bench database holds nothing but mock data. */
const ADMIN_TOKEN = 'bench-admin-token-0123456789abcdef0123456789';
const MASTER_KEY = '42'.repeat(32);
const BENCH_COLLECTION = 'tokenguard_bench_cache';

function required(name: string, example: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required (e.g. ${example}). See bench/lib/stack.ts.`);
  return value;
}

export function benchEnv() {
  const databaseUrl = required('BENCH_DATABASE_URL', 'postgresql://tokenguard:tokenguard@localhost:5432/tokenguard_bench');
  if (!new URL(databaseUrl).pathname.endsWith('_bench')) throw new Error('BENCH_DATABASE_URL must name a database ending in "_bench"');
  const redisUrl = required('BENCH_REDIS_URL', 'redis://localhost:6379/14');
  const redisDb = new URL(redisUrl).pathname.slice(1);
  if (!redisDb || redisDb === '0') throw new Error('BENCH_REDIS_URL must select a non-zero Redis database (it is flushed)');
  const ch = new URL(required('BENCH_CLICKHOUSE_URL', 'http://tokenguard:tokenguard@localhost:8123/tokenguard_bench'));
  const clickhouse: ClickHouseOptions = {
    url: `${ch.protocol}//${ch.host}`,
    username: decodeURIComponent(ch.username) || 'default',
    password: decodeURIComponent(ch.password),
    database: ch.pathname.slice(1),
  };
  if (!clickhouse.database.endsWith('_bench')) throw new Error('BENCH_CLICKHOUSE_URL must name a database ending in "_bench"');
  return { databaseUrl, redisUrl, clickhouse, qdrantUrl: required('BENCH_QDRANT_URL', 'http://localhost:6333') };
}
export type BenchEnv = ReturnType<typeof benchEnv>;

export const machine = () => ({
  cpu: cpus()[0]?.model ?? 'unknown',
  cores: cpus().length,
  memory_gb: Math.round(totalmem() / 1024 ** 3),
  os: `${osType()} ${release()}`,
  node: process.version,
});

async function waitFor(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${url} did not come up`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Creates the bench Postgres database if needed and applies migrations; flushes the bench Redis db. */
export async function prepareDatastores(env: BenchEnv): Promise<void> {
  const url = new URL(env.databaseUrl);
  const name = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${name.replace(/"/g, '')}"`);
  await admin.end();
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: env.databaseUrl }, stdio: 'ignore' });
  const redis = new Redis(env.redisUrl);
  await redis.flushdb();
  redis.disconnect();
  await ensureClickHouseSchema(env.clickhouse);
  // Drop the bench cache collection so every run starts cold.
  await fetch(new URL(`/collections/${BENCH_COLLECTION}`, env.qdrantUrl), { method: 'DELETE' }).catch(() => undefined);
}

export interface Tenant {
  tenantId: string;
  /** Makes an API key for this tenant (no rate limit worth hitting). */
  newKey: () => Promise<{ id: string; plaintext: string }>;
}

/** Seeds the mock models and credentials, then makes a fresh tenant. */
export async function setupTenant(env: BenchEnv, credentials: Partial<Record<ProviderName, string>> = {}): Promise<Tenant & { close: () => Promise<void> }> {
  const pool = new pg.Pool({ connectionString: env.databaseUrl, max: 2 });
  const prisma = createPrisma(pool);
  const store = new PrismaStore(prisma);
  const secretBox = new SecretBox({ 1: Buffer.from(MASTER_KEY, 'hex') }, 1);
  await seed(store, { secretBox, mock: true });
  for (const [provider, key] of Object.entries(credentials) as [ProviderName, string][]) {
    await store.upsertProviderCredential({ provider, tenantId: null, ...secretBox.seal(key, credentialContext(provider, null)) });
  }
  const tenant = await store.createTenant(`bench-${Date.now()}`);
  return {
    tenantId: tenant.id,
    newKey: async () => {
      const key = generateApiKey();
      const record = await store.createApiKey({
        tenantId: tenant.id,
        name: 'bench',
        prefix: key.prefix,
        keyHash: key.hash,
        allowedModels: [],
        expiresAt: null,
        rpmLimit: 100_000_000,
        tpmLimit: 1_000_000_000,
        monthlyBudgetUsd: null,
      });
      return { id: record.id, plaintext: key.plaintext };
    },
    close: async () => {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

export interface Proc {
  url: string;
  stop: () => Promise<void>;
}

function stopper(child: ChildProcess): () => Promise<void> {
  return () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
    });
}

export function build(): void {
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore' });
}

export async function startMock(port = 9190): Promise<Proc> {
  const child = spawn(process.execPath, ['dist/providers/mock/main.js'], { cwd: ROOT, env: { ...process.env, MOCK_PORT: String(port), MOCK_HOST: '127.0.0.1' }, stdio: 'ignore' });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(`${url}/v1/models`);
  return { url, stop: stopper(child) };
}

/** Runs the production build with real Postgres, Redis, ClickHouse and Qdrant. */
export async function startGateway(env: BenchEnv, mockUrl: string, extra: Record<string, string> = {}, port = 9180): Promise<Proc> {
  const child = spawn(process.execPath, ['dist/server.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      LOG_LEVEL: 'info',
      LOG_PRETTY: 'false',
      ADMIN_TOKEN,
      MASTER_KEY,
      DATABASE_URL: env.databaseUrl,
      REDIS_URL: env.redisUrl,
      CLICKHOUSE_URL: env.clickhouse.url,
      CLICKHOUSE_USER: env.clickhouse.username,
      CLICKHOUSE_PASSWORD: env.clickhouse.password,
      CLICKHOUSE_DATABASE: env.clickhouse.database,
      QDRANT_URL: env.qdrantUrl,
      QDRANT_COLLECTION: BENCH_COLLECTION,
      MOCK_PROVIDER_URL: `${mockUrl}/v1`,
      RATE_LIMIT_DEFAULT_RPM: '100000000',
      RATE_LIMIT_DEFAULT_TPM: '1000000000',
      ...extra,
    },
    // Request logs go nowhere, but are still produced: logging is part of the measured cost.
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(`${url}/ready`);
  return { url, stop: stopper(child) };
}

export interface LoadResult {
  requests: number;
  ok: number;
  failed: number;
  status: Record<string, number>;
  wallMs: number;
  /** Client-side latencies of successful requests, ms. */
  latencies: number[];
}

/** Sends `total` requests keeping exactly `concurrency` in flight. */
export async function runLoad(opts: { url: string; concurrency: number; total: number; body: (i: number) => unknown; headers?: Record<string, string> }): Promise<LoadResult> {
  const dispatcher = new Agent({ connections: opts.concurrency, pipelining: 1, keepAliveTimeout: 30_000 });
  const latencies: number[] = [];
  const status: Record<string, number> = {};
  let next = 0;
  let failed = 0;
  const started = performance.now();
  const worker = async () => {
    for (let i = next++; i < opts.total; i = next++) {
      const t0 = performance.now();
      try {
        const res = await request(opts.url, {
          method: 'POST',
          dispatcher,
          headers: { 'content-type': 'application/json', ...opts.headers },
          body: JSON.stringify(opts.body(i)),
        });
        await res.body.text();
        status[res.statusCode] = (status[res.statusCode] ?? 0) + 1;
        if (res.statusCode === 200) latencies.push(performance.now() - t0);
        else failed++;
      } catch (err) {
        failed++;
        const code = err instanceof Error ? err.name : 'error';
        status[code] = (status[code] ?? 0) + 1;
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));
  const wallMs = performance.now() - started;
  await dispatcher.close();
  return { requests: opts.total, ok: latencies.length, failed, status, wallMs, latencies };
}

/** Nearest-rank percentiles (same rule as /admin/stats). */
export function percentiles(values: number[]): { p50: number; p95: number; p99: number; max: number; mean: number } {
  if (values.length === 0) return { p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0;
  const round = (x: number) => Math.round(x * 100) / 100;
  return { p50: round(at(0.5)), p95: round(at(0.95)), p99: round(at(0.99)), max: round(s.at(-1) ?? 0), mean: round(s.reduce((a, b) => a + b, 0) / s.length) };
}

/** Waits until ClickHouse holds `count` events for a key, then returns rows of the given columns. */
export async function usageRows<T extends Record<string, unknown>>(env: BenchEnv, keyId: string, count: number, columns: string): Promise<T[]> {
  const client = createClickHouse(env.clickhouse);
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const result = await client.query({ query: `SELECT ${columns} FROM usage_events WHERE key_id = {key:String}`, query_params: { key: keyId }, format: 'JSONEachRow' });
      const rows = await result.json<T>();
      if (rows.length >= count) return rows;
      if (Date.now() > deadline) throw new Error(`only ${rows.length}/${count} usage events arrived in ClickHouse`);
      await new Promise((r) => setTimeout(r, 500));
    }
  } finally {
    await client.close();
  }
}
