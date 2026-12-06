import { RedisKeyCache } from '../../src/auth/keyCache.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import { defineAuthContract } from '../contract/auth.contract.js';
import { defineStoreContract } from '../contract/store.contract.js';
import { controllableCache, controllableStore, prisma, redis, resetDatabases } from './helpers.js';

defineStoreContract('postgres', async () => {
  await resetDatabases();
  return new PrismaStore(prisma);
});

defineAuthContract('postgres + redis', async () => {
  await resetDatabases();
  const ttl = { positiveSeconds: 60, negativeSeconds: 1, blockSeconds: 30 };
  const { store, setDown: setStoreDown, lookups } = controllableStore();
  const { cache, setDown: setCacheDown } = controllableCache(new RedisKeyCache(redis, ttl));
  return {
    store,
    cache,
    ttl,
    now: Date.now,
    advance: (ms) => new Promise((r) => setTimeout(r, ms)),
    setStoreDown,
    setCacheDown,
    dbLookups: lookups,
  };
});
