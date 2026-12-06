import type { Server } from 'node:http';
import type { Logger } from './logger.js';
import type { DrainState } from './middleware/draining.js';

export interface Lifecycle extends DrainState {
  startDraining(): void;
}

export function createLifecycle(): Lifecycle {
  let draining = false;
  return {
    isDraining: () => draining,
    startDraining: () => {
      draining = true;
    },
  };
}

export interface ShutdownHook {
  name: string;
  run: () => Promise<void>;
}

export interface ShutdownOptions {
  server: Server;
  lifecycle: Lifecycle;
  logger: Logger;
  /** Max time to wait for in-flight requests (including streams) before forcing connections closed. */
  timeoutMs: number;
  /** Run in order after HTTP is closed, e.g. flush the usage buffer, then close Redis/Postgres. */
  hooks: ShutdownHook[];
}

/**
 * 1. Mark draining (/ready -> 503, kept-alive requests -> 503 + Connection: close).
 * 2. Stop accepting connections; close idle keep-alive sockets.
 * 3. Wait for active requests up to timeoutMs, then force-close the rest.
 * 4. Run hooks; a failing hook is logged and does not stop the others.
 */
export async function gracefulShutdown(opts: ShutdownOptions): Promise<{ forced: boolean }> {
  const { server, lifecycle, logger } = opts;
  lifecycle.startDraining();
  logger.info({ timeoutMs: opts.timeoutMs }, 'shutdown started: draining connections');

  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), opts.timeoutMs);
  });
  const forced = (await Promise.race([closed.then(() => false), timedOut])) === true;
  clearTimeout(timer);
  if (forced) {
    logger.warn('shutdown timeout reached: closing remaining connections');
    server.closeAllConnections();
    await closed;
  }

  for (const hook of opts.hooks) {
    try {
      await hook.run();
    } catch (err) {
      logger.error({ hook: hook.name, error: err instanceof Error ? err.message : String(err) }, 'shutdown hook failed');
    }
  }
  logger.info({ forced }, 'shutdown complete');
  return { forced };
}
