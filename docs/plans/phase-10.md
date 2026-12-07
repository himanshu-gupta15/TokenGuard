# Phase 10 – Production readiness & deployment

## Hosting target

| Piece | Host | Free? |
| --- | --- | --- |
| Web app (`web/`) | Vercel | Hobby is non-commercial only: a paid product needs Pro |
| Gateway (Docker) | Render (`render.yaml`) or Railway | Free Render instances sleep after 15 min idle: use a paid instance for an API |
| Postgres | Neon | Free plan is enough to start |
| Redis | Upstash (TLS, `rediss://`) | Free plan: 500K commands/month; Lua is billed per call inside the script |
| Vectors | Qdrant Cloud | Free 1 GB cluster, suspended after a week without use |
| Usage analytics | ClickHouse Cloud | No free tier (30-day trial): paid, or self-host ClickHouse |
| Errors | Sentry | Free developer plan |
| Auth | Firebase Authentication | Free (Spark) for Google, GitHub and email/password |

The guide lives in `docs/deploy.md`; nothing is deployed from here (that needs the user's accounts).

## Security

- **Web headers.**
  - Content-Security-Policy with a per-request nonce, set in `proxy.ts` for every page (`'strict-dynamic'`, no inline scripts without the nonce). `connect-src` and `frame-src` list only Firebase Auth, the emulator in development, and the Sentry ingest host when it is configured.
  - Also: HSTS (2 years, preload-ready), `frame-ancestors 'none'`, nosniff, a strict Referrer-Policy, a Permissions-Policy, and COOP `same-origin-allow-popups` (Firebase sign-in popups need the opener).
  - The CSP builder is a pure function with unit tests; the e2e suite fails on any CSP violation in the console.
- **Gateway.**
  - Helmet's headers (HSTS included) stay.
  - In production, `CORS_ORIGINS` and `WEB_ORIGINS` must be `https://` origins.
  - `TRUST_PROXY` accepts a hop count or a list of subnets, not only `true` (which trusts a header any client can send).
  - The web proxy passes the browser's IP with a shared `WEB_PROXY_SECRET` (`X-TokenGuard-Client-IP`). Without it, per-IP limits would see only the web server. Required in production when the web app or the demo is on.
- **Secrets only in the environment.** Nothing new is stored in files. `.env*` stays ignored, and the deploy configs reference variables by name only.

## Observability

- Sentry for the gateway (`@sentry/node`) and the web app (`@sentry/nextjs`), each off unless a DSN is set.
- PII scrubbing in `beforeSend` and `beforeBreadcrumb`:
  - no request bodies, cookies, auth headers, query strings or URL fragments (invite tokens travel in `#token=`);
  - no user email or IP (Sentry's `dataCollection` switched off);
  - messages pass through the same key and email patterns as the log redaction.
- Only unexpected (5xx) errors are reported; 4xx are client mistakes.
- Tests check the scrubber directly. No test sends anything to Sentry.

## Deploy

- **Migrations on deploy:** Render's `preDeployCommand` runs `npm run db:migrate` in the release image, so a failed migration stops the release. The image therefore includes the Prisma CLI and `prisma/`. Compose already has a `migrate` service.
- **Seed in development only:** `db:seed` refuses `NODE_ENV=production`.
- **Health:**
  - gateway `/health` (liveness) and `/ready` (Postgres critical);
  - web `/healthz` (the web server, and whether it can reach the gateway, for uptime monitors).
  - The guide sets up a free uptime monitor on both.

## Demo mode

`DEMO_MODE=true` exposes a public playground without sign-in:
- `GET /api/demo` (config) and `POST /api/demo/chat`;
- it runs on a demo org (created on start, named by `DEMO_ORG_NAME`) with strict limits:
  - per-IP requests per minute and per day;
  - a model allowlist (default: `auto` only);
  - `max_tokens` and prompt-length caps;
  - the org's monthly budget;
  - PII redaction forced on, and no system prompts.
- The web app shows a "Try it live" demo page when the gateway says demo mode is on.
- Tests cover every limit and that demo traffic is isolated from other orgs.

## Docs

- `docs/deploy.md`: step by step, with every account and variable.
- `docs/firebase-production.md`: the Firebase production checklist (authorized domains, email templates, GitHub OAuth app, password policy, App Check as an option).
- README: a "Production checklist" section, plus updated Features and Known limitations.
- DECISIONS: Phase 10.
