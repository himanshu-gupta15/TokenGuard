# Deploying TokenGuard

This guide puts TokenGuard in production on managed services:

| Piece | Service | Free plan? |
| --- | --- | --- |
| Web app (`web/`) | [Vercel](https://vercel.com) | Hobby is free but **for non-commercial use only**. A paid product needs Pro. |
| Gateway (Docker) | [Render](https://render.com) (`render.yaml`) or [Railway](https://railway.com) | Render's free instances **sleep after 15 minutes idle**, so the next API call waits for a cold start. Use a paid instance (Render Starter) for an API. Railway has no free plan after its trial (Hobby is a monthly subscription). |
| Postgres | [Neon](https://neon.tech) | Yes. The free plan has limited compute hours and storage per project, enough to start. |
| Redis | [Upstash](https://upstash.com) | Yes, up to a monthly command quota. Each Lua script call counts the commands it runs, and one gateway request uses several Redis commands, so the free quota covers tens of thousands of requests a month, not millions. |
| Vectors (semantic cache) | [Qdrant Cloud](https://cloud.qdrant.io) | Yes: a 1 GB cluster. Free clusters are **suspended after a week without use** and deleted after a few weeks suspended. Only needed if `EMBEDDING_PROVIDER` is not `none`. |
| Usage analytics | [ClickHouse Cloud](https://clickhouse.com/cloud) | **No free tier**: a 30-day trial, then paid (the smallest tier is tens of dollars a month). Alternative: self-host ClickHouse with a persistent disk (also paid on Render or Railway). |
| Errors | [Sentry](https://sentry.io) | Yes: the free Developer plan. |
| Auth | [Firebase Authentication](https://firebase.google.com/products/auth) | Yes (Spark plan) for Google, GitHub and email/password sign-in. |
| Uptime checks | [UptimeRobot](https://uptimerobot.com) or [Better Stack](https://betterstack.com) | Yes: the free plans check every few minutes. |

Free-plan limits change often. Check each provider's pricing page before you rely on them.

> **What it costs at the minimum:** Render Starter plus ClickHouse after its trial, plus Vercel Pro if TokenGuard is a commercial product. Everything else can start free. Without ClickHouse the gateway still serves requests, but usage logs, statistics and budget rebuilds need it, and events pile up in memory and Redis until it is reachable (see `USAGE_BUFFER_MAX` and `USAGE_SPILL_MAX`).

The domains below are examples: replace `app.example.com` with your web domain and `api.example.com` with your gateway domain.

---

## 1. Generate the secrets

On your machine, generate these three values and keep them in a password manager. They go into the hosts' dashboards, never into git.

```bash
openssl rand -hex 32   # ADMIN_TOKEN
openssl rand -hex 32   # MASTER_KEY: encrypts provider keys. If you lose it, every stored provider key must be entered again.
openssl rand -hex 32   # WEB_PROXY_SECRET: the same value goes into the gateway and the web app
```

## 2. Firebase

Follow [firebase-production.md](firebase-production.md). You come back with:

- the web config: `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`;
- the project id (`FIREBASE_PROJECT_ID`) and a service account key, as one line of JSON (`FIREBASE_SERVICE_ACCOUNT_JSON`).

## 3. Postgres (Neon)

1. Create a project. Pick a region close to where the gateway will run (for Render's Oregon region, AWS us-west-2).
2. Copy the **direct** connection string (turn off "Connection pooling" in the connect dialog) and keep `sslmode=require`.
   This is `DATABASE_URL`.
   - The gateway keeps its own small connection pool.
   - Prisma migrations need a direct connection: they take a lock that a transaction-mode pooler does not keep.
3. Nothing else to do: migrations run on every deploy (step 7).

## 4. Redis (Upstash)

1. Create a **Redis** database (Regional, in the same region as the gateway). Turn on TLS (the default).
2. Copy the `rediss://default:<password>@<host>:6379` URL. This is `REDIS_URL`.
3. TokenGuard does not support Redis Cluster. Upstash's regular databases are not clusters, so they work.
4. Under **Eviction**, leave eviction off. Rate-limit windows and budget counters must not be evicted early.

## 5. Qdrant Cloud (optional: semantic cache)

Skip this step if `EMBEDDING_PROVIDER=none` (the exact cache in Redis still works).

1. Create a free cluster, then an API key for it.
2. `QDRANT_URL` is the cluster URL (`https://<id>.<region>.cloud.qdrant.io:6333`), and `QDRANT_API_KEY` is the key.
3. Set `EMBEDDING_PROVIDER` to `openai` or `gemini`. After the first deploy, store that provider's gateway-wide key:
   `PUT /admin/provider-credentials/{provider}`.

## 6. ClickHouse Cloud

1. Create a service (the trial starts automatically). Under **Security**, allow connections from anywhere, or from your gateway's outbound IPs if your Render plan has static ones.
2. Create the database with `CREATE DATABASE tokenguard` in the SQL console. The gateway creates its table on start.
3. Set:
   - `CLICKHOUSE_URL=https://<host>:8443`;
   - `CLICKHOUSE_USER=default`;
   - `CLICKHOUSE_PASSWORD` (shown when the service is created);
   - `CLICKHOUSE_DATABASE=tokenguard`.

## 7. The gateway on Render

`render.yaml` describes the service. In Render:

1. Choose **New → Blueprint**, then pick this repository. Render reads `render.yaml` and creates `tokenguard-gateway` (Docker, Starter plan).
2. Fill in the variables marked `sync: false`:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Neon pooled URL (step 3) |
| `REDIS_URL` | Upstash `rediss://` URL (step 4) |
| `QDRANT_URL`, `QDRANT_API_KEY` | step 5. With the semantic cache off, any URL will do (for example `http://localhost:6333`); `/ready` then reports Qdrant as down, with status `degraded` (still 200). |
| `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` | step 6 |
| `MASTER_KEY` | from step 1 |
| `WEB_PROXY_SECRET` | from step 1 (the same value goes to Vercel) |
| `FIREBASE_PROJECT_ID` | step 2 |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | step 2, the whole JSON on one line |
| `WEB_ORIGINS` | `https://app.example.com` (the first origin is used in invite links) |
| `CORS_ORIGINS` | leave empty. SDK calls come from servers, and the web app is same-origin through its proxy. |
| `SENTRY_DSN` | step 9, or leave empty |

`ADMIN_TOKEN` is generated by Render (`generateValue`). Copy it from the dashboard when you need the admin API.

3. Deploy. Each deploy:
   - builds the image (`Dockerfile`);
   - runs `npm run db:migrate` (`prisma migrate deploy`) as the **pre-deploy command**: if a migration fails, the release stops and the previous version keeps serving;
   - starts the new version once `/ready` answers 200 (`healthCheckPath`), then drains the old one. The gateway finishes in-flight requests and streams on SIGTERM (`SHUTDOWN_TIMEOUT_MS`).
4. Add a custom domain (`api.example.com`) under **Settings → Custom Domains**. Render issues the TLS certificate.
5. Load the model catalog once, from **Shell** in the Render dashboard:

   ```bash
   node dist/cli/seed.js --catalog-only
   ```

   This adds the models and reference prices and creates no tenant or key. The full seed (a demo tenant with a key) refuses to run with `NODE_ENV=production`. Check the prices against your providers' current price pages in `/admin/prices` and add new rows where they differ.
6. Store the gateway-wide provider keys you want to offer: `PUT /admin/provider-credentials/{provider}` with `ADMIN_TOKEN`. Organizations can also bring their own keys in the web app.
7. Make yourself super admin, from the same Shell, after you have signed up in the web app:

   ```bash
   node dist/cli/superadmin.js you@example.com
   ```

### TRUST_PROXY and client IPs

Per-IP limits (sign-in attempts and the public demo) need the real client address:

- **API clients** reach the gateway through Render's load balancer, which appends the client address to `X-Forwarded-For`. `TRUST_PROXY=1` takes exactly that entry. An address the client wrote itself comes earlier in the header and is ignored.
- **Browsers** reach `/api/*` through the web app's server, so the load balancer only sees Vercel. The web proxy therefore sends the browser's address in `X-TokenGuard-Client-IP` with `WEB_PROXY_SECRET`, and the gateway accepts that address only when the secret matches. Without the secret, every browser would share one rate limit. The gateway refuses to start in production without `WEB_PROXY_SECRET` when the web app or the demo is on.
- `TRUST_PROXY=true` (trust any header) is refused in production.

### Railway instead of Render

Railway builds the same `Dockerfile`:

1. **New Project → Deploy from GitHub repo**, then select this repository (root directory `/`).
2. **Variables**: the same as the Render table, plus:
   - `NODE_ENV=production`;
   - `PORT=8080`;
   - `TRUST_PROXY=1`;
   - `ADMIN_TOKEN` (from step 1).
3. **Settings → Deploy**:
   - pre-deploy command: `npm run db:migrate`;
   - healthcheck path: `/ready`.
4. Run the catalog seed and the super-admin command with `railway run` or the service shell, as above.

## 8. The web app on Vercel

1. **Add New → Project**, then import this repository. Set **Root Directory** to `web`. Vercel detects Next.js; keep the default build command.
2. Environment variables (Production):

| Variable | Value | When it is read |
| --- | --- | --- |
| `GATEWAY_URL` | `https://api.example.com` | runtime |
| `WEB_PROXY_SECRET` | the same value as the gateway | runtime (server only) |
| `NEXT_PUBLIC_FIREBASE_API_KEY` | step 2 | build |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | step 2 (`<project>.firebaseapp.com`, or your custom auth domain) | build |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | step 2 | build |
| `SENTRY_DSN` | step 9 (web project), optional | runtime |
| `NEXT_PUBLIC_SENTRY_DSN` | the same DSN, optional | build |

**Never set `NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST` in production.** It points the app at the emulator, and the CSP would allow plain-http connections to it.

`NEXT_PUBLIC_*` values are compiled into the bundle. After changing one, redeploy.

3. Deploy, then add `app.example.com` under **Settings → Domains**.
4. Add `app.example.com` to Firebase's **authorized domains** (see the Firebase checklist).
5. **Streams and function time limits.** The `/api` proxy runs as a Vercel function, so a playground answer that streams for longer than the function's maximum duration is cut off. The default is enough for normal answers; see Vercel's function duration settings if you need longer. API clients that call the gateway directly are not affected.

The web app also builds as a Docker image (`web/Dockerfile`, Next.js standalone), for hosts other than Vercel. Pass the `NEXT_PUBLIC_*` values as build arguments.

## 9. Sentry (optional)

1. Create two projects: **Node.js** (the gateway) and **Next.js** (the web app). Copy each DSN.
2. Set the DSNs:
   - gateway: `SENTRY_DSN`;
   - web app: `SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_DSN`.

   Optionally set `SENTRY_ENVIRONMENT` (default: `production`, or Vercel's environment name).
3. What is sent:
   - only unexpected errors (HTTP 500). Client errors and deliberate 503s are not sent.
   - each event is scrubbed before it leaves:
     - no request bodies, cookies, headers, query strings, IP addresses or user data;
     - no breadcrumbs (they could hold URLs and console text);
     - API keys, provider keys, bearer tokens, JWTs, emails, card numbers and long digit runs are replaced in messages and exception values.
   - performance tracing is off.
   - the release is the commit SHA on Render and Railway.

## 10. Health and uptime checks

| URL | What it checks |
| --- | --- |
| `https://api.example.com/health` | the gateway process is up (always 200 while it serves HTTP) |
| `https://api.example.com/ready` | Postgres is reachable (503 if not), plus Redis, Qdrant and ClickHouse as `degraded` (200) |
| `https://app.example.com/healthz` | the web server is up and can reach the gateway (`503 degraded` if not) |

In UptimeRobot or Better Stack, create HTTP monitors for `/ready` and `/healthz`, alerting on any non-2xx response. Use a 5-minute interval on free plans.

## 11. Public demo (optional)

A playground on the website that works without signing in.

1. On the gateway, set `DEMO_MODE=true`. Also set `DEMO_MODELS` to one or more cheap model ids from the catalog, for example `llama-3.1-8b` or `auto` (needs the `ROUTING_*_MODELS` tiers).
2. The defaults are strict:

| Limit | Default |
| --- | --- |
| Requests per IP per minute | 5 |
| Requests per IP per day | 30 |
| `max_tokens` | 256 |
| Characters per conversation | 2,000 |
| Monthly budget of the demo org | $5 |

   - PII redaction is always on, and system prompts are refused.
   - Change the limits with the `DEMO_*` variables.
3. The demo runs on an organization called "Public demo", created on first use. It uses the gateway-wide provider keys. To stop the demo at once, disable that org in `/admin`. To switch the demo off for good, set `DEMO_MODE=false` and redeploy.
4. The landing page shows **Try it live** within a minute of the gateway reporting the demo as on.

## 12. Billing, email and SSO (optional)

Without the `RAZORPAY_*` variables, billing is off: the pricing page shows the plans, and "Upgrade" explains that billing is not set up.

**Razorpay (test mode first)**

1. Create a Razorpay account. In **Test mode**, go to **Account & Settings → API keys** and generate a key. Set `RAZORPAY_KEY_ID` (`rzp_test_…`) and `RAZORPAY_KEY_SECRET` on the gateway.
2. Create the plans: run `node dist/cli/billingPlans.js` in the gateway's shell (or `npm run billing:plans` locally with the same keys). Set the two `RAZORPAY_PLAN_TEAM_MONTHLY` / `RAZORPAY_PLAN_TEAM_YEARLY` lines it prints.
3. **Webhooks → Add new webhook:** URL `https://api.example.com/api/billing/razorpay/webhook`, a long random secret, and every `subscription.*` event. Set the same secret as `RAZORPAY_WEBHOOK_SECRET`.
4. Set `BILLING_LEGAL_NAME`, `BILLING_ADDRESS` and, if registered, `BILLING_GSTIN` (printed on invoices).
5. Redeploy and try it: upgrade with a [Razorpay test card](https://razorpay.com/docs/payments/payments/test-card-details/), check that the org is on Team, download the invoice, switch interval, cancel. In the Razorpay dashboard you can also see each webhook delivery and its response.

**Going live** (only when you mean to charge): activate the Razorpay account (KYC). Then, in Live mode, repeat steps 1–3 with live keys, plans and webhook, and set `RAZORPAY_LIVE_MODE=true`. The gateway refuses live keys without that flag, and the flag without live keys.

**Email (Resend)**

1. Create a Resend account, add and verify your sending domain (DNS records).
2. Create an API key with sending access. Set `RESEND_API_KEY`, `EMAIL_FROM` (for example `TokenGuard <noreply@example.com>`) and `SALES_NOTIFY_EMAIL` (where "Contact sales" requests go).

Without Resend, nothing is emailed: invite links are shown in the app, and contact requests are only in `/admin/contact`.

**SSO**

1. In the Firebase console, upgrade Authentication to **Identity Platform** (needs a billing account on the project).
2. Set `SSO_ENABLED=true` on the gateway and `NEXT_PUBLIC_SSO_ENABLED=true` on the web app (a build-time value: redeploy).
3. Each Team owner then verifies their domain and connects their provider in **Settings**.

**Jobs.** With `JOBS_ENABLED=true` (the default), the gateway runs the hourly billing reconcile and the daily usage retention. A Redis lock makes sure one instance runs each job at a time.

## 13. Before you announce it

Go through the [production checklist in the README](../README.md#production-checklist).
