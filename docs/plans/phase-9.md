# Phase 9 – Web app

## Shape

- `web/`: Next.js (App Router, TypeScript strict) with:
  - Tailwind and shadcn/ui;
  - the Firebase Web SDK (auth only);
  - TanStack Query, Recharts, zod and react-hook-form.
- Its own `Dockerfile` (standalone output) and its own lint, typecheck, unit test and build scripts.
- The browser calls only the web origin. A route handler proxies `/api/*` to the gateway (`GATEWAY_URL`, read at runtime; rewrites would be fixed at build time), so the `__Host-` session cookies are first-party and no CORS is needed. Server components call the gateway directly with the incoming cookies.
- Protected routes are checked twice:
  - the proxy (`proxy.ts`, Next 16's middleware) redirects to `/signin` when there is no session cookie (fast path, no Firebase call);
  - the server layout calls `GET /api/app/me` (the real check, against Firebase and Postgres) and redirects on 401;
  - every API call is still authorized by the gateway.
- Firebase in the browser:
  - `signInWithPopup` (Google, GitHub), email/password;
  - then `getIdToken()` → `POST /api/auth/session`;
  - then `signOut()` locally. The browser keeps no Firebase session: the httpOnly cookie is the session.
  - With `NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST` set, the SDK uses the emulator (dev and e2e).

## Gateway additions (backend for pages that need it)

1. **Playground:** `POST /api/app/orgs/:orgId/playground/chat` (MEMBER).
   - It runs the normal `/v1/chat/completions` handler with an auth context built from the org (key id `playground:<userId>`, so rate limits are per user; the org budget applies).
   - It always streams. Before `[DONE]` it adds one `event: tokenguard` SSE event with what the side panel needs: the redacted messages ("what the model saw"), cache status and similarity, provider and model, fallback, retries, route attempts, tier and reason, TTFT, latency, tokens, cost, cost saved and PII counts.
   - It is refused for disabled orgs.
2. **Usage logs:** `GET /api/app/orgs/:orgId/usage` (MEMBER).
   - Filters: time range, status, model, provider, key, cache status.
   - Keyset pagination (cursor = timestamp + request id), newest first.
   - Rows are usage events: counts and ids, never prompts.
   - Backed by a `UsageLogSource` (ClickHouse plus in-memory), tested by one contract suite.
3. **Provider key test:** `POST /api/app/orgs/:orgId/provider-keys/:provider/test` (ADMIN).
   - It lists models with the org's stored key and reports ok / invalid key / unreachable.
   - The key is never returned or logged.
4. **Super admin:**
   - `GET /api/super/models`, `PUT /api/super/models/:id` (routes in order, for drag-and-drop);
   - `GET` / `POST /api/super/prices` (history, append-only);
   - `GET /api/super/stats` (platform usage).
   - Every change is audited.

## Pages

- **Public:**
  - `/` (landing: savings demo, `baseURL` snippet);
  - `/pricing` (Free; paid "coming soon");
  - `/docs` (quickstart in Node and Python);
  - `/privacy`, `/terms`.
- **Auth:**
  - `/signup`, `/signin` (Google, GitHub, email);
  - `/verify-email` (resend with a 60 s cooldown);
  - `/forgot-password`;
  - `/invite` (reads `#token=`).
  - Firebase error codes map to friendly messages.
- **App:**
  - `/app` → the last org, or `/app/onboarding`;
  - `/app/[orgId]`: overview (24h / 7d / 30d), playground, keys, usage, provider-keys, team, settings.
- **Super admin:** `/admin` (orgs: disable/enable), `/admin/models` (drag-and-drop route order), `/admin/prices` (history, add), `/admin/usage`.

## Quality

- Loading, empty and error states on every data view.
- Responsive layout, dark/light (system default plus a toggle), keyboard-accessible.
- Form labels; `aria-live` for toasts and stream output.
- Playwright e2e runs against the Auth Emulator, the mock provider, the gateway (memory backends with a seeded catalog) and `next start`. Scenarios:
  - sign up and verify (via the emulator's oob codes);
  - onboarding;
  - key shown once, then revoked;
  - playground streaming with the side panel;
  - invite, then accept as another user;
  - role restrictions and the last-owner rule;
  - org isolation (404 page);
  - super admin denied, then allowed;
  - delete account.
- Screenshots of every page in `docs/screenshots/` (light, plus dark for the main pages), taken by a Playwright script and shown in the README.

## Decisions to record

- Proxying `/api` instead of CORS.
- A session cookie instead of the Firebase client session.
- Playground metadata delivered in-band as an SSE event.
- Keyset pagination for usage.
- The static `/dashboard` is removed, because `/admin/usage` and the org overview replace it. `/admin/stats` stays.
