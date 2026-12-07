import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll } from 'vitest';
import type { KeyCache } from '../../src/auth/keyCache.js';
import { ClickHouseUsageStore, createClickHouse } from '../../src/db/clickhouse.js';
import { createPrisma } from '../../src/db/prisma.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import type { Store } from '../../src/db/store.js';
import { TEST_QDRANT_COLLECTION, testClickHouse, testDatabaseUrl, testQdrantUrl, testRedisUrl } from './env.js';

export const pool = new pg.Pool({ connectionString: testDatabaseUrl(), max: 5 });
export const prisma = createPrisma(pool);
export const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
export const clickhouseOptions = testClickHouse();
export const clickhouse = createClickHouse(clickhouseOptions);
export const usageStore = new ClickHouseUsageStore(clickhouse, clickhouseOptions);

afterAll(async () => {
  await prisma.$disconnect();
  await pool.end();
  redis.disconnect();
  await clickhouse.close();
});

export async function resetDatabases(): Promise<void> {
  await pool.query('TRUNCATE "ApiKey", "ProviderCredential", "Model", "Tenant", "ModelPrice", "User", "AuditLog", "BillingEvent", "InvoiceCounter", "ContactRequest" CASCADE');
  await redis.flushdb();
  // Dedup tokens live with the table's parts, so TRUNCATE also forgets them.
  await clickhouse.command({ query: 'TRUNCATE TABLE IF EXISTS usage_events' });
  await clickhouse.command({ query: 'TRUNCATE TABLE IF EXISTS usage_spend_daily' });
  await dropTestCollections();
}

export const qdrantUrl = testQdrantUrl();

/** Deletes every Qdrant collection the tests created (prefix TEST_QDRANT_COLLECTION). */
export async function dropTestCollections(): Promise<void> {
  const res = await fetch(new URL('/collections', qdrantUrl));
  const body = (await res.json()) as { result: { collections: { name: string }[] } };
  for (const { name } of body.result.collections) {
    if (name.startsWith(`${TEST_QDRANT_COLLECTION}_`)) await fetch(new URL(`/collections/${name}`, qdrantUrl), { method: 'DELETE' });
  }
}

const down = () => Promise.reject(new Error('connect ECONNREFUSED (simulated outage)'));

/** PrismaStore wrapper that can simulate an outage and counts key lookups. */
export function controllableStore(): { store: Store; setDown: (d: boolean) => void; lookups: () => number } {
  const real = new PrismaStore(prisma);
  let isDown = false;
  let lookups = 0;
  const store = new Proxy(real, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (prop === 'findKeyByHash') lookups++;
        if (isDown) return down();
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store, setDown: (d) => (isDown = d), lookups: () => lookups };
}

/** KeyCache wrapper that can simulate Redis being unreachable. */
export function controllableCache(real: KeyCache): { cache: KeyCache; setDown: (d: boolean) => void } {
  let isDown = false;
  const cache = new Proxy(real, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => (isDown ? down() : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
  return { cache, setDown: (d) => (isDown = d) };
}
