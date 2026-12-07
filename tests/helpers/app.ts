import { Writable } from 'node:stream';
import type { Router } from 'express';
import { createApp, type AppDeps } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config.js';
import { createLifecycle, type Lifecycle } from '../../src/lifecycle.js';
import { createLogger, type Logger } from '../../src/logger.js';
import type { ComponentCheck } from '../../src/routes/health.js';

export const TEST_ENV = {
  NODE_ENV: 'test',
  REDIS_URL: 'redis://localhost:6379',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  QDRANT_URL: 'http://localhost:6333',
  CLICKHOUSE_URL: 'http://localhost:8123',
  ADMIN_TOKEN: 'a'.repeat(40),
  MASTER_KEY: '11'.repeat(32),
} satisfies NodeJS.ProcessEnv;

export function testConfig(overrides: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ ...TEST_ENV, ...overrides });
}

/** Logger that keeps every line in memory so tests can assert on log contents. */
export function captureLogger(level = 'trace'): { logger: Logger; lines: () => string[] } {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
      cb();
    },
  });
  return { logger: createLogger({ level }, sink), lines: () => lines };
}

export function upCheck(name: string, critical = false): ComponentCheck {
  return { name, critical, check: async () => {} };
}

export function downCheck(name: string, critical = false): ComponentCheck {
  return {
    name,
    critical,
    check: async () => {
      throw new Error(`${name} is down (connection refused)`);
    },
  };
}

/** Never resolves until aborted, like a datastore that accepts the connection but never answers. */
export function hangingCheck(name: string, critical = false): ComponentCheck {
  return {
    name,
    critical,
    check: (signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  };
}

export interface TestApp {
  app: ReturnType<typeof createApp>;
  lifecycle: Lifecycle;
  lines: () => string[];
}

export function buildTestApp(
  options: { env?: NodeJS.ProcessEnv; checks?: ComponentCheck[]; routes?: Router[]; reportError?: AppDeps['reportError'] } = {},
): TestApp {
  const config = testConfig(options.env);
  const { logger, lines } = captureLogger();
  const lifecycle = createLifecycle();
  const deps: AppDeps = { config, logger, checks: options.checks ?? [upCheck('redis')], drain: lifecycle, routes: options.routes, reportError: options.reportError };
  const app = createApp(deps);
  return { app, lifecycle, lines };
}
