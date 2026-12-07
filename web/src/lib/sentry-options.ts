/**
 * Shared Sentry settings for the browser and the server: off without a DSN, nothing about users
 * or requests collected, every event scrubbed, no breadcrumbs (they hold URLs with org ids and
 * fetch details), errors only (no tracing or replays).
 */
import { scrubEvent, type ScrubbableEvent } from "@/lib/scrub";

export const sentryBase = {
  tracesSampleRate: 0,
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    stackFrameVariables: false,
  },
  beforeSend<T extends ScrubbableEvent>(event: T): T {
    scrubEvent(event);
    return event;
  },
  beforeBreadcrumb: () => null,
};
