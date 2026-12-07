/**
 * Seeds a development setup (see seedData.ts): the model catalog, mock models and a dummy mock
 * credential when MOCK_PROVIDER_URL is set, and a "dev" tenant with one API key.
 * Safe to run again: nothing is duplicated, and a new key is printed only when one was created.
 * Run: npm run db:seed (or node dist/cli/seed.js in the container).
 */
import { loadConfig } from '../config.js';
import { SecretBox } from '../crypto/secretBox.js';
import { createPgPool } from '../db/postgres.js';
import { createPrisma } from '../db/prisma.js';
import { PrismaStore } from '../db/prismaStore.js';
import { createLogger } from '../logger.js';
import { DEV_KEY_NAME, DEV_TENANT, seed } from './seedData.js';

const config = loadConfig();
const logger = createLogger({ level: 'warn' });
const pool = createPgPool(config.DATABASE_URL, logger);
const prisma = createPrisma(pool);

try {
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
} finally {
  await prisma.$disconnect();
  await pool.end();
}
