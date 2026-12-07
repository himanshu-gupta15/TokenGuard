import { describe, expect, it } from 'vitest';
import { CATALOG, MOCK_MODELS, seed } from '../../src/cli/seedData.js';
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
