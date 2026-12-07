# TokenGuard

Open-source, OpenAI-compatible LLM gateway: point the official OpenAI SDK at TokenGuard by changing only `baseURL` and `apiKey`, and get caching, PII redaction, cost-aware routing, retries/fallbacks, rate limits and usage analytics.

> **Status: phases 0–10 built**: the gateway, accounts, the web app and production readiness (deploy configs, security headers, error reporting, a public demo). Everything below is implemented and tested: `npm test` runs the suite in memory, and `npm run test:db` runs it against real Postgres, Redis, ClickHouse, Qdrant and the Firebase Auth Emulator. Benchmark numbers come from runs on one laptop and are reproducible with the `bench:*` scripts.

## Features

- **Drop-in OpenAI API**: `POST /v1/chat/completions` (streaming and non-streaming, tools, vision, JSON mode), `POST /v1/embeddings` and `GET /v1/models`. It works with the official OpenAI SDK by changing `baseURL` and `apiKey`.
- **Providers**: OpenAI, Groq, OpenRouter and Gemini (translated to and from its own format), plus a configurable mock provider for tests and benchmarks.
- **Reliability**:
  - retries with jittered backoff that honour `Retry-After`;
  - per-model fallback chains and a circuit breaker per credential;
  - connect, first-token, idle and whole-request timeouts;
  - SSE heartbeats, backpressure, and client-disconnect handling;
  - graceful shutdown.
- **Limits and accounting**:
  - per-key RPM/TPM limits (atomic Redis Lua);
  - monthly budgets per key and per tenant;
  - an append-only price table;
  - usage events written asynchronously in batches to ClickHouse, with a memory buffer and Redis spill.
- **Caching**:
  - per-tenant exact cache (Redis) and semantic cache (Qdrant);
  - a number, date, entity, negation and direction guard on semantic hits;
  - single-flight for identical concurrent requests;
  - streamed replay of cached answers;
  - fails open on every backend error.
- **PII redaction**:
  - detects email, Indian mobile numbers, Aadhaar (Verhoeff), PAN and payment cards (Luhn and IIN);
  - redacts before the cache and the provider, including tool calls;
  - restores values in the answer, also when a placeholder is split across stream chunks.
- **Cost-aware routing**: `model: "auto"` picks a cheap, standard or strong tier from the prompt. It moves up a tier for context and capability needs, and moves to another tier on outages.
- **Accounts for the web app** (Firebase Authentication, data in Postgres):
  - Google, GitHub and email/password sign-in, httpOnly session cookies, CSRF protection;
  - organizations with OWNER / ADMIN / MEMBER roles, invites, ownership transfer, account and org deletion;
  - per-org API keys, budgets, provider keys (BYOK) and stats;
  - an audit log, and a super-admin role granted only from the command line.
- **Web app** (`web/`, Next.js): a public site, sign-in pages and a customer app with:
  - an overview, a streaming **playground** that shows what happened (cache, provider, fallback, tier, latency, cost, and the redacted text the model saw);
  - API keys (shown once), usage logs, bring-your-own provider keys, team and settings;
  - a super-admin area (orgs, models with drag-and-drop route order, prices, platform usage).
- **Production readiness**:
  - deploy configs for Render or Railway (gateway) and Vercel (web), with migrations on every deploy;
  - a step-by-step [deploy guide](docs/deploy.md) and a [Firebase checklist](docs/firebase-production.md);
  - a nonce-based Content-Security-Policy, HSTS and other security headers on the web app;
  - Sentry error reporting (optional) for both, scrubbed of keys, tokens and personal data;
  - an optional public **demo** playground (`DEMO_MODE`) with strict per-IP limits.
- **Plans and billing**:
  - Free, Team (₹1,499/month or ₹14,990/year) and Enterprise (custom) plans, defined in one file and enforced by the gateway;
  - Razorpay Subscriptions: a plan becomes active only from a signed webhook (HMAC-SHA256, idempotent, safe with events out of order);
  - billing page with payment history, PDF invoices, monthly↔yearly switch at the next cycle, and cancel at period end;
  - a 7-day grace period after a failed payment; a downgrade never deletes anything;
  - custom PII detectors (RE2, tested live while typing) and plan-based usage retention;
  - SSO (OIDC/SAML through Identity Platform, behind `SSO_ENABLED`) with DNS TXT domain verification;
  - an Enterprise contact form, and email through Resend.
- **Operations**:
  - an admin API for tenants, keys, limits, prices, models, provider keys and cache purges;
  - `GET /admin/stats` for platform numbers;
  - structured logs with request IDs and no prompts or keys;
  - `/health` and `/ready`, Docker Compose, and CI.

## Architecture

```mermaid
flowchart LR
    client["Client<br/>(OpenAI SDK)"] -->|"Bearer tg_live_…"| api

    subgraph gw["TokenGuard (Node.js, stateless; run N replicas)"]
        api["Express API<br/>request id · body limit · helmet"] --> auth["Auth<br/>key hash → tenant"]
        auth --> admit["Admission<br/>RPM/TPM · budgets"]
        admit --> pii["PII redaction"]
        pii --> route["Routing<br/>explicit model or auto tier"]
        route --> cache{"Cache<br/>exact → semantic + guard"}
        cache -->|hit| restore["Restore PII<br/>JSON or SSE replay"]
        cache -->|miss| runner["Fallback runner<br/>retries · circuit breaker · timeouts"]
        runner --> adapters["Provider adapters<br/>OpenAI-style · Gemini"]
        adapters --> restore
        restore --> usage["Usage buffer<br/>batches · spill"]
        dash["/admin/* · /api (web app)"]
    end

    web["Web app (Next.js)<br/>proxies /api same-origin"] -->|"session cookie"| dash
    adapters <--> providers["OpenAI · Groq · OpenRouter · Gemini · mock"]
    auth <-.->|"key cache"| redis[("Redis")]
    admit <-.->|"Lua counters"| redis
    cache <-.->|"exact entries · locks"| redis
    cache <-.->|"vectors + guard text"| qdrant[("Qdrant")]
    auth <-.->|"tenants · keys"| pg[("Postgres")]
    route <-.->|"models · prices · credentials"| pg
    usage -.->|"usage_events"| ch[("ClickHouse")]
    usage -.->|"spill when ClickHouse is down"| redis
    dash -.->|"stats queries"| ch
```

A chat request flows as follows:
1. Authenticate the key and enforce its tenant's status.
2. Check rate limits and reserve budget.
3. Redact PII in every message and tool call.
4. Pick the model, or the tier for `auto`.
5. Look up the cache: the exact key first, then the semantic neighbours with the guard. Identical concurrent requests wait for one leader.
6. On a miss, run the fallback chain with retries, the circuit breaker, timeouts and capability checks.
7. Restore PII in the answer, which is streamed or JSON.
8. Store the answer in the cache if it is cacheable and contains no PII.
9. Queue a usage event; it is written to ClickHouse in batches.

Postgres holds configuration. Redis holds hot state (key cache, counters, exact cache, locks, spill). Qdrant holds semantic cache vectors. ClickHouse holds analytics. Only Postgres is needed for correctness: if Redis, Qdrant or ClickHouse is down, the gateway keeps serving, and each fail-open behaviour is documented below.

## Quick start

```bash
cp .env.example .env          # then set ADMIN_TOKEN and MASTER_KEY (openssl rand -hex 32)
docker compose up -d redis postgres qdrant clickhouse
npm install                   # also generates the Prisma client
npm run db:migrate
npm run mock &                # optional: fake provider on :9090
npm run db:seed               # prints a dev API key once; safe to re-run
npm run dev                   # http://localhost:8080
```

Full stack in Docker (migrations run automatically):

```bash
docker compose --profile mock up -d --build
docker compose exec tokenguard node dist/cli/seed.js
```

Web app, without Docker (in-memory gateway, mock provider, Firebase Auth Emulator; data is lost on exit):

```bash
npm run emulators                      # terminal 1: Auth Emulator on 127.0.0.1:9099
npm run dev:memory                     # terminal 2: gateway on :8787 + mock provider
cd web && cp .env.example .env.local   # GATEWAY_URL=http://127.0.0.1:8787
npm install && npm run dev             # terminal 3: http://localhost:3000
```

Sign up with any email; the verification link is printed in the emulator's log (or open it from the emulator UI). Make yourself a super admin with `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 FIREBASE_PROJECT_ID=demo-tokenguard npm run accounts:superadmin -- you@example.com`.

If a host port is taken, override it, e.g. `TOKENGUARD_PORT=8088 POSTGRES_HOST_PORT=5433 docker compose ...` (see `.env.example`).

## Use it with the OpenAI SDK

Change only `baseURL` and `apiKey`:

```ts
import OpenAI from 'openai';

const client = new OpenAI({ baseURL: 'http://localhost:8080/v1', apiKey: process.env.TOKENGUARD_KEY });
const completion = await client.chat.completions.create({
  model: 'gpt-4o-mini',
  messages: [{ role: 'user', content: 'Hello!' }],
});
```

Streaming works the same way (`stream: true`, then `for await (const chunk of stream)`).

Response headers:

| Header | Meaning |
| --- | --- |
| `x-tokenguard-provider` | Provider that answered (`openai`, `groq`, `openrouter`, `gemini`, `mock`) |
| `x-tokenguard-model` | Upstream model that answered (with a fallback this differs from the requested model's primary) |
| `x-tokenguard-retries` | Retries spent before the answer (all routes together) |
| `x-tokenguard-fallback` | `true` if a route other than the model's first one answered |
| `x-tokenguard-dropped-params` | Params the provider cannot express and that were left out (Gemini), names only |

## Streaming

- SSE with `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`; never compressed. Chunks are OpenAI `chat.completion.chunk` objects and the stream ends with `data: [DONE]`. Gemini streams are translated, including `finish_reason`, tool calls and usage.
- **Fallback is allowed only before the first data chunk is sent to the client.** Until then a failing provider can be retried or replaced by the next route without the client noticing. Once a chunk has been forwarded, switching provider would mix two answers, so a later failure ends the stream with an OpenAI-style error event followed by `data: [DONE]`:

  ```
  data: {"error":{"message":"The upstream provider (groq) failed mid-stream; the response is incomplete. ...","type":"server_error","param":null,"code":"provider_unreachable"}}

  data: [DONE]
  ```

  The OpenAI SDK raises this as an `APIError` after the partial content. Heartbeat comments (`: ping`) do not count as data, so fallback still works after them.
- Response headers are sent with the first chunk. If the first chunk takes longer than the heartbeat interval, a heartbeat sends the headers early; the `x-tokenguard-*` result headers are then missing (the result is not known yet), and errors before the first chunk arrive as an error event instead of a JSON body.
- Heartbeat: `: ping` after `STREAM_HEARTBEAT_MS` (15 s) without any write, so proxies keep the connection open.
- Backpressure: when the client reads slowly, the gateway stops reading from the provider until the client catches up.
- Client disconnects abort the upstream request at once; the request is logged as `client_cancelled` with only the tokens generated so far.
- Usage: the gateway always asks OpenAI-compatible providers for `stream_options.include_usage` (for billing) but forwards the usage chunk only if the client asked for it. If a provider sends no usage, tokens are estimated with a tokenizer and logged as `usageEstimated: true`.

## Reliability

Each model has an ordered list of **routes** (provider + upstream model + capabilities), e.g. `llama-3.3-70b`: groq `llama-3.3-70b-versatile` → openrouter `meta-llama/llama-3.3-70b-instruct` → gemini `gemini-2.5-flash`.

1. **Capability checks first.** Routes that cannot serve the request are skipped before any call: missing tools, vision or JSON mode support, a context window smaller than the prompt plus the requested output, or `max_tokens` above the route's limit. If no route is left, the client gets a 400 (`model_capability_unsupported` or `context_length_exceeded`) explaining why each route was rejected.
2. **Retries** (per route, `RETRY_MAX_RETRIES`, default 2) only for network errors, timeouts, 429 and 5xx; never for 400, 401, 403 or 404. Backoff is exponential with full jitter. A provider's `Retry-After` is respected up to `RETRY_AFTER_MAX_MS`; a longer one moves straight to the next route. No retry starts if it cannot finish before the request deadline.
3. **Fallback** to the next route on any provider failure (including a 200 with a malformed body, auth failures and missing credentials). A provider 400 stops the chain: the request itself is the problem.
4. **Circuit breaker per provider credential**: one circuit for the gateway-wide key of each provider, and one for each tenant's own key, so a tenant whose own key is rate limited does not cut off everyone else. `CIRCUIT_FAILURE_THRESHOLD` failures (network, timeouts, 429, 5xx, malformed) within `CIRCUIT_WINDOW_MS` open it; an open circuit is skipped without a call; after `CIRCUIT_COOLDOWN_MS` one probe at a time is let through and `CIRCUIT_SUCCESS_THRESHOLD` successes close it again. State is per gateway instance.
5. **All routes failed** → 502 `all_providers_failed`, listing every provider/model tried and why (no keys or prompts). Every circuit open → 503 `providers_unavailable` with `Retry-After`. With a single route the specific error is returned (`provider_timeout`, `provider_rate_limited`, ...).

Timeouts (all configurable): `PROVIDER_CONNECT_TIMEOUT_MS` (TCP/TLS connect), `STREAM_TTFT_TIMEOUT_MS` (first chunk), `STREAM_IDLE_TIMEOUT_MS` (gap between chunks), `PROVIDER_TIMEOUT_MS` (one non-streaming attempt) and `REQUEST_TIMEOUT_MS` (the whole request, including retries, fallbacks and the full stream; 504 `request_timeout`).

## Rate limits, budgets and usage

Every request passes **admission once** (never again for retries or fallbacks), after validation and before the first provider call:

- **Rate limits per API key**: requests per minute and tokens per minute, as a Redis sliding window updated atomically by a Lua script (concurrent requests cannot overshoot). Keys without their own limits use `RATE_LIMIT_DEFAULT_RPM` (60) and `RATE_LIMIT_DEFAULT_TPM` (200 000). The token check uses the prompt estimate plus `max_tokens` × `n`; the actual count replaces it when the request ends. Every response carries `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-limit-tokens` and `x-ratelimit-remaining-tokens`; a rejection is 429 `rate_limit_exceeded` (or `request_too_large`) with `Retry-After`.
- **Monthly USD budgets** per key and per tenant (UTC calendar month). The worst-case cost is reserved up front on both; at the end the reservation becomes the actual cost. Over budget: 429 `budget_exceeded` with `Retry-After` until next month.
- **Failed requests cost nothing**: if every provider fails, or a provider rejects the request before generating anything, tokens and money are given back. The request still counts toward the request limit. A cancelled stream pays only for the tokens generated before the disconnect.
- **Redis down**: `RATE_LIMIT_FAILURE_MODE=fail_open` (default) serves without the check and logs a loud warning; `fail_closed` answers 503 `rate_limit_unavailable`.

**Pricing** lives in Postgres (`ModelPrice`: provider, upstream model, input and output USD per million tokens, effective from). Rows are append-only: a price change is a new row, and each request uses the price in effect when it started, so history is never rewritten. A model without a price is billed at a conservative default (`DEFAULT_PRICE_*_PER_MTOK`, else the highest price in the table), never $0, and its events are flagged `price_missing`.

**Usage events** go to the ClickHouse table `usage_events` (created at startup): timestamp, request_id, tenant_id, key_id, key_prefix, requested_model, final_model, provider, route_tier, cache_status, similarity, prompt_tokens, completion_tokens, usage_estimated, cost_usd, cost_saved_usd, price_missing, latency_ms, ttft_ms, gateway_overhead_ms, status, error_code, retries, fallback, stream, pii_counts. Never prompts, responses or keys. `gateway_overhead_ms` is the latency minus the time spent waiting on providers and on the client.

Events are written asynchronously in batches (every second or 500 events). Writing usage never blocks or fails a request. If ClickHouse is down, batches wait in memory (up to `USAGE_BUFFER_MAX` events), then spill to a Redis list (up to `USAGE_SPILL_MAX` events; beyond that the oldest are dropped and counted in an error log), and are retried with backoff. Every batch keeps its id through retries and is inserted with ClickHouse's `insert_deduplication_token`, so a retried batch is never counted twice.

```bash
# Limits and budget for one key (null = back to the default / no budget)
curl -X PATCH localhost:8080/admin/keys/$KEY_ID -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"rpm_limit": 120, "tpm_limit": 500000, "monthly_budget_usd": 25}'
# A new price from now on (append-only)
curl -X POST localhost:8080/admin/prices -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"provider": "groq", "upstream_model": "llama-3.3-70b-versatile", "input_per_mtok": 0.59, "output_per_mtok": 0.79}'
```

## Caching

Chat completions are cached in two layers, checked in order:

1. **Exact** (Redis): the same tenant, model, messages and parameters get the stored answer.
2. **Semantic** (Qdrant, when `EMBEDDING_PROVIDER` is set): a request whose conversation is close enough to a cached one (cosine similarity ≥ the tenant's threshold, default `CACHE_SIMILARITY_THRESHOLD=0.95`) gets that answer, but only if a **number/entity guard** finds the same numbers, dates, names, negation and comparison words in both. "What is 15% of 200?" never gets the answer for "What is 15% of 300?".

Every response says what happened: `x-tokenguard-cache: hit-exact | hit-semantic | miss | bypass`, plus `x-tokenguard-cache-similarity` on semantic hits. A cached answer asked for as a stream is replayed as normal SSE chunks.

- **Tenants never share answers**: the tenant id is part of the exact key and a mandatory Qdrant filter.
- **Separate namespaces**: a different model, system prompt or parameter set is a different cache space.
- **Not cached**: `temperature` above `CACHE_MAX_TEMPERATURE` (0.3; no temperature is cacheable), `n` > 1, tools or function calling, images or other non-text content, `seed`, `logprobs`. Clients can skip the cache with `x-tokenguard-cache: skip` or `Cache-Control: no-cache`. Only complete answers are stored (one choice, `finish_reason: stop`, not empty).
- **Single-flight**: when many identical requests arrive together, one calls the provider and the rest wait (up to `CACHE_LOCK_WAIT_MS`) for its answer. If it fails, they go to the provider themselves.
- **The cache never fails a request**: Redis, Qdrant or the embedding API being down, slow or hanging is logged and treated as a miss.
- **TTL and size**: entries expire after `CACHE_TTL_SECONDS` (1 h); each tenant keeps at most `CACHE_MAX_ENTRIES_PER_TENANT` (10 000), oldest evicted.
- **Accounting**: a hit counts toward the request rate limit but costs 0 tokens and $0; its usage event records `cost_saved_usd`.

```bash
# Turn on semantic caching (gateway-wide OpenAI key, text-embedding-3-small)
EMBEDDING_PROVIDER=openai
# A stricter threshold for one tenant (null = back to the default)
curl -X PATCH localhost:8080/admin/tenants/$TENANT_ID -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"cache_similarity_threshold": 0.97}'
# Purge one tenant's cache (Redis and Qdrant)
curl -X DELETE localhost:8080/admin/tenants/$TENANT_ID/cache -H "Authorization: Bearer $ADMIN_TOKEN"
```

## PII redaction

Before a request leaves the gateway, personal data is replaced with placeholders such as `[[PII_EMAIL_1]]`; the provider only ever sees the placeholders, and the real values are put back in the response.

| Detector | Finds | Validation |
| --- | --- | --- |
| `aadhaar` | 12 digits, optionally `4-4-4` with spaces or hyphens, first digit 2–9 | Verhoeff checksum |
| `pan` | `ABCPE1234F` | 4th character is a valid holder type (P, C, H, F, A, T, B, L, J, G) |
| `phone` | Indian mobile numbers, optional `+91` / `0091` / `91` / `0`, spaces or hyphens | 10 digits starting 6–9 |
| `email` | standard addresses | |
| `card` | 13–19 digits, optionally grouped | Luhn checksum and a known card-network prefix |

- **Where**: every message (including earlier turns and the system prompt), tool-call arguments, tool results, the `user` field, and `/v1/embeddings` inputs.
- **Consistent**: the same value gets the same placeholder everywhere in the request, even written differently (`+91 98765 43210` and `9876543210`).
- **Not PII**: numbers next to id words (order, invoice, transaction, tracking, PNR, ...), timestamps, numbers inside URLs and code blocks, and numbers glued to letters or other digits are left alone.
- **Restored**: in JSON responses, streams (a placeholder split across chunks is held back until it completes), tool-call arguments, and cached answers. Models that rewrite placeholders (`[[pii_email_1]]`, `PII EMAIL 1`, `[PII-EMAIL-1]`) are handled; unknown placeholders are left as they are.
- **Private**: the mapping exists only in the request's memory. It is never logged, cached or written to ClickHouse; usage events get counts by type only (`pii_counts`). The cache stores the redacted text, and answers in which the model itself wrote PII are not cached.
- **Configurable**: `PII_ENABLED` and `PII_DETECTORS` for the gateway; per tenant with `PATCH /admin/tenants/{id} {"pii_enabled": false}` or `{"pii_detectors": ["email", "pan"]}` (`null` / `[]` = the gateway default).

Measured on the labeled set in `bench/pii-eval.json` (184 cases: 119 with PII, 59 tricky non-PII numbers such as order ids, timestamps and URLs, 6 plain sentences; `npm run bench:pii`): **precision 99.3%, recall 97.3%**. The set was written together with the detectors, so expect lower numbers on real traffic; the misses are listed under Known limitations.

## Cost-aware routing (`model: "auto"`)

Send `"model": "auto"` and TokenGuard picks the cheapest tier that should answer well:

| Tier | Typical prompts | Default models (`.env.example`) |
| --- | --- | --- |
| `cheap` | lookups, translations, grammar fixes, classification, short rewrites | `ROUTING_CHEAP_MODELS=llama-3.1-8b` |
| `standard` | emails, explanations, ordinary code, comparisons, plans | `ROUTING_STANDARD_MODELS=gpt-4o-mini` |
| `strong` | proofs, step-by-step math, system design, debugging, deep analysis | `ROUTING_STRONG_MODELS=gpt-4o` |

A heuristic classifier scores the prompt length, number of turns, code, math, reasoning words ("prove", "step by step", "analyze", ...), task words, simple-task cues and the requested output length (`max_tokens`). It sits behind a `RouteClassifier` interface, so a small ML model can replace it.

- **Capabilities first**: a tier whose models cannot fit the prompt in their context window, or lack tools / vision / JSON mode, is skipped upward.
- **Never fails while another tier works**: the chosen tier's routes come first, then the tiers above, then the tiers below, as one fallback chain. Circuit-open or failing providers move the request on.
- **Visible**: `x-tokenguard-route-tier` (the tier that answered) and `x-tokenguard-route-reason` (e.g. `reasoning (prove, step by step)` or `simple task (translate); served by standard: cheap unavailable`), a `routing decision` log line (features as numbers and keyword names, never prompt text), and `route_tier` in usage events.
- **Keys**: a key with an allow-list must include `auto` and the tier models it may be routed to.

Measured with `npm run bench:routing` (reference prices: llama-3.1-8b $0.05/$0.08, gpt-4o-mini $0.15/$0.60, gpt-4o $2.50/$10 per million input/output tokens; assumed answer length 80 / 400 / 1000 tokens by labeled tier):

| Set | Prompts | Accuracy | Under-routed | Est. cost saved vs. always gpt-4o |
| --- | --- | --- | --- | --- |
| tuning (`routing-eval.json`) | 125 | 97.6% | 1 | 30.0% |
| held-out (`routing-heldout.json`) | 45 | 100% | 0 | 31.0% |

Both sets were written by the same author as the classifier (the held-out set after tuning, never used for it), so they are cleaner than real traffic: treat these as upper bounds. Perfect routing on the same prompts would save 31.9%: most of the cost is in the prompts that really need the strong model.

## Web app

`web/` is a Next.js app (App Router, TypeScript, Tailwind, shadcn/ui, TanStack Query, Recharts). The browser only talks to the web origin: `/api/*` is proxied to the gateway at request time (`GATEWAY_URL`), so the session cookies are first-party and no CORS is needed.

| Area | Pages |
| --- | --- |
| Public | landing (savings demo and the `baseURL` snippet), pricing, docs (Node and Python quickstart), privacy, terms, and the live demo (`/demo`, when the gateway has `DEMO_MODE` on) |
| Sign-in | sign up, sign in (Google, GitHub, email), verify email (resend with a 60 s cooldown), forgot password, accept invite |
| Customer app `/app/[org]` | overview (24h / 7d / 30d), playground, API keys, usage logs, provider keys, team, settings (with the audit log for admins) |
| Super admin `/admin` | organizations (disable / enable), models and routes (drag-and-drop order), prices with history, platform usage |

- **Access is checked three times.** The proxy (`web/src/proxy.ts`) sends visitors without a session cookie to `/signin`. The server layouts then call `GET /api/app/me` (or the org) and render the 404 page for another org or for `/admin` without the claim. Every API call is authorized again by the gateway.
- **Roles show in the UI** (members see read-only pages with a note), but they are enforced by the gateway: the e2e tests call the API directly as a member and get 403.
- **Light and dark** follow the system, with a toggle. Every data view has loading, empty and error states. Forms have labels, the playground transcript is `aria-live`, and the layout works down to phone width.
- **Tests.** `npm test` in `web/` runs the unit tests (SSE parsing, safe redirects, formatting, the proxy's client address). `npm run e2e` builds the app and runs Playwright against the Auth Emulator, `npm run dev:memory` and the mock provider. It covers:
  - sign up and email verification;
  - onboarding;
  - a key shown once, used against `/v1`, then revoked;
  - playground streaming with the side panel and cache hits;
  - invite and accept as another user;
  - role limits and the last-owner rule;
  - org isolation;
  - super admin denied, then allowed;
  - org and account deletion;
  - the public demo, signed out;
  - security headers: a nonce on every script and the CSP, HSTS and frame headers on every page. Every e2e test also fails on any CSP violation in the browser console.
- **Screenshots.** `npm run screenshots` in `web/` regenerates them:

| | |
| --- | --- |
| ![Landing](docs/screenshots/landing.png) | ![Overview](docs/screenshots/overview.png) |
| ![Playground](docs/screenshots/playground.png) | ![Playground, dark](docs/screenshots/playground-dark.png) |
| ![API key shown once](docs/screenshots/key-created.png) | ![API keys](docs/screenshots/keys.png) |
| ![Usage logs](docs/screenshots/usage.png) | ![Provider keys](docs/screenshots/provider-keys.png) |
| ![Team](docs/screenshots/team.png) | ![Settings](docs/screenshots/settings.png) |
| ![Super admin: models](docs/screenshots/admin-models.png) | ![Super admin: prices](docs/screenshots/admin-prices.png) |
| ![Super admin: organizations](docs/screenshots/admin-orgs.png) | ![Platform usage](docs/screenshots/admin-usage.png) |
| ![Sign in](docs/screenshots/signin.png) | ![Overview on a phone](docs/screenshots/overview-mobile.png) |
| ![Public demo](docs/screenshots/demo.png) | |

More in [docs/screenshots/](docs/screenshots/): pricing, docs, privacy, terms, sign up, verify email, forgot password, invite, and dark versions of the main pages.

### Platform statistics API

`GET /admin/stats` (admin token) and `GET /api/super/stats` (super admin) return usage for all tenants or one. The web app's overview and platform usage pages are built on them. The numbers are:
- requests and error rate (rejected requests counted separately);
- cache hit rate (exact and semantic);
- cost, and cost saved by the cache;
- latency and gateway overhead p50/p95/p99;
- requests over time;
- per-provider error rates;
- top models by cost;
- the auto-routing tier mix;
- PII redactions by type.

```bash
curl "localhost:8080/admin/stats?from=2026-12-01T00:00:00Z&to=2026-12-08T00:00:00Z&tenant_id=$TENANT" -H "Authorization: Bearer $ADMIN_TOKEN"
```

`from` and `to` take ISO 8601 times or Unix milliseconds. The default window is the last 24 h, and the maximum is 92 days; the timeline bucket is chosen from the window. The definitions are:
- **errors**: provider/gateway failures (`error`, `upstream_failed_midstream`, `server_shutdown`). Rate-limit and budget rejections are `rejected`, and client cancellations are neither.
- **cache hit rate**: hits ÷ requests that consulted the cache.
- **percentiles**: exact nearest-rank, over successful requests.

If ClickHouse is down the endpoint returns `503 stats_unavailable`, never partial numbers.

## Embeddings

`POST /v1/embeddings` works like OpenAI's (`input` as a string, up to 2048 strings, or token arrays; `encoding_format` float or base64; `dimensions`), through any model whose routes point at an embedding model, for example `{"id": "text-embedding-3-small", "routes": [{"provider": "openai", "upstream_model": "text-embedding-3-small", ...}]}`. It gets the same auth, fallbacks, rate limits, budgets and usage events as chat. Gemini embedding models are translated automatically (text input only).

## Admin API

All `/admin/*` routes take `Authorization: Bearer $ADMIN_TOKEN` (gateway API keys are refused).

| Method & path | Purpose |
| --- | --- |
| `POST /admin/tenants` `{name}` | Create a tenant |
| `GET /admin/tenants/{id}` | Read a tenant |
| `PATCH /admin/tenants/{id}` `{status?: active\|disabled, monthly_budget_usd?, cache_similarity_threshold?, pii_enabled?, pii_detectors?}` | Enable/disable, set the monthly budget, the semantic cache threshold (0–1) or PII redaction (`null` = gateway default); all of the tenant's cached keys are dropped immediately |
| `GET /admin/stats?from=&to=&tenant_id=` | Dashboard numbers for a window (see Dashboard); 503 `stats_unavailable` if ClickHouse is down |
| `GET /admin/tenants/{id}/spend` | This month's spend and budget for the tenant and each key |
| `DELETE /admin/tenants/{id}/cache` | Purge the tenant's cached answers (Redis and Qdrant); 503 `cache_unavailable` if a cache backend is down |
| `POST /admin/tenants/{id}/keys` `{name, allowed_models?, expires_at?, rpm_limit?, tpm_limit?, monthly_budget_usd?}` | Create an API key; the plaintext `key` is returned once |
| `PATCH /admin/keys/{id}` `{rpm_limit?, tpm_limit?, monthly_budget_usd?}` | Change a key's limits (applies on the next request) |
| `POST /admin/prices` `{provider, upstream_model, input_per_mtok, output_per_mtok, effective_from?}` | Add a price (now or later, never back-dated) |
| `GET /admin/prices?provider=&upstream_model=` | List prices |
| `GET /admin/tenants/{id}/keys` | List keys (prefix only) |
| `POST /admin/keys/{id}/revoke` | Revoke; takes effect on the next request |
| `PUT /admin/provider-credentials/{provider}` `{api_key, tenant_id?}` | Store a provider key (AES-256-GCM). `tenant_id` = that tenant's own key, which overrides the gateway-wide one |
| `DELETE /admin/provider-credentials/{provider}?tenant_id=` | Remove a provider key |
| `GET /admin/models`, `PUT /admin/models/{id}` | List / create or replace a model and its route chain (see below). Ids may contain `/` |

Providers: `openai`, `groq`, `openrouter`, `gemini`, `mock`.

A model is a public id plus an ordered fallback chain (1 to 8 routes), each with its own limits and capabilities:

```bash
curl -X PUT localhost:8080/admin/models/llama-3.3-70b -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{
  "enabled": true,
  "routes": [
    { "provider": "groq", "upstream_model": "llama-3.3-70b-versatile", "context_window": 131072, "max_output_tokens": 32768, "supports_tools": true, "supports_json_mode": true },
    { "provider": "openrouter", "upstream_model": "meta-llama/llama-3.3-70b-instruct", "context_window": 131072, "supports_tools": true },
    { "provider": "gemini", "upstream_model": "gemini-2.5-flash", "context_window": 1048576, "supports_tools": true, "supports_vision": true, "supports_json_mode": true }
  ]
}'
```

Model ids containing `/` (OpenRouter style) work everywhere: `GET /v1/models/meta-llama/llama-3.3-70b-instruct` and the encoded form `/v1/models/meta-llama%2Fllama-3.3-70b-instruct` (what the OpenAI SDK sends) are the same model.

## Web-app accounts (Firebase)

The web app (Phase 9) talks to `/api/*` on the same server. These routes exist only when `FIREBASE_PROJECT_ID` is set; without it the gateway runs exactly as before. Firebase only proves who someone is. Users, organizations, roles and invites live in Postgres, and an organization is a tenant.

**Sessions**
- The web app signs in with the Firebase Web SDK and posts the ID token to `POST /api/auth/session` `{id_token}`. The token must come from a sign-in in the last 5 minutes.
- The server answers with two cookies:
  - `__Host-tg_session`: Firebase session cookie, httpOnly, Secure, SameSite=Lax, 5 days;
  - `__Host-tg_csrf`: readable by the page.
- Every request verifies the session cookie with Firebase, revocation included, then loads the user from Postgres.
- State-changing requests need:
  - an `Origin` (or `Referer`) listed in `WEB_ORIGINS`;
  - with a session, an `x-csrf-token` header equal to the CSRF cookie.
- `POST /api/auth/logout` clears the cookies and revokes the user's refresh tokens, which signs them out **on every device**.
- The web app must call `/api` through its own origin (its runtime proxy route), so the cookies are first-party.

**Rules**
- **Organizations and roles:**
  - a user with no organization gets an empty `orgs` list (onboarding); creating one makes them OWNER;
  - every org route is `/api/app/orgs/{orgId}/…`, and membership is checked on every request;
  - a non-member gets **404**, never 403, so ids of other orgs reveal nothing.
- **Roles:** MEMBER reads and uses the playground. ADMIN also manages keys, budgets, provider keys, members and invites. OWNER also grants OWNER, transfers ownership and deletes the org.
- **Last owner:** the last OWNER can't leave, be removed or be demoted. This is enforced in one transaction with a row lock, so two owners demoting each other at once leave one.
- **Email verification:**
  - unverified users can sign in and create an org;
  - they can't create API keys, invites or provider keys, or accept invites;
  - verification is read live from Firebase, so it applies as soon as the user clicks the link.
- **Invites:**
  - the token is 32 random bytes; only its SHA-256 is stored;
  - the link carries the token in the URL fragment (`/invite#token=…`), so it is never sent to a server log;
  - they are single use, expire after 7 days, can be accepted only by the invited email, and can be revoked;
  - re-inviting replaces the pending invite.
  - Sends are limited per user and per org (`INVITES_PER_HOUR`). With no mailer configured, the API returns the link for the inviter to share.
- **Removal and deletion:**
  - removing a member ends their access on their next request;
  - deleting an org (OWNER, typing its exact name) revokes all its keys and invites at once;
  - deleting an account:
    - deletes the orgs where the user is the only member;
    - leaves the others;
    - is refused while the user is the last owner of an org with other members (transfer ownership first);
    - then anonymises the user row and deletes the Firebase user.
- **Same email, several sign-in methods:** Firebase links Google, GitHub and password sign-ins for one email to one account, and the database never holds two active users with one email.
- **Super admin:** the Firebase custom claim `superAdmin: true`, set only with `npm run accounts:superadmin -- someone@example.com [--revoke]`. The server re-reads it from Firebase on each `/api/super` request, and non-admins get 404.
- **Audit log:** records key create, revoke, budget and limit changes; role changes; member removal; invites; org budget changes, rename and delete; provider keys; and super-admin actions. With accounts enabled, changes made with the admin token are recorded too (actor `admin_token`). Entries hold ids and settings only, never keys, tokens or prompts.
- **Rate limits:** `/api/auth/*` is limited per IP (`AUTH_RATE_LIMIT_PER_MINUTE`).

| Method & path | Role | Purpose |
| --- | --- | --- |
| `POST /api/auth/session` `{id_token}` | — | Start a session; returns `user`, `orgs`, `csrf_token` |
| `POST /api/auth/logout` | session | End all sessions |
| `GET` / `PATCH /api/app/me` `{name}` | session | Profile, orgs, `super_admin` |
| `DELETE /api/app/me` `{confirm: "DELETE"}` | session | Delete the account (409 `last_owner` when blocked) |
| `POST /api/app/orgs` `{name}` | session | Create an org (you become OWNER) |
| `POST /api/app/invites/accept` `{token}` | verified | Join the org |
| `GET /api/app/orgs/{orgId}` | MEMBER | The org and your role |
| `PATCH /api/app/orgs/{orgId}` `{name?, monthly_budget_usd?}` | ADMIN | Rename, set the budget |
| `DELETE /api/app/orgs/{orgId}` `{confirm_name}` | OWNER | Delete the org |
| `GET /api/app/orgs/{orgId}/members` | MEMBER | Members and roles |
| `PATCH /api/app/orgs/{orgId}/members/{userId}` `{role}` | ADMIN (OWNER for owner changes) | Change a role |
| `DELETE /api/app/orgs/{orgId}/members/{userId}` | self, or ADMIN (OWNER to remove an owner) | Leave / remove |
| `POST /api/app/orgs/{orgId}/transfer-ownership` `{user_id}` | OWNER | Transfer ownership |
| `GET` / `POST /api/app/orgs/{orgId}/invites` `{email, role}`; `DELETE …/invites/{id}` | ADMIN (+ verified to send) | Invites |
| `GET` / `POST /api/app/orgs/{orgId}/keys`; `PATCH …/keys/{id}`; `POST …/keys/{id}/revoke` | MEMBER reads, ADMIN (+ verified to create) changes | API keys (plaintext shown once), limits, budgets, spend per key |
| `GET /api/app/orgs/{orgId}/provider-keys`; `PUT` / `DELETE …/provider-keys/{provider}` `{api_key}` | MEMBER reads, ADMIN (+ verified to set) changes | BYOK provider keys, shown masked (`sk-…1234`) |
| `GET /api/app/orgs/{orgId}/stats?range=24h\|7d\|30d` | MEMBER | The org's dashboard numbers |
| `POST /api/app/orgs/{orgId}/playground/chat` (chat completion body) | MEMBER | The playground: always streamed, ends with an `event: tokenguard` SSE event (redacted messages the model saw, cache status and similarity, provider/model, fallback, retries, route attempts, tier and reason, TTFT, latency, tokens, cost). Usage is recorded under `playground:<userId>` |
| `GET /api/app/orgs/{orgId}/usage?range=&status=ok\|errors\|rejected\|cancelled&model=&provider=&key_id=&cache=&limit=&cursor=` | MEMBER | Usage logs, newest first, keyset-paged (`next_cursor`); ids, counts and costs only |
| `POST /api/app/orgs/{orgId}/provider-keys/{provider}/test` | ADMIN | Checks the stored key with one read-only call (list models): `ok`, `invalid_key`, `error` or `unreachable` (10 per minute per org) |
| `GET /api/app/orgs/{orgId}/audit` | ADMIN | The last 200 audit entries |
| `GET /api/super/orgs`; `PATCH /api/super/orgs/{orgId}` `{status}` | super admin | All orgs; disable or enable one |
| `GET /api/super/models`; `PUT /api/super/models/{id}` `{enabled, routes}` | super admin | Models and their fallback chains (route order = fallback order) |
| `GET /api/super/prices?provider=&upstream_model=`; `POST /api/super/prices` | super admin | Price history; add a price (append-only, never back-dated) |
| `GET /api/super/stats?from=&to=&tenant_id=` | super admin | Platform usage (same numbers as `GET /admin/stats`) |

**Local development** uses the Firebase Auth Emulator. It needs no Java and no Firebase account:

```bash
npm run emulators                     # Auth Emulator on 127.0.0.1:9099, project demo-tokenguard
FIREBASE_PROJECT_ID=demo-tokenguard FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 \
  WEB_ORIGINS=http://localhost:3000 npm run dev
```

In production set `FIREBASE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT_JSON` and `WEB_ORIGINS`; the server refuses to start with the emulator host in production.

## Authentication

- Keys look like `tg_live_<43 chars>`. Only the SHA-256 hash and a 16-char visible prefix are stored.
- Lookups are cached in Redis (60 s); unknown keys are cached as "not found" for 10 s. Expiry is checked on every request.
- Revoking a key or changing a tenant's status clears the cache at once, and blocks stale re-caching for 30 s.
- Postgres down: cached keys keep working, uncached keys get 503. Redis down: lookups go to Postgres.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Run with reload (tsx) |
| `npm run build` / `npm start` | Compile to `dist/` / run compiled server |
| `npm test` | Unit + integration tests (vitest, no real providers or datastores needed) |
| `npm run test:db` | Same contract tests against real Postgres, Redis, ClickHouse, Qdrant and the Firebase Auth Emulator. Needs `TEST_DATABASE_URL` (name ending in `_test`), `TEST_REDIS_URL` (non-zero DB), `TEST_CLICKHOUSE_URL` (e.g. `http://tokenguard:tokenguard@localhost:8123/tokenguard_test`), `TEST_QDRANT_URL` (e.g. `http://localhost:6333`; tests use their own `tokenguard_test_cache_*` collections) and `FIREBASE_AUTH_EMULATOR_HOST` (a local host, e.g. `127.0.0.1:9099`) |
| `npm run test:db:emulated` | `test:db` inside `firebase emulators:exec`: starts the Auth Emulator, runs the suite, stops it (what CI runs) |
| `npm run dev:memory` | Gateway on in-memory stores + mock provider + Auth Emulator accounts, seeded catalog, port 8787 (development and the web e2e tests; refuses `NODE_ENV=production`) |
| `npm run emulators` | Start the Firebase Auth Emulator for local development (project `demo-tokenguard`) |
| `npm run accounts:superadmin -- <email> [--revoke]` | Grant or remove super-admin access (needs `FIREBASE_PROJECT_ID` and `FIREBASE_SERVICE_ACCOUNT_JSON`, or the emulator host). In the container: `node dist/cli/superadmin.js` |
| `npm run bench:overhead` | Gateway overhead at 50/200/500 concurrent requests (built gateway + mock + real datastores, each in its own process); writes `bench/results/overhead.json`. Needs the `BENCH_*` variables (see Benchmarks) |
| `npm run bench:cache` | Cache hit rate and cost saved on a Zipf query stream with paraphrases and one-off questions; writes `bench/results/cache-eval.<embedder>.json` |
| `npm run bench:semantic` | Semantic cache false-positive rate on `bench/semantic-pairs.json`, with and without the guard, at thresholds 0.80–0.99; writes `bench/results/semantic-eval.<embedder>.json` |
| `npm run bench:routing` | Routing accuracy and estimated cost saved vs. always-strong on `bench/routing-eval.json` + `bench/routing-heldout.json`; writes `bench/results/routing-eval.json` |
| `npm run bench:pii` | PII detection precision/recall on `bench/pii-eval.json`; writes `bench/results/pii-eval.json` |
| `npm run db:migrate` / `npm run db:seed` | Apply migrations / create or update the dev tenant, key, models and reference prices (idempotent: re-running creates nothing twice, keeps the existing key and never overrides a price) |
| `npm run billing:plans` | Create the Team monthly and yearly plans in Razorpay at the configured prices and print the `RAZORPAY_PLAN_TEAM_*` lines (needs `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`; refuses live keys without `--live`). In the container: `node dist/cli/billingPlans.js` |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |
| `npm run mock` | Start the mock provider (`MOCK_PORT`, default 9090) |

## Configuration

All config comes from environment variables, validated at startup; the server refuses to start and lists every problem if anything is invalid. See [.env.example](.env.example).

## Health and readiness

- `GET /health`: always 200 while the process serves HTTP.
- Web app `GET /healthz`: 200 when the web server is up and reaches the gateway, `503 degraded` otherwise. Use it for uptime monitors.
- `GET /ready`: checks Redis, Postgres and Qdrant. `ready` (200), `degraded` (200, a non-critical component is down), `not_ready` (503, a component in `READY_CRITICAL_COMPONENTS` is down) or `draining` (503, shutting down).

## Errors

Every error uses the OpenAI format with the right HTTP status:

```json
{ "error": { "message": "...", "type": "invalid_request_error", "param": null, "code": "invalid_json" } }
```

Every response carries `x-request-id` (your incoming one is reused when it is 1–128 chars of `[A-Za-z0-9._:-]`).

## Mock provider

An OpenAI-compatible fake used by tests and benchmarks. Control it per request with a `mock` object in the body (it is passed through the gateway like any unknown param):

| Field | Default | Effect |
| --- | --- | --- |
| `scenario` | `ok` | `ok`, `error`, `malformed` (200 with broken body), `hang`, `midstream_fail`, `stall` (stream: send `fail_after_chunks` chunks, then go silent), `malformed_midstream` (stream: send `fail_after_chunks` chunks, then an invalid JSON event) |
| `times` / `key` | – / `default` | Apply the scenario only to the first `times` calls with this `key`, then answer normally (for retry tests) |
| `target_models` | – | Apply the scenario only when the upstream model is in this list (for fallback tests) |
| `status` | `500` | HTTP status for `error` (e.g. 429, 500, 503, 400) |
| `retry_after` | – | Seconds for the `Retry-After` header |
| `latency_ms` / `token_delay_ms` | `0` | Time to first byte / delay between stream chunks |
| `content` | greeting | Reply text (streamed word by word) |
| `fail_after_chunks` | `2` | Content chunks sent before `midstream_fail` drops the connection or `stall` goes silent |
| `split_sse` / `split_seed` | `false` / `42` | Re-cut the SSE byte stream at random (seeded) positions |
| `omit_usage` | `false` | Leave out `usage` |
| `finish_reason` | `stop` | Finish reason to report |
| `echo` | `false` | Reply with the last user message (like a model repeating PII placeholders) |
| `chunk_chars` / `chunk_seed` | – / `7` | Stream in random chunks of 1..`chunk_chars` characters instead of words |
| `tool_call` | – | `{name, arguments}`: reply with this tool call (`finish_reason: tool_calls`); streamed arguments are chunked |

It also serves `GET /v1/models`, deterministic `POST /v1/embeddings` (`encoding_format: base64` supported), and Gemini `generateContent` / `streamGenerateContent` / `embedContent` / `batchEmbedContents` endpoints controlled by the model name (`...-error-<status>`, `...-malformed`, `...-blocked`, `...-midstream-fail`).

## Graceful shutdown

On SIGTERM/SIGINT: mark draining, stop accepting connections, let in-flight requests and streams finish (up to `SHUTDOWN_TIMEOUT_MS`). Streams still open after that get a final SSE error event (`server_shutting_down`) and `data: [DONE]` before their connection closes, and their upstream requests are aborted; a stream still waiting for its first token gets a JSON 503 instead. Then provider connections close, buffered usage events are written to ClickHouse (or spilled to Redis if it does not answer), and the datastore connections close (ClickHouse, Redis, Postgres).

## Benchmarks

All runs were on one laptop: Apple M4 (10 cores, 16 GB), Node 26, and the datastores in Docker on the same machine. Raw results are in [bench/results/](bench/results/). To reproduce them, start the docker compose datastores and set `BENCH_DATABASE_URL` (database name ending `_bench`; it is created if missing), `BENCH_REDIS_URL` (a non-zero DB; it is flushed), `BENCH_CLICKHOUSE_URL` (database ending `_bench`) and `BENCH_QDRANT_URL`. Then run the scripts below.

### Gateway overhead (`npm run bench:overhead`)

Setup:
- The production build runs as one Node process with real Postgres, Redis and ClickHouse.
- Cache is off; PII redaction and accounting are on.
- The mock provider runs in its own process with 50 ms latency.
- The load generator keeps exactly N requests in flight.

Two measurements:
- **gateway overhead**: the gateway's own `gateway_overhead_ms` (request time minus time waiting on the provider);
- **added latency seen by the client**: latency through the gateway minus latency calling the mock directly at the same concurrency.

| Concurrent | Requests | Throughput | Overhead p50 / p95 / p99 | Client-side added p50 / p95 / p99 |
| --- | --- | --- | --- | --- |
| 50 | 4,000 | 831 req/s | 1 / 3 / 5 ms | 7.0 / 11.6 / 20.4 ms |
| 200 | 4,000 | 2,857 req/s | 2 / 8 / 10 ms | 17.2 / 25.7 / 40.0 ms |
| 500 | 10,000 | 4,640 req/s | 8 / 20 / 27 ms | 55.0 / 71.0 / 72.5 ms |

All 18,000 requests succeeded. At 500 concurrent requests one Node process is CPU-bound at about 4.6k req/s: requests then queue in the event loop before the gateway's clock starts, which is why the client-side number grows faster than `gateway_overhead_ms`. For more throughput, run more replicas (the gateway is stateless).

### Cache hit rate and cost saved (`npm run bench:cache`)

The query stream has 2,000 requests through the real gateway (Redis exact cache, Qdrant semantic cache):
- 60% come from 149 popular intents (Zipf popularity) asked in one or two phrasings;
- 40% are one-off questions (order numbers, ticket ids).

The mock echoes the question, so every hit is checked against the intent it was asked for.

| Embedder | Hit rate | Exact | Semantic | Wrong hits | Cost saved |
| --- | --- | --- | --- | --- | --- |
| mock (bag of words) | 52.7% | 52.7% | 0.0% | 0 | 50.3% |

The exact cache reaches its ceiling: 52.7% of requests repeat an earlier phrasing. A perfect semantic cache could reach 53.9% on this stream. The semantic share has **not been measured with a real embedding model yet**: run `BENCH_EMBEDDER=gemini GEMINI_API_KEY=… npm run bench:cache` (or `openai`) to fill that row.

### Semantic cache false positives (`npm run bench:semantic`)

The test set has 60 hand-made "similar but different" pairs (numbers, dates, entities, negation, comparison, direction, topic, unit) and 40 true paraphrase pairs. It is scored with the gateway's own embedding text and guard.
- **The guard alone, independent of the embedder:** it blocks 45 of the 60 different pairs. That covers every pair that differs in numbers, dates, named entities or negation, and the reversed conversions ("USD to INR" vs "INR to USD"). It wrongly blocks 2 of the 40 paraphrase pairs.
- **The 15 pairs the guard lets through:** these are left to the similarity threshold. They differ in topic ("reset password" vs "change username"), in some comparisons ("cheapest" vs "fastest") and in a few other ways.
- **False-positive and paraphrase-hit rates by threshold:** these need a real embedding model and have not been measured yet. The mock run (0% false positives with the guard at 0.95, and also 0% paraphrase hits) only checks the wiring. Run `BENCH_EMBEDDER=gemini GEMINI_API_KEY=… npm run bench:semantic` for the real sweep (0.80–0.99, with and without the guard).

### PII detection (`npm run bench:pii`)

There are 184 labelled cases, including 59 tricky non-PII numbers (order ids, timestamps, invalid checksums, numbers in code and URLs). Results: **precision 99.3%, recall 97.3%** (145 true positives, 1 false positive, 4 misses; see Known limitations).

### Routing (`npm run bench:routing`)

| Set | Prompts | Accuracy | Under-routed | Cost saved vs. always strong |
| --- | --- | --- | --- | --- |
| Tuning | 125 | 97.6% | 1 | 30.0% |
| Held-out | 45 | 100% | 0 | 31.0% |
| All | 170 | 98.2% | 1 | 30.3% |

Prices: Llama 3.1 8B (cheap), GPT-4o mini (standard) and GPT-4o (strong). Perfect routing would save 31.9%. Both sets were written by the classifier's author, so treat these as upper bounds.

## Plans and billing

| | Free | Team | Enterprise |
| --- | --- | --- | --- |
| Price | ₹0 | ₹1,499/month or ₹14,990/year | Custom ("Contact sales") |
| Members | 5 | Unlimited | Unlimited |
| Usage log retention | 7 days | 90 days | 365 days |
| PII detectors | Built-in | Built-in + up to 20 custom | Built-in + up to 20 custom |
| Email support | – | Yes | Yes |
| SSO | – | Yes (with `SSO_ENABLED`) | Yes (with `SSO_ENABLED`) |

- **One config file.** Limits and prices are in `src/billing/plans.ts`. `PLAN_TEAM_MONTHLY_PAISE` and `PLAN_TEAM_YEARLY_PAISE` override the prices; amounts are integers in paise. `GET /api/plans` serves them to the pricing page.
- **Enforced on the gateway.** The plan in force is the super admin's override (Enterprise) or else what billing grants. Invites, custom detectors, SSO, and the range of usage logs and stats all check it on the server.
- **Razorpay Subscriptions.**
  - Only the org's owner can subscribe, switch interval or cancel. A second subscribe (a double click, two tabs) returns the same subscription; there is never more than one live subscription per org.
  - Checkout's success callback only starts polling. The plan changes when Razorpay's webhook (`POST /api/billing/razorpay/webhook`, events `subscription.*`) arrives with a valid `X-Razorpay-Signature`.
  - Webhooks are deduplicated by event id, older events never override newer ones, and cancelled/completed/expired are final.
  - Every billing change is in the audit log (`billing.*`).
- **Payment failure:** Team stays for 7 days with a banner and an email to the owners, then the org moves to Free.
- **Cancel** takes effect at the end of the paid period. **Monthly↔yearly** changes take effect at the next cycle and can be undone until then.
- **Downgrades delete nothing.** Over 5 members, new invites are refused; custom detectors are kept but not applied; the shorter retention starts only after a 7-day warning (banner and email).
- **Invoices:** one per captured payment, numbered `TG-<year>-<seq>`, as a PDF. With `BILLING_GSTIN` they show the 18% GST breakup, otherwise a "not registered under GST" note.
- **Test mode first.** The billing page shows a "Razorpay test mode" badge with `rzp_test_` keys. Live keys are refused unless `RAZORPAY_LIVE_MODE=true`.

**Custom PII detectors** (Team): an RE2 pattern (at most 500 characters; linear-time, so no pattern can stall a request), with examples that should and should not match. They are tested live while typing, through the same engine that redacts requests. Matches become `[[PII_CUSTOM_<NAME>_1]]` and are restored in answers like the built-in types. At most 20 per org.

**Usage retention:** a daily job deletes usage events older than the plan allows, after rolling their spend up per day so monthly budgets still count it.

**SSO** (`SSO_ENABLED=true`, Team): the owner verifies an email domain with a DNS TXT record and connects an OIDC or SAML provider. People with that domain then sign in with "Sign in with SSO" and join as members. It needs Firebase's Identity Platform upgrade.

**Contact sales** (`/contact`): validated, rate-limited per IP, with a honeypot. Requests are stored, emailed to `SALES_NOTIFY_EMAIL` and listed in `/admin/contact`.

## Deployment

[docs/deploy.md](docs/deploy.md) walks through a production setup step by step. It covers every account and variable, and which services need a paid plan:

| Piece | Host |
| --- | --- |
| Web app | Vercel |
| Gateway | Render (`render.yaml`) or Railway |
| Postgres | Neon |
| Redis | Upstash |
| Semantic cache | Qdrant Cloud |
| Usage analytics | ClickHouse Cloud (no free tier) |
| Errors | Sentry |
| Auth | Firebase (see [docs/firebase-production.md](docs/firebase-production.md)) |

- **Migrations on deploy.** The gateway image contains the Prisma CLI and the migrations. Render's `preDeployCommand` (`npm run db:migrate`) applies them before each release, and a failed migration stops the release.
- **Seed in development only.** `npm run db:seed` creates a demo tenant and key, and refuses `NODE_ENV=production`. In production, `node dist/cli/seed.js --catalog-only` loads only the models and reference prices.
- **Security headers (web).**
  - Every page gets a Content-Security-Policy with a per-request nonce and `'strict-dynamic'`, set in `web/src/proxy.ts`. Scripts without the nonce don't run.
  - `connect-src` and `frame-src` allow only Firebase Auth, the Sentry ingest host when configured, and the emulator in development.
  - Also set: HSTS (two years, `preload`), `frame-ancestors 'none'` and `X-Frame-Options: DENY`, `nosniff`, a strict Referrer-Policy, a Permissions-Policy, and COOP `same-origin-allow-popups` (the Firebase sign-in popups need it).
- **Security (gateway).**
  - Helmet headers.
  - CORS only for `CORS_ORIGINS`. In production, these and `WEB_ORIGINS` must be `https://`.
  - `TRUST_PROXY` takes a hop count or proxy subnets; `true` is refused in production.
  - The web app passes each browser's IP with a shared `WEB_PROXY_SECRET`, so per-IP limits see browsers rather than the web server.
  - Secrets come only from the environment.
- **Error reporting.**
  - Set `SENTRY_DSN` (gateway, web server) and `NEXT_PUBLIC_SENTRY_DSN` (browser) to send unexpected errors to Sentry. Only 500s are reported.
  - Events carry no request bodies, headers, cookies, query strings, IPs, user data or breadcrumbs. Keys, tokens, JWTs, emails and card numbers are replaced in messages and exception values.
  - Without a DSN, the SDK is not loaded at all (the browser bundle loads it on demand).

## Public demo

With `DEMO_MODE=true`, the website's `/demo` page offers a playground that works without signing in. "Try it live" appears on the landing page.

Its limits are strict, and each is a `DEMO_*` variable:
- per-IP requests per minute (5) and per day (30);
- a model allowlist (default `auto`);
- `max_tokens` (256);
- a cap on conversation length (2,000 characters);
- the demo org's monthly budget ($5).

What the demo accepts and how it runs:
- **Input.** Only user and assistant text messages are accepted. System prompts, tools and every other parameter are dropped, and the gateway rebuilds the request from the checked fields.
- **Redaction.** PII redaction is always on.
- **Where it runs.** Demo traffic runs through the normal chat handler on its own organization ("Public demo", created on first use). It has its own cache and usage, so it never touches another org's.
- **Who can call it.** Requests must carry the web app's `Origin`, so other websites cannot use the demo from their visitors' browsers. Scripts can forge the header; for them, the per-IP limits and the budget are what bound use.
- **Privacy.** IPs are hashed before they are used as rate-limit keys or appear in usage events.
- **Fails closed.** If Redis is down, the demo refuses requests (503) rather than becoming an unlimited free proxy.
- **Kill switch.** Disabling the demo org in `/admin` stops the demo at once.

| Endpoint | |
| --- | --- |
| `GET /api/demo` | the limits (404 when the demo is off) |
| `POST /api/demo/chat` | `{model, messages, temperature?, max_tokens?}`, always streamed, ending with the same `tokenguard` event as the playground |

## Production checklist

Before going live (details in [docs/deploy.md](docs/deploy.md)):

- [ ] `ADMIN_TOKEN`, `MASTER_KEY` and `WEB_PROXY_SECRET` are freshly generated (`openssl rand -hex 32`). They are stored in the hosts' environment and a password manager, and nowhere in git. `MASTER_KEY` is backed up: losing it loses every stored provider key.
- [ ] Gateway: `NODE_ENV=production` and `TRUST_PROXY=1` (one load balancer). `WEB_ORIGINS` is the https web origin, and `WEB_PROXY_SECRET` is the same on both sides.
- [ ] The gateway's first deploy ran the migrations (pre-deploy command), and `node dist/cli/seed.js --catalog-only` loaded the catalog. Prices are checked against the providers' current pages.
- [ ] Gateway-wide provider keys are stored (`PUT /admin/provider-credentials/{provider}`), or the plan is that every org brings its own.
- [ ] Firebase ([checklist](docs/firebase-production.md)):
  - authorized domains contain the web domain and not `localhost`;
  - Google and GitHub providers are on (GitHub OAuth app callback set);
  - email templates and sender domain are set;
  - the password policy is set;
  - App Check has been considered.
- [ ] `FIREBASE_SERVICE_ACCOUNT_JSON` is only in the gateway's environment; the downloaded key file is deleted.
- [ ] Web: `GATEWAY_URL` is the gateway's https URL, and the `NEXT_PUBLIC_FIREBASE_*` values come from the production project. `NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_HOST` is **not** set.
- [ ] You are super admin (`node dist/cli/superadmin.js you@example.com`), and nobody else is.
- [ ] Sentry DSNs are set on both, and a test error shows up without personal data. This step is optional.
- [ ] Uptime monitors are on the gateway's `/ready` and the web app's `/healthz`.
- [ ] Redis has eviction off; Postgres and ClickHouse backups are on (check your plans).
- [ ] If the demo is on: `DEMO_MODELS` lists cheap models only, and the demo budget is one you are happy to lose.
- [ ] Billing (if on): the Razorpay webhook points at `https://<gateway>/api/billing/razorpay/webhook` with the `subscription.*` events, and its secret is `RAZORPAY_WEBHOOK_SECRET`. `npm run billing:plans` created the plans and their ids are set. A test-mode upgrade, failed payment and cancel were tried end to end. `BILLING_LEGAL_NAME`, `BILLING_ADDRESS` and (if registered) `BILLING_GSTIN` are right.
- [ ] Live payments: `RAZORPAY_LIVE_MODE=true` with `rzp_live_` keys, live plans and a live webhook, set only once you mean to charge (Razorpay account activated, KYC done).
- [ ] Email: `RESEND_API_KEY` is set, the `EMAIL_FROM` domain is verified in Resend, and `SALES_NOTIFY_EMAIL` reaches you.
- [ ] SSO (if on): Identity Platform is enabled on the Firebase project, `SSO_ENABLED=true` on the gateway and `NEXT_PUBLIC_SSO_ENABLED=true` on the web app.
- [ ] Exactly the instances you want run the jobs (`JOBS_ENABLED`; a Redis lock keeps two from running the same job at once anyway).
- [ ] `securityheaders.com` on the web domain shows the CSP and HSTS. Submit the domain to the HSTS preload list only once every subdomain serves https.
- [ ] Vercel Hobby is non-commercial only: a paid product needs Vercel Pro (or another host for `web/Dockerfile`).

## Known limitations

- **One process tops out at about 4.6k req/s** on a laptop (see Benchmarks). Past that, latency grows from event-loop queueing. Run several replicas behind a load balancer; nothing in the gateway is per-instance except the circuit breaker state.
- **`gateway_overhead_ms` does not include event-loop queueing.** The clock starts when Express hands over the request. Under CPU saturation the client sees more delay than the overhead percentiles show.
- **Stats percentiles are exact.** ClickHouse `quantilesExact` holds the latencies of the whole window in memory, which is fine for millions of rows. For much larger windows, switch to `quantilesTDigest`.
- **The admin API has one token, with no users or roles.** Anyone with it can change every tenant; keep it for automation and use the web app's super-admin area (signed-in, audited per user) for people.
- **The web app trusts the last `X-Forwarded-For` entry** as the browser's address, which it passes to the gateway's per-IP limits (with `WEB_PROXY_SECRET`). Behind Vercel or a proxy that sets that header, this is the real client address. A self-hosted `next start` exposed directly keeps a header sent by the client, so per-IP limits can be dodged there: put a proxy in front.
- **Per-IP demo limits can be spread over many IPs.** Someone with many addresses gets more demo requests; the demo org's monthly budget is the hard cap on what the demo can cost. A shared IP (an office, a mobile carrier) shares one allowance.
- **Two gateway instances starting the demo at the same moment can each create a "Public demo" org.** Each instance creates the org once, on its first demo request, and later finds it by name. A duplicate is harmless (it has the same limits) and can be disabled in `/admin`; create the org once before scaling out to avoid it.
- **The gateway image is larger** (about 940 MB, up from 740 MB) because it includes the Prisma CLI, so the same image can run migrations before a release.
- **App Check is not wired in.** Firebase's sign-up and sign-in endpoints are protected by Firebase's own abuse limits and the gateway's per-IP session limit, not by App Check. [docs/firebase-production.md](docs/firebase-production.md) describes how to add it.
- **Sentry is off unless configured, and has no performance tracing.** Error events are scrubbed by pattern; a secret in an unusual format inside an error message could get through. Errors are only reported as 500s, so a provider outage handled as a 502/503 is not reported (it is in the logs and usage events).
- **Playground usage is attributed to the user, not a key.** It appears in usage logs with the key prefix `playground` and counts against the org's budget and per-user rate limits like any request.
- **Usage logs and charts lag by about a second.** Usage is written in batches (`USAGE_FLUSH_INTERVAL_MS`); the logs page has a Refresh button and the overview refreshes every 30 s.
- **Firebase web config is compiled into the web build** (`NEXT_PUBLIC_*`). Changing the Firebase project means rebuilding the web image; this config is public by design, not a secret.
- **Every web-app request calls Firebase.** Checking revocation (`verifySessionCookie(…, true)`) looks the user up in Firebase each time, which adds a network round trip (tens of ms) and makes the web app depend on Firebase being reachable. If it isn't, the API returns `503 identity_unavailable`, not a sign-out. Gated actions also read email verification and the super-admin claim live. `/v1` API-key traffic never calls Firebase.
- **Logout signs out every device.** Firebase can only revoke all of a user's refresh tokens, not one session.
- **Firebase revokes by whole seconds.** A session created in the same second as a revocation is not revoked; in practice that is a sign-in at the same moment as a logout.
- **An unverified account can be claimed by the email's owner.** If someone signs up with your email and a password without verifying it, and you later sign in with Google, Firebase gives you that account: the password is removed and the squatter's sessions are revoked (tested against the emulator). Any org the squatter created comes with it. Unverified users cannot create keys, provider keys or invites, so such an org holds no secrets.
- **Invites are emailed only with Resend configured.** Without `RESEND_API_KEY`, the API returns the invite link to the inviter, who shares it.
- **Billing has been tested against a mock of Razorpay, not Razorpay itself.** The mock follows Razorpay's documented API and webhook format, and the webhook checks are strict; a run in Razorpay test mode is still needed before taking money (see docs/deploy.md).
- **Refunds are not tracked automatically.** Only `subscription.*` webhooks are handled; a refund made in the Razorpay dashboard does not change the payment's status or the invoice here.
- **Plan time limits are checked hourly.** The end of a grace period or of a cancelled subscription's paid period is applied by the hourly job, so a downgrade can come up to an hour late. Webhook-driven changes are immediate.
- **Retention deletes once a day.** Usage events can stay up to a day past the plan's retention. ClickHouse deletes are lightweight (rows are hidden at once, and the disk space is freed by later merges).
- **New prices need new Razorpay plans.** Razorpay plans cannot change amount: after changing `PLAN_TEAM_*_PAISE`, run `npm run billing:plans` and set the new ids. Existing subscribers stay on the old plan and price; checkout refuses to start while a configured plan's amount differs from the config.
- **Monthly↔yearly switches are refused for UPI subscriptions** (Razorpay does not allow plan changes on UPI mandates). The owner can cancel and subscribe again.
- **Email is best effort.** A failed send is logged and not retried; the change it describes still happens and the in-app banners still show.
- **SSO is untested against real identity providers.** The Auth Emulator cannot run OIDC or SAML, so tests use a fake identity service. It needs the Identity Platform upgrade (a billing account on the Firebase project).
- **Custom detector changes take up to 30 seconds to reach other instances** (the compiled patterns are cached per instance). The instance that saved the change applies it at once.
- **A failed audit write does not undo the change.** Audit entries are written after the change is saved. If that write fails, the change stands and an error is logged with the action and ids, so the entry can be reconstructed; it is not lost silently.
- **The semantic cache benchmarks have only been run with the mock embedder.** The guard and exact-cache numbers are real; semantic hit and false-positive rates need a real embedding key (see Benchmarks).

- **A slow first token sends headers early.** If the first chunk takes longer than `STREAM_HEARTBEAT_MS` (15 s), a heartbeat sends the response headers before the provider is known. The `x-tokenguard-*` result headers are then missing, and a failure before the first chunk arrives as an SSE error event instead of a JSON error with a 5xx status. Fallback still works in that window.
- **Circuit breaker state is per gateway instance.** Each instance learns about a failing provider on its own; with N instances, a provider can see up to N times `CIRCUIT_FAILURE_THRESHOLD` failures before every instance stops calling it.
- **Connect timeout precision is about one second.** undici checks connect timeouts on a coarse timer, so `PROVIDER_CONNECT_TIMEOUT_MS=300` fired after roughly 1 s in testing. Values of several seconds (the default is 10 s) behave as configured.
- **One tokenizer for every estimate.** Context-window checks and missing-usage estimates use `o200k_base` for all providers, plus a flat 85 tokens per image. Llama, Gemini and others tokenize differently, so a request close to a model's limit can pass the check and still be rejected by the provider (which returns a 400).
- **Redis Cluster is not supported.** The key-cache and budget Lua scripts touch keys in different hash slots, which Cluster rejects. Use a single Redis node or Sentinel.
- **Budgets can be overshot by requests without `max_tokens`.** The budget reservation covers the prompt plus the requested maximum output. Without `max_tokens` only the prompt is reserved, and the actual cost is charged afterwards even if it is higher, so concurrent requests near the limit can take spend slightly past the budget. Set `max_tokens` for strict budgets.
- **Rebuilt budget counters can miss recent spend.** When a budget counter is missing from Redis (new month, Redis restart or eviction) it is rebuilt from ClickHouse. Events still in a gateway's buffer (up to `USAGE_FLUSH_INTERVAL_MS`, or longer while ClickHouse is down) and requests still in flight are not in that sum, so the counter can start a little low.
- **Long streams count their tokens when they start.** Tokens are reconciled against the rate window when a request ends; if it ends after its entry has left the window (a stream longer than `RATE_LIMIT_WINDOW_MS`), the correction is skipped.
- **A crash loses in-memory usage events.** Up to one flush interval of events (more while ClickHouse is down) lives only in process memory; graceful shutdown writes or spills them, a crash does not. A crash also leaves that request's budget reservation in the counter (over-counting, never under) until the counter expires.
- **The entity guard relies on capital letters.** Names written in lower case ("who founded apple" vs "who founded microsoft") are not recognized as entities, so only the similarity threshold separates them. Keep the threshold high (0.95 default) for tenants whose users type in lower case.
- **The semantic cache can miss good paraphrases.** The guard rejects a candidate when numbers, dates, names or negation differ in any way, including harmless differences ("in 2024" added to a question). This is deliberate: a miss costs one provider call, a wrong hit returns a wrong answer.
- **Qdrant stores the (redacted) prompt text and the answer** of every cached request, to run the guard and serve hits. Personal data the detectors do not recognize (names, addresses, other ID types) is stored as written; tenants with PII redaction switched off store everything as written.
- **PII detection covers five Indian / common formats only**: Aadhaar, PAN, Indian mobile numbers, email and payment cards. Names, addresses, passport, voter-ID, bank account and non-Indian phone numbers are not detected. Known misses: lower-case PAN, obfuscated emails (`name at domain dot com`), Aadhaar with dot separators, cards with double spaces. Known false positive: a bare 10-digit number starting 6–9 with no context (`Meter reading 9431831618`) is treated as a phone number.
- **Redaction can change answers.** The model sees `[[PII_PHONE_1]]` instead of the number, so questions about the value itself ("which circle is this number from?") cannot be answered.
- **A redacted cache key is shared by everyone in a tenant.** "Write a welcome note for a@x.com" and "... for b@y.com" are the same cached request (each user gets their own value restored). This is intended, but it means a cached answer depends only on the redacted text.
- **Routing is keyword-based.** The classifier sees surface features, not meaning: a hard question phrased simply ("why does my code hang?" without the code) can go to a cheaper tier, and an easy one full of trigger words ("explain step by step how to boil an egg") to a stronger one. Its eval numbers come from prompts written by the same author and will be lower on real traffic.
- **Auto routing reserves budget at the strong tier's price**, because the fallback chain can end there. Keys close to their budget can be refused even when the cheap tier would have answered.
- **Tiers on one provider credential share a circuit.** If standard and strong both use the same OpenAI key, failures on one open the circuit for both, and the request moves to the next provider in the chain.
- **Token-array inputs to `/v1/embeddings` are not inspected** for PII (they cannot be read as text).
- **A purge does not stop requests already in flight.** A request that started before `DELETE /admin/tenants/:id/cache` can store its answer just after the purge.
- **Waiters on a slow answer give up after `CACHE_LOCK_WAIT_MS`.** If the first of many identical requests takes longer than that (a long generation), the others call the provider themselves.
- **Admin changes to models, provider keys and prices take up to 30 seconds to reach other instances** (`REGISTRY_CACHE_TTL_MS`). The instance that handled the admin call applies them at once. API-key revocation and tenant disabling are immediate everywhere (they go through Redis).

## Design decisions

See [DECISIONS.md](DECISIONS.md).
