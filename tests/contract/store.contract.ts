/** Store behavior both MemoryStore and PrismaStore must have. */
import { beforeEach, describe, expect, it } from 'vitest';
import { generateApiKey } from '../../src/crypto/apiKeys.js';
import { ConflictError, NotFoundError, type ModelInput, type ModelRoute, type Store } from '../../src/db/store.js';

const sealed = (n: number) => ({
  ciphertext: Buffer.from(`ct-${n}`),
  iv: Buffer.alloc(12, n),
  authTag: Buffer.alloc(16, n),
  keyVersion: 1,
});

const route = (upstreamModel: string, overrides: Partial<ModelRoute> = {}): ModelRoute => ({
  provider: 'mock',
  upstreamModel,
  contextWindow: 8192,
  maxOutputTokens: null,
  supportsTools: false,
  supportsVision: false,
  supportsJsonMode: false,
  ...overrides,
});

const model = (id: string, overrides: Partial<ModelInput> = {}): ModelInput => ({
  id,
  enabled: true,
  routes: [route(`${id}-up`)],
  ...overrides,
});

export function defineStoreContract(name: string, setup: () => Promise<Store>) {
  describe(`store contract (${name})`, () => {
    let store: Store;
    beforeEach(async () => {
      store = await setup();
    });

    it('creates tenants and changes their status', async () => {
      const t = await store.createTenant('acme');
      expect(t).toMatchObject({ name: 'acme', status: 'active' });
      expect(await store.setTenantStatus(t.id, 'disabled')).toMatchObject({ status: 'disabled' });
      expect(await store.getTenant(t.id)).toMatchObject({ status: 'disabled' });
      expect(await store.setTenantStatus('00000000-0000-4000-8000-000000000000', 'disabled')).toBeNull();
      expect(await store.getTenant('not-a-uuid')).toBeNull();
    });

    it('renames and lists tenants (newest first); new tenants are not deleted', async () => {
      const a = await store.createTenant('first');
      await new Promise((r) => setTimeout(r, 5));
      const b = await store.createTenant('second');
      expect(a.deletedAt).toBeNull();
      expect(await store.renameTenant(a.id, 'renamed')).toMatchObject({ id: a.id, name: 'renamed' });
      expect(await store.renameTenant('00000000-0000-4000-8000-000000000000', 'x')).toBeNull();
      expect(await store.renameTenant('not-a-uuid', 'x')).toBeNull();
      const ids = (await store.listTenants()).map((t) => t.id);
      expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    });

    it('sets tenant budgets and key limits (only the fields given), and returns them with the key', async () => {
      const t = await store.createTenant('acme');
      expect(t.monthlyBudgetUsd).toBeNull();
      expect(await store.updateTenantSettings(t.id, { monthlyBudgetUsd: 99.123456 })).toMatchObject({ monthlyBudgetUsd: 99.123456, cacheSimilarityThreshold: null });
      // Only the given fields change.
      expect(await store.updateTenantSettings(t.id, { cacheSimilarityThreshold: 0.9 })).toMatchObject({ monthlyBudgetUsd: 99.123456, cacheSimilarityThreshold: 0.9, piiEnabled: null, piiDetectors: [] });
      expect(await store.updateTenantSettings(t.id, { piiEnabled: true, piiDetectors: ['EMAIL', 'PAN'] })).toMatchObject({ cacheSimilarityThreshold: 0.9, piiEnabled: true, piiDetectors: ['EMAIL', 'PAN'] });
      expect(await store.updateTenantSettings('00000000-0000-4000-8000-000000000000', { monthlyBudgetUsd: 1 })).toBeNull();
      const key = generateApiKey();
      const created = await store.createApiKey({ tenantId: t.id, name: 'k', prefix: key.prefix, keyHash: key.hash, allowedModels: [], expiresAt: null, rpmLimit: 5 });
      expect(created).toMatchObject({ rpmLimit: 5, tpmLimit: null, monthlyBudgetUsd: null });
      expect(await store.updateApiKeyLimits(created.id, { tpmLimit: 1000, monthlyBudgetUsd: 2.5 })).toMatchObject({
        rpmLimit: 5,
        tpmLimit: 1000,
        monthlyBudgetUsd: 2.5,
      });
      expect(await store.updateApiKeyLimits(created.id, { rpmLimit: null })).toMatchObject({ rpmLimit: null, tpmLimit: 1000 });
      expect(await store.updateApiKeyLimits('00000000-0000-4000-8000-000000000000', { rpmLimit: 1 })).toBeNull();
      expect(await store.findKeyByHash(key.hash)).toMatchObject({ tpmLimit: 1000, monthlyBudgetUsd: 2.5, tenantBudgetUsd: 99.123456, tenantCacheThreshold: 0.9, tenantPiiEnabled: true, tenantPiiDetectors: ['EMAIL', 'PAN'] });
    });

    it('appends model prices, rejects a duplicate effective date, and lists them in order', async () => {
      const base = { provider: 'groq', upstreamModel: 'llama', inputPerMTok: 0.59, outputPerMTok: 0.79 };
      await store.addModelPrice({ ...base, effectiveFrom: new Date('2026-02-01T00:00:00Z') });
      await store.addModelPrice({ ...base, inputPerMTok: 0.5, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
      await store.addModelPrice({ provider: 'gemini', upstreamModel: 'flash', inputPerMTok: 0.3, outputPerMTok: 2.5, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
      await expect(store.addModelPrice({ ...base, effectiveFrom: new Date('2026-02-01T00:00:00Z') })).rejects.toBeInstanceOf(ConflictError);
      const rows = await store.listModelPrices();
      expect(rows.map((r) => [r.provider, r.inputPerMTok, r.effectiveFrom.toISOString().slice(0, 10)])).toEqual([
        ['gemini', 0.3, '2026-01-01'],
        ['groq', 0.5, '2026-01-01'],
        ['groq', 0.59, '2026-02-01'],
      ]);
      expect(rows[2]).toMatchObject({ outputPerMTok: 0.79, upstreamModel: 'llama' });
    });

    it('stores keys by hash only and finds them with the tenant status', async () => {
      const t = await store.createTenant('acme');
      const key = generateApiKey();
      const created = await store.createApiKey({
        tenantId: t.id,
        name: 'k',
        prefix: key.prefix,
        keyHash: key.hash,
        allowedModels: ['a', 'b'],
        expiresAt: null,
      });
      expect(JSON.stringify(created)).not.toContain(key.plaintext);
      expect(await store.findKeyByHash(key.hash)).toMatchObject({
        id: created.id,
        tenantStatus: 'active',
        allowedModels: ['a', 'b'],
        revokedAt: null,
      });
      expect(await store.findKeyByHash(generateApiKey().hash)).toBeNull();
      expect(await store.listApiKeys(t.id)).toHaveLength(1);
    });

    it('creating a key for a missing tenant throws NotFoundError', async () => {
      const key = generateApiKey();
      await expect(
        store.createApiKey({ tenantId: '00000000-0000-4000-8000-000000000000', name: 'k', prefix: key.prefix, keyHash: key.hash, allowedModels: [], expiresAt: null }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('revoking keeps the first revocation time', async () => {
      const t = await store.createTenant('acme');
      const key = generateApiKey();
      const created = await store.createApiKey({ tenantId: t.id, name: 'k', prefix: key.prefix, keyHash: key.hash, allowedModels: [], expiresAt: null });
      const first = await store.revokeApiKey(created.id);
      await new Promise((r) => setTimeout(r, 5));
      const second = await store.revokeApiKey(created.id);
      expect(first?.revokedAt).toBeInstanceOf(Date);
      expect(second?.revokedAt?.getTime()).toBe(first?.revokedAt?.getTime());
      expect(await store.revokeApiKey('00000000-0000-4000-8000-000000000000')).toBeNull();
    });

    it('upserts provider credentials: one gateway-wide and one per tenant per provider', async () => {
      const t1 = await store.createTenant('a');
      const t2 = await store.createTenant('b');
      await store.upsertProviderCredential({ provider: 'openai', tenantId: null, ...sealed(1) });
      await store.upsertProviderCredential({ provider: 'openai', tenantId: null, ...sealed(2) }); // replaces
      await store.upsertProviderCredential({ provider: 'openai', tenantId: t1.id, ...sealed(3) });
      await store.upsertProviderCredential({ provider: 'openai', tenantId: t2.id, ...sealed(4) });
      await store.upsertProviderCredential({ provider: 'openai', tenantId: t1.id, ...sealed(5) }); // replaces

      const rows = await store.listProviderCredentials();
      expect(rows).toHaveLength(3);
      const byTenant = (id: string | null) => rows.find((r) => r.tenantId === id)!;
      expect(byTenant(null).ciphertext.toString()).toBe('ct-2');
      expect(byTenant(t1.id).ciphertext.toString()).toBe('ct-5');
      expect(byTenant(t2.id).ciphertext.toString()).toBe('ct-4');
      expect(byTenant(null).iv).toEqual(Buffer.alloc(12, 2));
      expect(byTenant(null).keyVersion).toBe(1);

      expect(await store.deleteProviderCredential('openai', null)).toBe(true);
      expect(await store.deleteProviderCredential('openai', null)).toBe(false);
      expect(await store.listProviderCredentials()).toHaveLength(2);
    });

    it('finds the oldest tenant by exact name', async () => {
      expect(await store.findTenantByName('dev')).toBeNull();
      const first = await store.createTenant('dev');
      await new Promise((r) => setTimeout(r, 5));
      await store.createTenant('dev');
      await store.createTenant('Dev');
      expect((await store.findTenantByName('dev'))?.id).toBe(first.id);
      expect(await store.findTenantByName('de')).toBeNull();
    });

    it('rejects a credential for a missing tenant', async () => {
      await expect(
        store.upsertProviderCredential({ provider: 'openai', tenantId: '00000000-0000-4000-8000-000000000000', ...sealed(1) }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('upserts and lists models', async () => {
      await store.upsertModel(model('b-model'));
      await store.upsertModel(model('a-model', { routes: [route('a-up', { supportsTools: true })] }));
      await store.upsertModel(model('b-model', { enabled: false, routes: [route('b-model-up', { contextWindow: 4096 })] }));
      const models = await store.listModels();
      expect(models.map((m) => m.id)).toEqual(['a-model', 'b-model']);
      expect(models[1]).toMatchObject({ enabled: false, routes: [{ contextWindow: 4096, upstreamModel: 'b-model-up' }] });
      expect(models[0]?.routes[0]?.supportsTools).toBe(true);
    });

    it('keeps a fallback chain in order, with per-route capabilities', async () => {
      const routes = [
        route('primary', { provider: 'groq' }),
        route('meta-llama/llama-3.3-70b-instruct', { provider: 'openrouter', maxOutputTokens: 4096 }),
        route('gemini-2.5-flash', { provider: 'gemini', contextWindow: 1_048_576, supportsVision: true }),
      ];
      const saved = await store.upsertModel(model('chain', { routes }));
      expect(saved.routes).toEqual(routes);
      expect((await store.listModels())[0]?.routes).toEqual(routes);
    });

    it('replaces the whole chain on upsert (shorter or reordered lists leave nothing behind)', async () => {
      await store.upsertModel(model('chain', { routes: [route('a'), route('b'), route('c')] }));
      await store.upsertModel(model('chain', { routes: [route('c'), route('a')] }));
      expect((await store.listModels())[0]?.routes.map((r) => r.upstreamModel)).toEqual(['c', 'a']);
    });

    it('stores model ids that contain slashes', async () => {
      await store.upsertModel(model('openrouter/meta-llama/llama-3.3-70b:free'));
      expect((await store.listModels()).map((m) => m.id)).toEqual(['openrouter/meta-llama/llama-3.3-70b:free']);
    });
  });
}
