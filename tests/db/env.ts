/** Connection strings for the database test suite, with a guard against pointing at real data. */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is required for npm run test:db (e.g. postgresql://tokenguard:tokenguard@localhost:5432/tokenguard_test)');
  const dbName = new URL(url).pathname.slice(1);
  // These tests TRUNCATE tables. Refuse anything that is not clearly a throwaway test database.
  if (!dbName.endsWith('_test')) throw new Error(`TEST_DATABASE_URL must name a database ending in "_test" (got "${dbName}")`);
  return url;
}

export function testRedisUrl(): string {
  const url = process.env.TEST_REDIS_URL;
  if (!url) throw new Error('TEST_REDIS_URL is required for npm run test:db (e.g. redis://localhost:6379/15)');
  const db = new URL(url).pathname.slice(1);
  // FLUSHDB runs between tests: require an explicit, non-default logical database.
  if (!db || db === '0') throw new Error('TEST_REDIS_URL must select a non-zero Redis database, e.g. redis://localhost:6379/15');
  return url;
}

/** e.g. http://tokenguard:tokenguard@localhost:8123/tokenguard_test (user, password, database). */
export function testClickHouse(): { url: string; username: string; password: string; database: string } {
  const raw = process.env.TEST_CLICKHOUSE_URL;
  if (!raw) throw new Error('TEST_CLICKHOUSE_URL is required for npm run test:db (e.g. http://tokenguard:tokenguard@localhost:8123/tokenguard_test)');
  const url = new URL(raw);
  const database = url.pathname.slice(1);
  // These tests TRUNCATE usage_events. Refuse anything that is not clearly a test database.
  if (!database.endsWith('_test')) throw new Error(`TEST_CLICKHOUSE_URL must name a database ending in "_test" (got "${database}")`);
  return {
    url: `${url.protocol}//${url.host}`,
    username: decodeURIComponent(url.username) || 'default',
    password: decodeURIComponent(url.password),
    database,
  };
}

/** e.g. http://localhost:6333. Tests use their own collection prefix and delete it between tests. */
export function testQdrantUrl(): string {
  const url = process.env.TEST_QDRANT_URL;
  if (!url) throw new Error('TEST_QDRANT_URL is required for npm run test:db (e.g. http://localhost:6333)');
  return url;
}

export const TEST_QDRANT_COLLECTION = 'tokenguard_test_cache';
