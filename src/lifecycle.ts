import type { Server } from 'node:http';
import type { Logger } from './logger.js';
import type { DrainState } from './middleware/draining.js';

/** Open SSE streams register here so shutdown can end them cleanly instead of cutting them. */
export interface StreamRegistry {
  /** `end` must finish the stream (error event + [DONE]) and resolve. Returns an unregister function. */
  registerStream(end: () => Promise<void>): () => void;
}

export interface Lifecycle extends DrainState, StreamRegistry {
  startDraining(): void;
  /** Asks every open stream to end, waiting at most `timeoutMs`. Returns how many there were. */
  endStreams(timeoutMs: number): Promise<number>;
}

export function createLifecycle(): Lifecycle {
  let draining = false;
  const streams = new Set<() => Promise<void>>();
  return {
    isDraining: () => draining,
    startDraining: () => {
      draining = true;
    },
    registerStream(end) {
      streams.add(end);
      return () => streams.delete(end);
    },
    async endStreams(timeoutMs) {
      const open = [...streams];
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([Promise.allSettled(open.map((end) => end())), limit]);
      clearTimeout(timer);
      return open.length;
    },
  };
}

/** How long shutdown waits for streams to write their final event before closing sockets. */
export const STREAM_END_GRACE_MS = 1000;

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
 * 3. Wait for active requests up to timeoutMs. Then end open streams with an error event and
 *    [DONE] (up to STREAM_END_GRACE_MS), and force-close whatever is left.
 * 4. Run hooks; a failing hook is logged and does not stop the others.
 */
export async function gracefulShutdown(opts: ShutdownOptions): Promise<{ forced: boolean }> {
  const { server, lifecycle, logger } = opts;
  lifecycle.startDraining();
  logger.info({ timeoutMs: opts.timeoutMs }, 'shutdown started: draining connections');

  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Keep-alive connections become idle as their requests finish; close them as they do.
  server.closeIdleConnections();
  const idleSweep = setInterval(() => server.closeIdleConnections(), 100);
  idleSweep.unref();

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), opts.timeoutMs);
  });
  const forced = (await Promise.race([closed.then(() => false), timedOut])) === true;
  clearTimeout(timer);
  clearInterval(idleSweep);
  if (forced) {
    // Streams still open get a final error event and [DONE], so clients see why they ended.
    const ended = await lifecycle.endStreams(STREAM_END_GRACE_MS);
    logger.warn({ streamsEnded: ended }, 'shutdown timeout reached: closing remaining connections');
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
