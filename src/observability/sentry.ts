/**
 * Error reporting to Sentry, only when SENTRY_DSN is set. Only unexpected errors are sent (the
 * 5xx path of the error handler, crashes); every event goes through scrubEvent first. Automatic
 * instrumentation is off: no HTTP breadcrumbs or request capture, so URLs, headers and bodies
 * never reach Sentry by accident.
 */
import * as Sentry from '@sentry/node';
import type { Request } from 'express';
import type { Logger } from '../logger.js';
import { scrubEvent, scrubUrl } from './scrub.js';

export type ErrorReporter = (err: unknown, req?: Request) => void;

export interface SentryOptions {
  dsn: string | undefined;
  environment: string;
  release: string | undefined;
}

export function initSentry(options: SentryOptions, logger: Logger): { report: ErrorReporter; flush: () => Promise<void> } | null {
  if (!options.dsn) return null;
  Sentry.init({
    dsn: options.dsn,
    environment: options.environment,
    release: options.release,
    // Collect nothing about requests or users. Stack-frame variables are off too: locals can hold
    // prompts, API keys or provider keys. AI inputs and outputs are prompts and answers.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    tracesSampleRate: 0,
    defaultIntegrations: false,
    integrations: [Sentry.onUncaughtExceptionIntegration(), Sentry.onUnhandledRejectionIntegration(), Sentry.linkedErrorsIntegration(), Sentry.dedupeIntegration()],
    beforeSend: (event) => {
      scrubEvent(event);
      return event;
    },
    beforeBreadcrumb: () => null,
  });
  logger.info({ environment: options.environment }, 'error reporting to Sentry is on');
  const report: ErrorReporter = (err, req) => {
    Sentry.withScope((scope) => {
      if (req) {
        // The route pattern and request id, never the raw URL with ids, query or body.
        scope.setTag('route', req.route?.path ? String(req.route.path) : scrubUrl(req.baseUrl + req.path).replace(/[0-9a-f-]{36}/gi, ':id'));
        scope.setTag('method', req.method);
        scope.setTag('request_id', req.requestId);
      }
      Sentry.captureException(err);
    });
  };
  return { report, flush: async () => void (await Sentry.flush(2000)) };
}
