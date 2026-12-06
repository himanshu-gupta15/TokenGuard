import { Redis } from 'ioredis';
import type { Logger } from '../logger.js';
import type { ComponentCheck } from '../routes/health.js';

/**
 * Commands fail fast while disconnected (no offline queue), so callers can apply their
 * fail_open / fail_closed policy instead of piling up requests behind a dead Redis.
 */
export function createRedis(url: string, logger: Logger): Redis {
  const redis = new Redis(url, {
    lazyConnect: false,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
  });
  let lastErrorLog = 0;
  redis.on('error', (err: Error) => {
    // Reconnect loops emit an error per attempt; log at most every 10s.
    const now = Date.now();
    if (now - lastErrorLog > 10_000) {
      lastErrorLog = now;
      logger.warn({ error: err.message }, 'redis connection error');
    }
  });
  return redis;
}

export function redisCheck(redis: Redis, critical: boolean): ComponentCheck {
  return {
    name: 'redis',
    critical,
    check: async () => {
      await redis.ping();
    },
  };
}
