import { MemoryKeyCache } from '../../src/auth/keyCache.js';
import { MemoryStore } from '../../src/db/memoryStore.js';
import { defineAuthContract } from '../contract/auth.contract.js';
import { defineStoreContract } from '../contract/store.contract.js';

defineStoreContract('memory', async () => new MemoryStore());

defineAuthContract('memory', async () => {
  let clock = Date.now();
  const now = () => clock;
  const ttl = { positiveSeconds: 60, negativeSeconds: 10, blockSeconds: 30 };
  const store = new MemoryStore();
  const cache = new MemoryKeyCache(ttl, now);
  return {
    store,
    cache,
    now,
    ttl,
    advance: async (ms) => {
      clock += ms;
    },
    setStoreDown: (down) => {
      store.failing = down;
    },
    setCacheDown: (down) => {
      cache.failing = down;
    },
    dbLookups: () => store.keyLookups,
  };
});
