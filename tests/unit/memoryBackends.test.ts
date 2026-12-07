import { MemoryAccountsStore } from '../../src/accounts/memoryStore.js';
import { defineAccountsContract } from '../contract/accounts.contract.js';
import { defineAccountsPhase11Contract, defineBillingContract } from '../contract/billing.contract.js';
import { MemoryBillingStore } from '../../src/billing/memoryStore.js';
import { MemoryExactCache } from '../../src/cache/exactCache.js';
import { MemoryVectorStore } from '../../src/cache/vectorStore.js';
import { defineCacheContract } from '../contract/cache.contract.js';
import { MemoryBudgetStore } from '../../src/accounting/budget.js';
import { MemoryRateLimiter } from '../../src/accounting/rateLimiter.js';
import { MemorySpillQueue } from '../../src/accounting/usageBuffer.js';
import { MemoryKeyCache } from '../../src/auth/keyCache.js';
import { MemoryStore } from '../../src/db/memoryStore.js';
import { defineAccountingContract } from '../contract/accounting.contract.js';
import { defineAuthContract } from '../contract/auth.contract.js';
import { defineStoreContract } from '../contract/store.contract.js';
import { MemoryUsageStore } from '../../src/db/memoryUsage.js';
import { defineStatsContract } from '../contract/stats.contract.js';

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

defineAccountingContract('memory', async () => {
  let clock = Date.now();
  return {
    limiter: new MemoryRateLimiter(() => clock),
    budgets: new MemoryBudgetStore(),
    spill: new MemorySpillQueue(),
    advance: async (ms) => {
      clock += ms;
    },
  };
});

defineCacheContract('memory', async () => {
  let clock = Date.now();
  const now = () => clock;
  return {
    exact: new MemoryExactCache(now),
    vectors: new MemoryVectorStore(),
    now,
    advance: async (ms) => {
      clock += ms;
    },
  };
});

defineStatsContract('memory', async () => {
  const store = new MemoryUsageStore();
  let n = 0;
  return { source: store, insert: (events) => store.insert({ id: `batch-${++n}`, events }) };
});

defineAccountsContract('memory', async () => {
  const store = new MemoryStore();
  return { store, accounts: new MemoryAccountsStore(store) };
});

const billingFixture = async () => {
  const store = new MemoryStore();
  const accounts = new MemoryAccountsStore(store);
  return { store, accounts, billing: new MemoryBillingStore(store, accounts) };
};
defineBillingContract('memory', billingFixture);
defineAccountsPhase11Contract('memory', billingFixture);
