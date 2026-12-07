import { describe, expect, it } from 'vitest';
import { CATALOG, DEV_TENANT, MOCK_MODELS, SEED_PRICES, seed, seedCatalog, seedMode } from '../../src/cli/seedData.js';
import { SecretBox } from '../../src/crypto/secretBox.js';
import { MemoryStore } from '../../src/db/memoryStore.js';

const secretBox = new SecretBox({ 1: Buffer.alloc(32, 7) }, 1);

describe('seed', () => {
  it('creates models, the mock credential, the dev tenant and one key on the first run', async () => {
    const store = new MemoryStore();
    const result = await seed(store, { secretBox, mock: true });
    expect(result).toMatchObject({ models: CATALOG.length + MOCK_MODELS.length, tenantCreated: true, existingKeyPrefix: null });
    expect(result.newKey).toMatch(/^tg_live_/);
    expect(store.models.size).toBe(CATALOG.length + MOCK_MODELS.length);
    expect(store.credentials).toHaveLength(1);
    expect(store.tenants.size).toBe(1);
    expect(store.keys.size).toBe(1);
  });

  it('running it again creates no duplicates and keeps the existing key', async () => {
    const store = new MemoryStore();
    const first = await seed(store, { secretBox, mock: true });
    const second = await seed(store, { secretBox, mock: true });
    const third = await seed(store, { secretBox, mock: true });
    for (const again of [second, third]) {
      expect(again).toMatchObject({ tenantId: first.tenantId, tenantCreated: false, newKey: null });
      expect(again.existingKeyPrefix).toBe(first.newKey!.slice(0, 16));
    }
    expect(store.tenants.size).toBe(1);
    expect(store.keys.size).toBe(1);
    expect(store.credentials).toHaveLength(1);
    expect(store.models.size).toBe(CATALOG.length + MOCK_MODELS.length);
    expect(store.prices).toHaveLength(SEED_PRICES.length);
    expect(second.prices).toBe(0);
  });

  it('adds a reference price for every seeded route that has none, and never overrides an admin price', async () => {
    const store = new MemoryStore();
    await store.addModelPrice({ provider: 'groq', upstreamModel: 'llama-3.3-70b-versatile', inputPerMTok: 9, outputPerMTok: 9, effectiveFrom: new Date('2026-01-01') });
    const result = await seed(store, { secretBox, mock: false });
    expect(result.prices).toBe(SEED_PRICES.filter((p) => p.provider !== 'mock').length - 1);
    expect(store.prices.filter((p) => p.upstreamModel === 'llama-3.3-70b-versatile')).toHaveLength(1);
    // Every route in the catalog has a price, so nothing falls back to the default price.
    const priced = new Set(store.prices.map((p) => `${p.provider}/${p.upstreamModel}`));
    for (const model of CATALOG) for (const r of model.routes) expect(priced.has(`${r.provider}/${r.upstreamModel}`)).toBe(true);
  });

  it('creates a new key only when the old one is revoked or expired', async () => {
    const store = new MemoryStore();
    const first = await seed(store, { secretBox, mock: false });
    const keyId = [...store.keys.values()][0]!.id;
    await store.revokeApiKey(keyId);
    const second = await seed(store, { secretBox, mock: false });
    expect(second.newKey).toMatch(/^tg_live_/);
    expect(second.newKey).not.toBe(first.newKey);
    expect(store.tenants.size).toBe(1);

    const later = await seed(store, { secretBox, mock: false, now: () => new Date('2999-01-01') });
    expect(later.newKey).toBeNull(); // the new key never expires
  });

  it('a disabled dev tenant is reported, not re-enabled, and gets no key', async () => {
    const store = new MemoryStore();
    const first = await seed(store, { secretBox, mock: false });
    await store.setTenantStatus(first.tenantId, 'disabled');
    const second = await seed(store, { secretBox, mock: false });
    expect(second).toMatchObject({ tenantDisabled: true, newKey: null, tenantId: first.tenantId });
    expect((await store.getTenant(first.tenantId))?.status).toBe('disabled');
  });

  it('without the mock provider, only the real catalog is seeded', async () => {
    const store = new MemoryStore();
    await seed(store, { secretBox, mock: false });
    expect(store.models.size).toBe(CATALOG.length);
    expect(store.credentials).toHaveLength(0);
  });
});

describe('seed modes', () => {
  it('refuses the dev tenant and key in production; allows the catalog only', () => {
    expect(seedMode('production', [])).toEqual({ error: expect.stringMatching(/development only/) });
    expect(seedMode('production', ['--catalog-only'])).toEqual({ mode: 'catalog' });
    expect(seedMode('development', [])).toEqual({ mode: 'full' });
    expect(seedMode('development', ['--catalog-only'])).toEqual({ mode: 'catalog' });
  });

  it('a catalog-only run creates no tenant, key or mock models', async () => {
    const store = new MemoryStore();
    const result = await seedCatalog(store, { mock: false });
    expect(result.models).toBe(CATALOG.length);
    expect(await store.findTenantByName(DEV_TENANT)).toBeNull();
    expect((await store.listModels()).some((m) => m.id.startsWith('mock'))).toBe(false);
    expect((await seedCatalog(store, { mock: false })).prices).toBe(0);
  });
});
