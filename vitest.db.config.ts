import { defineConfig } from 'vitest/config';

/** Tests against real Postgres, Redis, ClickHouse and Qdrant. Needs TEST_DATABASE_URL, TEST_REDIS_URL, TEST_CLICKHOUSE_URL and TEST_QDRANT_URL. */
export default defineConfig({
  test: {
    include: ['tests/db/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['tests/db/globalSetup.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
