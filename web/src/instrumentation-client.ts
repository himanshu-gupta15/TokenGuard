/**
 * Browser error reporting (Sentry), only when NEXT_PUBLIC_SENTRY_DSN was set at build time.
 * Uncaught errors only: no breadcrumbs, replays or tracing, and every event is scrubbed. The SDK
 * is loaded on demand, so a build without a DSN ships none of it.
 */
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
if (dsn) {
  void Promise.all([import("@sentry/nextjs"), import("@/lib/sentry-options")]).then(([Sentry, { sentryBase }]) => {
    Sentry.init({
      ...sentryBase,
      dsn,
      environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? process.env.NODE_ENV,
      defaultIntegrations: false,
      integrations: [Sentry.globalHandlersIntegration(), Sentry.linkedErrorsIntegration(), Sentry.dedupeIntegration()],
    });
  });
}
