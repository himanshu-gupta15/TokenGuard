import cors from 'cors';
import express, { type Express, type Router } from 'express';
import helmet from 'helmet';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import { jsonBody } from './middleware/bodyLimit.js';
import { rejectWhileDraining, type DrainState } from './middleware/draining.js';
import { errorHandlerWith, notFoundHandler } from './middleware/errorHandler.js';
import type { ErrorReporter } from './observability/sentry.js';
import { requestId } from './middleware/requestId.js';
import { webProxyClient } from './middleware/webProxyClient.js';
import { requestLogger } from './middleware/requestLogger.js';
import { healthRouter, type ComponentCheck } from './routes/health.js';

export interface AppDeps {
  config: Pick<Config, 'BODY_LIMIT' | 'CORS_ORIGINS' | 'TRUST_PROXY' | 'WEB_PROXY_SECRET' | 'READY_CHECK_TIMEOUT_MS'>;
  logger: Logger;
  checks: ComponentCheck[];
  drain: DrainState;
  /** Receives unexpected (500) errors, e.g. Sentry. */
  reportError?: ErrorReporter;
  /** Extra routes mounted after body parsing (used by tests; API routes join here in later phases). */
  routes?: Router[];
}

export function createApp(deps: AppDeps): Express {
  const { config, logger } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY);
  app.use(webProxyClient(config.WEB_PROXY_SECRET));

  app.use(requestId());
  app.use(requestLogger(logger));
  app.use(helmet());
  // Strict CORS: only listed origins get CORS headers. No list means no browser access.
  const allowed = new Set(config.CORS_ORIGINS);
  app.use(cors({ origin: (origin, cb) => cb(null, origin !== undefined && allowed.has(origin)) }));
  // No compression middleware is installed on purpose: compressing SSE buffers events.

  app.use(healthRouter({ checks: deps.checks, timeoutMs: config.READY_CHECK_TIMEOUT_MS, drain: deps.drain, logger }));
  app.use(rejectWhileDraining(deps.drain));
  app.use(jsonBody(config.BODY_LIMIT));

  for (const router of deps.routes ?? []) app.use(router);

  app.use(notFoundHandler);
  app.use(errorHandlerWith(deps.reportError));
  return app;
}
