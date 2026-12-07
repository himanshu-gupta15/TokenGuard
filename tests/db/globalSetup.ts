import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { ensureClickHouseSchema } from '../../src/db/clickhouse.js';
import { testAuthEmulatorHost, testClickHouse, testDatabaseUrl, testQdrantUrl, testRedisUrl } from './env.js';

/** Creates the test database if needed and applies all migrations. */
export async function setup(): Promise<void> {
  const url = testDatabaseUrl();
  testRedisUrl();
  testQdrantUrl();
  testAuthEmulatorHost();
  const dbName = new URL(url).pathname.slice(1);
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) await client.query(`CREATE DATABASE "${dbName.replace(/"/g, '')}"`);
  } finally {
    await client.end();
  }
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  await ensureClickHouseSchema(testClickHouse());
}
