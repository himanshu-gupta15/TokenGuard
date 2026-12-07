/**
 * Authentication behavior every Store + KeyCache combination must have.
 * Run with in-memory backends (npm test) and with Postgres + Redis (npm run test:db).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { Authenticator, toCachedKey } from '../../src/auth/authenticator.js';
import type { KeyCache } from '../../src/auth/keyCache.js';
import { generateApiKey } from '../../src/crypto/apiKeys.js';
import type { KeyWithTenant, Store } from '../../src/db/store.js';
import type { ApiError } from '../../src/errors.js';
import { captureLogger } from '../helpers/app.js';

export interface AuthHarness {
  store: Store;
  cache: KeyCache;
  /** Current time as seen by cache and authenticator. */
  now: () => number;
  /** Moves time forward (fake clock) or waits (real Redis TTLs). */
  advance: (ms: number) => Promise<void>;
  /** Make the database unreachable / reachable. */
  setStoreDown: (down: boolean) => void;
  setCacheDown: (down: boolean) => void;
  /** Number of key lookups that reached the database. */
  dbLookups: () => number;
  /** TTLs the cache was built with, in seconds. */
  ttl: { positiveSeconds: number; negativeSeconds: number; blockSeconds: number };
}

async function expectAuthError(promise: Promise<unknown>, status: number, code: string) {
  const err = (await promise.then(
    () => null,
    (e: unknown) => e,
  )) as ApiError | null;
  expect(err, `expected ${status} ${code}`).not.toBeNull();
  expect({ status: err!.status, code: err!.code }).toEqual({ status, code });
}

export function defineAuthContract(name: string, setup: () => Promise<AuthHarness>) {
  describe(`authentication contract (${name})`, () => {
    let h: AuthHarness;
    let auth: Authenticator;

    beforeEach(async () => {
      h = await setup();
      auth = new Authenticator(h.store, h.cache, captureLogger().logger, h.now);
    });

    async function newKey(tenantId: string, opts: { expiresAt?: Date | null; allowedModels?: string[] } = {}) {
      const key = generateApiKey();
      const record = await h.store.createApiKey({
        tenantId,
        name: 'k',
        prefix: key.prefix,
        keyHash: key.hash,
        allowedModels: opts.allowedModels ?? [],
        expiresAt: opts.expiresAt ?? null,
      });
      return { ...key, id: record.id };
    }

    it('authenticates a valid key and returns its context', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id, { allowedModels: ['m1'] });
      await expect(auth.authenticate(key.plaintext)).resolves.toEqual({
        keyId: key.id,
        tenantId: tenant.id,
        keyPrefix: key.prefix,
        allowedModels: ['m1'],
        rpmLimit: null,
        tpmLimit: null,
        keyBudgetUsd: null,
        tenantBudgetUsd: null,
        tenantCacheThreshold: null,
        tenantPiiEnabled: null,
        tenantPiiDetectors: [],
        tenantPlan: 'free',
      });
    });

    it('carries key limits and both budgets in the context, also when served from the cache', async () => {
      const tenant = await h.store.createTenant('t');
      await h.store.updateTenantSettings(tenant.id, { monthlyBudgetUsd: 12.5, cacheSimilarityThreshold: 0.9, piiEnabled: false, piiDetectors: ['EMAIL'] });
      const key = await newKey(tenant.id);
      await h.store.updateApiKeyLimits(key.id, { rpmLimit: 7, tpmLimit: 7000, monthlyBudgetUsd: 1.25 });
      const expected = { rpmLimit: 7, tpmLimit: 7000, keyBudgetUsd: 1.25, tenantBudgetUsd: 12.5, tenantCacheThreshold: 0.9, tenantPiiEnabled: false, tenantPiiDetectors: ['EMAIL'] };
      await expect(auth.authenticate(key.plaintext)).resolves.toMatchObject(expected);
      const before = h.dbLookups();
      await expect(auth.authenticate(key.plaintext)).resolves.toMatchObject(expected);
      expect(h.dbLookups()).toBe(before);
    });

    it('serves repeat requests from the cache, not the database', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      await auth.authenticate(key.plaintext);
      const before = h.dbLookups();
      for (let i = 0; i < 5; i++) await auth.authenticate(key.plaintext);
      expect(h.dbLookups()).toBe(before);
    });

    it('rejects a revoked key immediately, even though it was cached', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      await auth.authenticate(key.plaintext); // now cached
      await h.store.revokeApiKey(key.id);
      await h.cache.invalidateKey(key.hash, tenant.id);
      await expectAuthError(auth.authenticate(key.plaintext), 401, 'api_key_revoked');
    });

    it('disabling a tenant invalidates all 3 of its cached keys, and no one else\'s', async () => {
      const tenant = await h.store.createTenant('t');
      const other = await h.store.createTenant('other');
      const keys = [await newKey(tenant.id), await newKey(tenant.id), await newKey(tenant.id)];
      const otherKey = await newKey(other.id);
      for (const k of [...keys, otherKey]) await auth.authenticate(k.plaintext); // all cached

      await h.store.setTenantStatus(tenant.id, 'disabled');
      await h.cache.invalidateTenant(tenant.id);

      for (const k of keys) await expectAuthError(auth.authenticate(k.plaintext), 401, 'account_disabled');
      const lookups = h.dbLookups();
      await auth.authenticate(otherKey.plaintext); // other tenant still served from cache
      expect(h.dbLookups()).toBe(lookups);
    });

    it('re-enabling a tenant takes effect immediately too', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      await h.store.setTenantStatus(tenant.id, 'disabled');
      await expectAuthError(auth.authenticate(key.plaintext), 401, 'account_disabled'); // "disabled" now cached
      await h.store.setTenantStatus(tenant.id, 'active');
      await h.cache.invalidateTenant(tenant.id);
      await expect(auth.authenticate(key.plaintext)).resolves.toMatchObject({ tenantId: tenant.id });
    });

    it('rejects a key that expires while it is cached, without asking the database', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id, { expiresAt: new Date(h.now() + 600) });
      await auth.authenticate(key.plaintext); // cached while still valid
      const lookups = h.dbLookups();
      await h.advance(700);
      await expectAuthError(auth.authenticate(key.plaintext), 401, 'api_key_expired');
      expect(h.dbLookups()).toBe(lookups);
    });

    it('caches "key not found" so invalid keys do not flood the database, then expires it', async () => {
      const unknown = generateApiKey().plaintext;
      await expectAuthError(auth.authenticate(unknown), 401, 'invalid_api_key');
      const lookups = h.dbLookups();
      for (let i = 0; i < 20; i++) await expectAuthError(auth.authenticate(unknown), 401, 'invalid_api_key');
      expect(h.dbLookups()).toBe(lookups); // 20 attempts, 0 extra queries

      await h.advance(h.ttl.negativeSeconds * 1000 + 200);
      await expectAuthError(auth.authenticate(unknown), 401, 'invalid_api_key');
      expect(h.dbLookups()).toBe(lookups + 1); // negative entry expired, database asked again
    });

    it('blocks a stale write after invalidation (lookup raced with revoke)', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      const staleSnapshot = (await h.store.findKeyByHash(key.hash)) as KeyWithTenant; // read before revoke
      await h.store.revokeApiKey(key.id);
      await h.cache.invalidateKey(key.hash, tenant.id);
      // The slow request now tries to cache what it read before the revoke:
      expect(await h.cache.set(toCachedKey(staleSnapshot))).toBe(false);
      await expectAuthError(auth.authenticate(key.plaintext), 401, 'api_key_revoked');
    });

    it('blocks a stale write after a tenant is disabled', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      const staleSnapshot = (await h.store.findKeyByHash(key.hash)) as KeyWithTenant;
      await h.store.setTenantStatus(tenant.id, 'disabled');
      await h.cache.invalidateTenant(tenant.id);
      expect(await h.cache.set(toCachedKey(staleSnapshot))).toBe(false);
      await expectAuthError(auth.authenticate(key.plaintext), 401, 'account_disabled');
    });

    it('Postgres down: cached keys keep working, uncached keys get 503', async () => {
      const tenant = await h.store.createTenant('t');
      const cached = await newKey(tenant.id);
      const uncached = await newKey(tenant.id);
      await auth.authenticate(cached.plaintext);

      h.setStoreDown(true);
      try {
        await expect(auth.authenticate(cached.plaintext)).resolves.toMatchObject({ tenantId: tenant.id });
        await expectAuthError(auth.authenticate(uncached.plaintext), 503, 'auth_unavailable');
        await expectAuthError(auth.authenticate(generateApiKey().plaintext), 503, 'auth_unavailable');
      } finally {
        h.setStoreDown(false);
      }
    });

    it('Redis down: falls back to the database', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      h.setCacheDown(true);
      try {
        await expect(auth.authenticate(key.plaintext)).resolves.toMatchObject({ tenantId: tenant.id });
        await expectAuthError(auth.authenticate(generateApiKey().plaintext), 401, 'invalid_api_key');
      } finally {
        h.setCacheDown(false);
      }
    });

    it('Redis and Postgres both down: 503, never allowed by default', async () => {
      const tenant = await h.store.createTenant('t');
      const key = await newKey(tenant.id);
      h.setCacheDown(true);
      h.setStoreDown(true);
      try {
        await expectAuthError(auth.authenticate(key.plaintext), 503, 'auth_unavailable');
      } finally {
        h.setCacheDown(false);
        h.setStoreDown(false);
      }
    });
  });
}
