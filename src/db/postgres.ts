import pg from 'pg';
import type { Logger } from '../logger.js';
import type { ComponentCheck } from '../routes/health.js';

/** Shared pg pool. Prisma (Phase 1) will reuse it through @prisma/adapter-pg. */
export function createPgPool(connectionString: string, logger: Logger): pg.Pool {
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 2_000, idleTimeoutMillis: 30_000 });
  pool.on('error', (err) => logger.warn({ error: err.message }, 'postgres idle client error'));
  return pool;
}

export function postgresCheck(pool: pg.Pool, critical: boolean): ComponentCheck {
  return {
    name: 'postgres',
    critical,
    check: async () => {
      await pool.query('SELECT 1');
    },
  };
}
