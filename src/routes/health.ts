import { Router } from 'express';
import type { Logger } from '../logger.js';
import type { DrainState } from '../middleware/draining.js';
import { asyncHandler } from '../middleware/asyncHandler.js';

export interface ComponentCheck {
  name: string;
  /** If a critical component is down, /ready returns 503. Otherwise it reports "degraded" with 200. */
  critical: boolean;
  check: (signal: AbortSignal) => Promise<void>;
}

export interface ComponentStatus {
  status: 'up' | 'down';
  critical: boolean;
  latency_ms: number;
  error?: 'timeout' | 'unavailable';
}

export async function runCheck(
  component: ComponentCheck,
  timeoutMs: number,
  logger: Logger,
): Promise<ComponentStatus> {
  const started = performance.now();
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('timeout');
    }, timeoutMs);
  });
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const outcome = await Promise.race([component.check(controller.signal).then(() => 'ok' as const), timeout]);
    if (outcome === 'timeout') {
      logger.warn({ component: component.name, timeoutMs }, 'readiness check timed out');
      return { status: 'down', critical: component.critical, latency_ms: elapsed(), error: 'timeout' };
    }
    return { status: 'up', critical: component.critical, latency_ms: elapsed() };
  } catch (err) {
    logger.warn(
      { component: component.name, error: err instanceof Error ? err.message : String(err) },
      'readiness check failed',
    );
    return { status: 'down', critical: component.critical, latency_ms: elapsed(), error: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

export interface HealthDeps {
  checks: ComponentCheck[];
  timeoutMs: number;
  drain: DrainState;
  logger: Logger;
}

export function healthRouter(deps: HealthDeps): Router {
  const router = Router();

  // Root: a short description so opening the gateway in a browser explains what it is.
  router.get('/', (_req, res) => {
    res.json({
      name: 'TokenGuard',
      description: 'OpenAI-compatible LLM gateway',
      status: 'ok',
      endpoints: {
        health: '/health',
        ready: '/ready',
        chat_completions: 'POST /v1/chat/completions',
        models: 'GET /v1/models',
      },
    });
  });

  // Liveness: the process is up and serving HTTP. Never depends on other services.
  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Readiness: reports each dependency. Non-critical outages give 200 "degraded" because the
  // gateway can still serve (caches and rate limits fail open); critical ones or draining give 503.
  router.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      const results = await Promise.all(deps.checks.map((c) => runCheck(c, deps.timeoutMs, deps.logger)));
      const components: Record<string, ComponentStatus> = {};
      deps.checks.forEach((c, i) => {
        const result = results[i];
        if (result) components[c.name] = result;
      });

      const draining = deps.drain.isDraining();
      const criticalDown = results.some((r) => r.status === 'down' && r.critical);
      const anyDown = results.some((r) => r.status === 'down');
      const status = draining ? 'draining' : criticalDown ? 'not_ready' : anyDown ? 'degraded' : 'ready';
      res.setHeader('Cache-Control', 'no-store');
      res.status(draining || criticalDown ? 503 : 200).json({ status, components });
    }),
  );

  return router;
}
