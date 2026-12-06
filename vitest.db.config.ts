import { defineConfig } from 'vitest/config';

/** Tests against real Postgres and Redis. Needs TEST_DATABASE_URL and TEST_REDIS_URL. */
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
