import { beforeEach, describe, expect, it } from 'vitest';
import { PrismaStore } from '../../src/db/prismaStore.js';
import { pool, prisma, resetDatabases } from './helpers.js';

const insertCredential = (provider: string, tenantId: string | null) =>
  pool.query(
    `INSERT INTO "ProviderCredential" ("id","provider","tenantId","ciphertext","iv","authTag","updatedAt")
     VALUES (gen_random_uuid(), $1, $2, '\\x00', '\\x00', '\\x00', now())`,
    [provider, tenantId],
  );

describe('ProviderCredential constraints (migration SQL)', () => {
  const store = new PrismaStore(prisma);
  beforeEach(resetDatabases);

  it('allows only one gateway-wide (tenantId NULL) credential per provider', async () => {
    await insertCredential('openai', null);
    // The compound @@unique alone would accept this, because NULLs are distinct in Postgres.
    await expect(insertCredential('openai', null)).rejects.toThrow(/ProviderCredential_provider_global_key/);
    await insertCredential('groq', null); // other providers are unaffected
  });

  it('still allows one credential per tenant per provider, next to the global one', async () => {
    const a = await store.createTenant('a');
    const b = await store.createTenant('b');
    await insertCredential('openai', null);
    await insertCredential('openai', a.id);
    await insertCredential('openai', b.id);
    await expect(insertCredential('openai', a.id)).rejects.toThrow(/ProviderCredential_provider_tenantId_key/);
  });

  it('the partial index exists with the expected predicate', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'ProviderCredential_provider_global_key'`,
    );
    expect(rows[0]?.indexdef).toMatch(/UNIQUE INDEX .* \(provider\) WHERE \("tenantId" IS NULL\)/);
  });

  it('deleting a tenant deletes its own credentials instead of making them gateway-wide', async () => {
    const t = await store.createTenant('t');
    await insertCredential('openai', t.id);
    await pool.query('DELETE FROM "Tenant" WHERE id = $1', [t.id]);
    const { rows } = await pool.query('SELECT "tenantId" FROM "ProviderCredential"');
    expect(rows).toEqual([]);
  });

  it('keyVersion defaults to 1', async () => {
    await insertCredential('openai', null);
    const { rows } = await pool.query<{ keyVersion: number }>('SELECT "keyVersion" FROM "ProviderCredential"');
    expect(rows[0]?.keyVersion).toBe(1);
  });
});

describe('model_routes migration', () => {
  it('turns each existing model into a model with one route, keeping every field', async () => {
    const { readFile, readdir } = await import('node:fs/promises');
    const dir = new URL('../../prisma/migrations/', import.meta.url);
    const names = (await readdir(dir)).filter((n) => /^\d+_/.test(n)).sort();
    const init = names.find((n) => n.endsWith('_init'));
    const routes = names.find((n) => n.endsWith('_model_routes'));
    expect(init && routes).toBeTruthy();
    const sql = (name: string) => readFile(new URL(`${name}/migration.sql`, dir), 'utf8');

    // Replay the migrations in a scratch schema on one connection, with old-style rows in between.
    const client = await pool.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS tg_migration_check CASCADE; CREATE SCHEMA tg_migration_check; SET search_path TO tg_migration_check');
      await client.query(await sql(init!));
      await client.query(`
        INSERT INTO "Model" ("id","provider","upstreamModel","contextWindow","maxOutputTokens","supportsTools","supportsVision","supportsJsonMode","enabled","updatedAt")
        VALUES ('gpt-4o', 'openai', 'gpt-4o-2024', 128000, 16384, true, true, true, true, now()),
               ('meta-llama/llama-3.3-70b', 'openrouter', 'meta-llama/llama-3.3-70b-instruct', 131072, NULL, true, false, false, false, now())`);
      await client.query(await sql(routes!));

      const models = await client.query('SELECT "id", "enabled" FROM "Model" ORDER BY "id"');
      expect(models.rows).toEqual([
        { id: 'gpt-4o', enabled: true },
        { id: 'meta-llama/llama-3.3-70b', enabled: false },
      ]);
      const rows = await client.query(
        `SELECT "modelId","position","provider","upstreamModel","contextWindow","maxOutputTokens","supportsTools","supportsVision","supportsJsonMode"
         FROM "ModelRoute" ORDER BY "modelId"`,
      );
      expect(rows.rows).toEqual([
        { modelId: 'gpt-4o', position: 0, provider: 'openai', upstreamModel: 'gpt-4o-2024', contextWindow: 128000, maxOutputTokens: 16384, supportsTools: true, supportsVision: true, supportsJsonMode: true },
        {
          modelId: 'meta-llama/llama-3.3-70b',
          position: 0,
          provider: 'openrouter',
          upstreamModel: 'meta-llama/llama-3.3-70b-instruct',
          contextWindow: 131072,
          maxOutputTokens: null,
          supportsTools: true,
          supportsVision: false,
          supportsJsonMode: false,
        },
      ]);
      // Old columns are gone; a position can only be used once per model; deleting a model deletes its routes.
      const columns = await client.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'tg_migration_check' AND table_name = 'Model'`);
      expect(columns.rows.map((r: { column_name: string }) => r.column_name).sort()).toEqual(['createdAt', 'enabled', 'id', 'updatedAt']);
      await expect(
        client.query(`INSERT INTO "ModelRoute" ("id","modelId","position","provider","upstreamModel","contextWindow") VALUES ('x','gpt-4o',0,'groq','m',1)`),
      ).rejects.toThrow(/ModelRoute_modelId_position_key/);
      await client.query(`DELETE FROM "Model" WHERE "id" = 'gpt-4o'`);
      expect((await client.query(`SELECT count(*)::int AS n FROM "ModelRoute" WHERE "modelId" = 'gpt-4o'`)).rows[0]).toEqual({ n: 0 });
    } finally {
      await client.query('SET search_path TO public; DROP SCHEMA IF EXISTS tg_migration_check CASCADE');
      client.release();
    }
  });
});

describe('Tenant settings constraints (migration SQL)', () => {
  const store = new PrismaStore(prisma);
  beforeEach(resetDatabases);

  it('pii detectors: only known names; empty and NULL switch mean the gateway defaults', async () => {
    const t = await store.createTenant('t');
    expect(await store.getTenant(t.id)).toMatchObject({ piiEnabled: null, piiDetectors: [] });
    await expect(pool.query(`UPDATE "Tenant" SET "piiDetectors" = ARRAY['EMAIL','SSN'] WHERE id = $1`, [t.id])).rejects.toThrow(/Tenant_piiDetectors_known/);
    await pool.query(`UPDATE "Tenant" SET "piiDetectors" = ARRAY['EMAIL','CARD'], "piiEnabled" = false WHERE id = $1`, [t.id]);
    expect(await store.getTenant(t.id)).toMatchObject({ piiEnabled: false, piiDetectors: ['EMAIL', 'CARD'] });
  });

  it('cache similarity threshold must be within 0..1', async () => {
    const t = await store.createTenant('t');
    await expect(pool.query(`UPDATE "Tenant" SET "cacheSimilarityThreshold" = 1.5 WHERE id = $1`, [t.id])).rejects.toThrow(/Tenant_cacheSimilarityThreshold_range/);
  });
});
