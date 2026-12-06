import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll } from 'vitest';
import type { KeyCache } from '../../src/auth/keyCache.js';
import { createPrisma } from '../../src/db/prisma.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import type { Store } from '../../src/db/store.js';
import { testDatabaseUrl, testRedisUrl } from './env.js';

export const pool = new pg.Pool({ connectionString: testDatabaseUrl(), max: 5 });
export const prisma = createPrisma(pool);
export const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });

afterAll(async () => {
  await prisma.$disconnect();
  await pool.end();
  redis.disconnect();
});

export async function resetDatabases(): Promise<void> {
  await pool.query('TRUNCATE "ApiKey", "ProviderCredential", "Model", "Tenant" CASCADE');
  await redis.flushdb();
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
