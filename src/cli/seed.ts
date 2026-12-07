/**
 * Seeds a development setup (see seedData.ts): the model catalog, mock models and a dummy mock
 * credential when MOCK_PROVIDER_URL is set, and a "dev" tenant with one API key.
 * Safe to run again: nothing is duplicated, and a new key is printed only when one was created.
 * Run: npm run db:seed (or node dist/cli/seed.js in the container).
 * Production: only `--catalog-only` is allowed (models and reference prices; no tenant or key).
 */
import { loadConfig } from '../config.js';
import { SecretBox } from '../crypto/secretBox.js';
import { createPgPool } from '../db/postgres.js';
import { createPrisma } from '../db/prisma.js';
import { PrismaStore } from '../db/prismaStore.js';
import { createLogger } from '../logger.js';
import { DEV_KEY_NAME, DEV_TENANT, seed, seedCatalog, seedMode } from './seedData.js';

const config = loadConfig();
const plan = seedMode(config.NODE_ENV, process.argv.slice(2));
if ('error' in plan) {
  process.stderr.write(`${plan.error}\n`);
  process.exit(1);
}
const logger = createLogger({ level: 'warn' });
const pool = createPgPool(config.DATABASE_URL, logger);
const prisma = createPrisma(pool);

try {
  if (plan.mode === 'catalog') {
    // Never mock models in a catalog-only run, even if MOCK_PROVIDER_URL is set.
    const catalog = await seedCatalog(new PrismaStore(prisma), { mock: false });
    process.stdout.write(`Seeded ${catalog.models} models (${catalog.prices} new price rows). No tenant or key was created.\n`);
  } else {
    await seedFull();
  }
} finally {
  await prisma.$disconnect();
  await pool.end();
}

async function seedFull(): Promise<void> {
  const result = await seed(new PrismaStore(prisma), {
    secretBox: new SecretBox({ 1: config.MASTER_KEY }, 1),
    mock: config.MOCK_PROVIDER_URL !== undefined,
  });
  const lines = [
    `Seeded ${result.models} models (${result.prices} new price rows).`,
    `Tenant "${DEV_TENANT}": ${result.tenantId}${result.tenantCreated ? ' (created)' : ' (already existed)'}`,
  ];
  if (result.tenantDisabled) lines.push(`The "${DEV_TENANT}" tenant is disabled; enable it with PATCH /admin/tenants/{id} to use it. No key created.`);
  else if (result.newKey) lines.push(`API key (shown once, store it now): ${result.newKey}`);
  else lines.push(`Kept the existing "${DEV_KEY_NAME}" (${result.existingKeyPrefix}...). Revoke it to get a new one on the next run.`);
  process.stdout.write(`${lines.join('\n')}\n`);
}
