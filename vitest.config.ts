import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Real Postgres/Redis tests run separately: npm run test:db
    exclude: ['tests/db/**', 'node_modules/**'],
    environment: 'node',
    testTimeout: 15_000,
  },
});
