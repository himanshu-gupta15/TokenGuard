# Decisions

Choices not fixed by the spec, each with a one-line reason. Newest at the bottom of each phase.

## Phase 0

- **Node 22.12+ (not 20)**: vitest 5 requires Node ≥ 22.12, and Node 20 reached end of life in April 2026.
- **TypeScript 5.9 (not 7)**: typescript-eslint supports TypeScript < 6.1 only.
- **ESM (`"type": "module"`, NodeNext)**: current Node default; imports use `.js` extensions.
- **No compression middleware at all**: simplest way to guarantee SSE is never compressed/buffered; put compression on a proxy for non-stream routes if wanted.
- **Prisma deferred to Phase 1**: Phase 0 has no tables; the readiness check uses a `pg` pool, which Prisma 7 will reuse via `@prisma/adapter-pg`.
- **`/ready` semantics**: 200 `ready`, 200 `degraded` when only non-critical components are down (caches/limits fail open, so the gateway still serves), 503 when a critical component is down or the server is draining. Critical set is `READY_CRITICAL_COMPONENTS`, default `postgres` (without it new keys cannot be authenticated).
- **Readiness responses hide error details** (`timeout` / `unavailable` only); the real error goes to the log, so connection strings never reach a public endpoint.
- **Request ID format**: incoming `x-request-id` accepted only if it matches `[A-Za-z0-9._:-]{1,128}`; otherwise a UUID v4 is generated (prevents log/header injection).
- **Access logs never serialize headers, query strings or bodies**: removes the risk of logging API keys or prompts; pino `redact` is a second layer.
- **Unknown errors return a generic 500** (`internal_error`), the detail is only logged.
- **`strict` JSON parsing**: top-level primitives (`"x"`, `1`) are rejected with 400 `invalid_json`, since every endpoint expects an object.
- **Strict CORS default**: no origins configured means no CORS headers at all (API clients are servers, not browsers).
- **Draining**: during shutdown, requests on kept-alive connections get 503 `server_shutting_down` with `Connection: close`; `/health` stays 200.
- **`server.requestTimeout = 0`**: Node's default 5-minute request timeout would cut long streams; Phase 2 adds explicit per-request timeouts.
- **Boolean env vars use `z.stringbool()`**: `"false"` must mean false (`z.coerce.boolean` treats it as true).
- **Master key encoding**: 32 bytes as 64 hex chars or base64; anything else fails startup.
- **Config errors never print values**, only variable names and rules, so a mistyped secret is not echoed into logs.
- **Mock provider is configured by a `mock` object in the request body**: the gateway passes unknown params through, so the same knob works in direct and end-to-end tests. `split_sse` uses a seeded PRNG so failures are reproducible, and splits on bytes (so UTF-8 characters can be cut too).
- **Mock `midstream_fail` drops the TCP connection** (no error event): that is the harder real-world case to handle.
- **Mock embeddings are deterministic bag-of-words hashes**: similar texts get similar vectors, which Phase 4 semantic-cache tests can rely on.
- **Redis client uses `enableOfflineQueue: false`**: commands fail fast while Redis is down so fail_open/fail_closed policies (Phase 3) work instead of queuing.
- **CI lives in `.github/workflows/ci.yml` of this folder**: it runs once TokenGuard is its own repository root.
- **`GET /` returns a small JSON description** (name, status, available endpoints) instead of 404, so opening the gateway in a browser is self-explanatory. Endpoints are listed only once they exist.

## Phase 1

- **`npm test` needs no Docker**: in-memory Store/KeyCache back the fast suite; `npm run test:db` runs the same contract suites (tests/contract) against real Postgres and Redis, so the two implementations cannot drift. CI runs both.
- **`test:db` refuses unsafe targets**: the database name must end in `_test` and Redis must use a non-zero logical DB, because the suite truncates/flushes between tests.
- **Provider keys: gateway-wide plus optional per-tenant (BYOK)**; the tenant's own key wins.
- **Partial unique index `ProviderCredential(provider) WHERE tenantId IS NULL`** (hand-written in the migration): Postgres treats NULLs as distinct, so `@@unique([provider, tenantId])` alone allows duplicate gateway-wide keys. Prisma leaves the index alone (verified: a follow-up `migrate dev` produces an empty migration).
- **`ProviderCredential.tenantId` is `ON DELETE CASCADE`**: Prisma's default for an optional relation is SET NULL, which would turn a deleted tenant's own key into a gateway-wide key used by everyone.
- **Upserting credentials uses raw SQL `ON CONFLICT`**: Prisma's upsert cannot target a nullable compound key or a partial index.
- **`keyVersion` on credentials + versioned master keys in SecretBox**: rotation can add v2 while v1 rows still decrypt. Only v1 exists today.
- **Credential ciphertext is bound to its row** with AES-GCM additional data `provider:tenantId|global`; a ciphertext copied into another row fails to decrypt.
- **API key format**: `tg_live_` + 43 base64url chars (256 random bits). Visible prefix = first 16 chars. SHA-256 without salt is enough for keys with 256 bits of entropy.
- **Lookup by hash, then constant-time compare** of the stored and computed hash. The lookup key is a hash of a random secret, so it leaks nothing useful through timing.
- **Key cache entries hold a snapshot** (revoked, tenant disabled, expiresAt, allowed models). Every rule, including expiry, is evaluated on every request, so a key expiring while cached is rejected at once.
- **"Not found" is cached for 10 s** (`KEY_NEGATIVE_CACHE_TTL_SECONDS`) with `SET NX`, so it can never overwrite a real entry.
- **Tenant-wide invalidation via a Redis set of cached key hashes per tenant**, dropped atomically by a Lua script when the tenant's status changes (disable or re-enable).
- **Invalidation leaves a 30 s "block" marker** per key/tenant; cache writes are refused while it exists (atomic check in Lua). This closes the race where a request that read Postgres just before a revoke would write the stale entry back afterwards.
- **Lua scripts assume single-node Redis or Sentinel**: the tenant script deletes keys built from set members, which Redis Cluster would reject across slots. Use hash tags if Cluster is needed.
- **If cache invalidation fails, the admin call returns 503 `cache_invalidation_failed`**: the database change is already saved, the response says so, and retrying is safe. Cached copies expire within the TTL regardless.
- **Redis down during auth: fall back to Postgres. Postgres down: cached keys work, uncached get 503 with `Retry-After: 1`**. Both down: 503. Never allowed by default.
- **Error messages for revoked / expired / disabled tenant differ** (as the spec asks) but contain no ids, names or key material. Malformed and unknown keys share one message.
- **Models and credentials are cached in process memory (30 s)** and the last good snapshot keeps serving if Postgres is down. Admin changes refresh the local instance at once; other instances within the TTL.
- **Upstream errors**: provider 400/413/422 → 400 with the provider's message (credential-looking strings scrubbed); provider 401/403 → 502 `provider_auth_failed` (the client's key was fine, and OpenAI's 401 text can include part of the provider key); 404 → 502; 429, 5xx, timeouts, network errors and malformed bodies → 502 with a specific code. *(Phase 2 adds retries and fallbacks in front of this mapping.)*
- **`model: "auto"` → 400 `auto_routing_not_available`** until Phase 6. *(`stream: true` was rejected the same way until Phase 2.)*
- **`/v1/embeddings` is deferred to Phase 4**, where the cache needs it (the spec's Phase 1 list leaves it out).
- **Response body `model` is left as the provider returned it.** *(Phase 2 changed `x-tokenguard-model` to the upstream model actually used; see below.)*
- **Disabled models behave exactly like unknown ones (404)**, and `/v1/models/{id}` returns 404 for models the key may not use, so keys cannot probe for hidden models.
- **Gemini**: params it cannot express (including `logprobs`, `user` and any unknown param) are dropped, logged by name only, and listed in `x-tokenguard-dropped-params`. Images and files must be base64 data URLs (http URLs → 400 naming the part; Gemini cannot fetch arbitrary URLs). Consecutive same-side messages are merged; tool results are matched to tool calls by `tool_call_id`; JSON schema uses `responseJsonSchema` and tools use `parametersJsonSchema` (full JSON Schema).
- **Mock provider for Gemini** is controlled by the upstream model name (`-error-<status>`, `-malformed`, `-blocked`) because Gemini's request format has no place for the `mock` object.
- **Phase 2 fallback chains are not blocked**: adapters are stateless and take a `ProviderTarget` (provider, upstream model, base URL, key) per call, and provider/model headers are set from the target actually used. Phase 2 will add a `ModelRoute` table (model id → ordered provider/upstream-model entries); today's `Model.provider` / `Model.upstreamModel` become each model's first route in that migration.
- **Seeding is a compiled CLI (`dist/cli/seed.js`)** so it runs inside the production image; it prints a new API key once.
- **Compose runs migrations in a one-shot `migrate` service** built from the image's build stage (which has the Prisma CLI); the gateway starts only after it succeeds. Compose also forces `LOG_PRETTY=false`, since pino-pretty is not in the image.

## Phase 2

- **Fallback chains are a `ModelRoute` table** (model id → ordered provider + upstream model), as planned in Phase 1. Context window, output limit and tool/vision/JSON support moved from `Model` to each route, because a fallback can be a different model (groq llama → gemini-2.5-flash). The migration copies each model's old columns into route 0 before dropping them (tested by replaying the migration on old-style rows).
- **The admin API replaces a model's whole chain at once** (`PUT /admin/models/{id}` with `routes: [...]`, 1–8 entries) in one transaction, so a reader never sees a half-written chain.
- **The key's `allowed_models` applies to the requested model id**; its routes are the operator's choice of where to send it, so a fallback never needs separate permission.
- **`x-tokenguard-model` is now the upstream model that answered**, not the requested id: with fallbacks, the requested id says nothing about who answered.
- **Capability and context checks run before any provider call** and skip routes that cannot serve the request: tools, vision (image parts), JSON mode (`json_object`/`json_schema`), prompt + requested output > context window, and `max_tokens`/`max_completion_tokens` > the route's output limit. No route left → 400 `model_capability_unsupported` (param of the first failed check) or `context_length_exceeded` when every route failed on context, listing each route's reason.
- **Prompt tokens are estimated with `gpt-tokenizer` (o200k_base)** for every provider, plus OpenAI's per-message overhead, tool definitions and a flat 85 tokens per image. Other providers tokenize differently, so it is an estimate; no safety margin is added because a margin would reject valid requests (a provider's own context error still comes back as a 400).
- **Provider HTTP uses one undici `Agent`** (connection pooling + a real TCP/TLS connect timeout). undici's own header/body timeouts are disabled; the gateway enforces its timeouts with abort signals whose reason says which timeout fired, so a timeout can be told apart from a client disconnect.
- **Timeouts**: connect (`PROVIDER_CONNECT_TIMEOUT_MS`, 10 s); streaming TTFT = request sent → first chunk (`STREAM_TTFT_TIMEOUT_MS`, 60 s, generous for reasoning models); streaming idle = gap between chunks (`STREAM_IDLE_TIMEOUT_MS`, 30 s), paused while the gateway waits for a slow client; non-streaming attempt (`PROVIDER_TIMEOUT_MS`, 60 s), since a non-streaming body only arrives at the end; total (`REQUEST_TIMEOUT_MS`, 5 min) covering retries, fallbacks and the whole stream.
- **Retried**: network errors, timeouts, 429, 5xx. **Not retried but falls back**: 401/403 (our credential), 404 (model unknown upstream), malformed 200, missing credentials. **Stops everything**: provider 400/413/422 (the request itself is the problem; another provider would reject it too, and the client needs the message).
- **Retry-After above `RETRY_AFTER_MAX_MS` (10 s) is not waited for**: the route is given up and the next one tried, instead of waiting less than the provider asked (which would likely just get another 429). No retry starts unless its wait ends before the request deadline.
- **Retries per route, `RETRY_MAX_RETRIES` = 2 by default**; `x-tokenguard-retries` counts retries across all routes, and `x-tokenguard-fallback: true` means a route other than the model's first answered (including when the first was skipped by a capability check).
- **Circuit breaker is in memory, per provider, per gateway instance**: no Redis round trip on the hot path, and each instance protects its own outbound traffic. Counted failures: network, timeouts (not the overall request deadline), 429, 5xx, malformed, and mid-stream failures. 4xx and client disconnects do not count. Half-open lets one probe at a time through.
- **Errors**: several routes all failed → 502 `all_providers_failed` naming each `provider/upstream_model` and its reason; every route skipped because circuits are open → 503 `providers_unavailable` with `Retry-After`; a single route keeps its specific code (`provider_timeout`, `provider_rate_limited`, ...) so one-route models behave as in Phase 1; request deadline → 504 `request_timeout`.
- **Fallback is allowed until the first data chunk is forwarded**, not until the first byte on the wire: SSE headers and `: ping` comments carry no answer text, so switching provider after them is invisible to the client. Headers are sent with the first chunk, or by the first heartbeat if the wait is longer. In that case the `x-tokenguard-*` result headers are left out rather than guessed, and errors arrive as an SSE error event instead of a JSON body.
- **A stream "succeeds" (for retries and the circuit breaker) at its first chunk.** Errors after that are reported in-stream (error object + `[DONE]`) and still count against the provider's circuit.
- **An OpenAI-compatible stream that ends without `[DONE]` and without any `finish_reason` is a failure** (cut off); a Gemini stream must end with a `finishReason`. A `data: {"error": ...}` event mid-stream (OpenRouter does this) is treated as a provider error.
- **The gateway always asks for `stream_options.include_usage`** so billing has real numbers, and strips the usage chunk unless the client asked for it. When a provider sends no usage, usage is estimated from the text actually streamed and marked `usageEstimated`. Estimated usage is not invented for the client.
- **Stream chunks are parsed and re-serialized** (fields passed through untouched, key order may differ), so usage and generated text can be counted.
- **Client disconnect** (response `close` before finish) aborts the upstream request through the same abort signal, at any stage (waiting for the first token, mid-stream, or during a retry wait). The request is logged as `client_cancelled` with the tokens generated so far; a disconnect never counts against the provider's circuit.
- **One "chat completion finished" log line per request** (status, provider, upstream model, retries, fallback, per-route outcomes, token counts, usageEstimated, TTFT, latency; never prompts or keys). Phase 3 will send the same record to ClickHouse as the usage event.
- **Mock provider additions**: `times`/`key` (fail only the first N calls, so retries can succeed), `target_models` (fail only some routes, so fallbacks can succeed), a `stall` scenario (silence with the connection open, for TTFT and idle timeouts), a count of responses the client closed early (proves the upstream request was aborted), and a Gemini `streamGenerateContent` endpoint.
- **Provider connections are closed after the HTTP server has drained** during shutdown, so streams that are still finishing keep their upstream connection.

### Phase 2 follow-ups

- **Circuit breaker keyed by provider + credential** (`mock:global`, `mock:tenant:<id>`): a tenant's own key failing (for example its own 429s) only opens that tenant's circuit. Everyone on the gateway-wide key shares one circuit, which is right because they share its limits.
- **The seed is idempotent**: models and the mock credential are upserted, the `dev` tenant is found by name (the oldest one, since names are not unique), and a key is created only if that tenant has no usable `dev key`. An existing key cannot be printed again, so only its prefix is shown; revoke it to get a new one. A disabled `dev` tenant is reported and left disabled.
- **Streams that outlast `SHUTDOWN_TIMEOUT_MS` are ended, not cut**: shutdown asks each open stream to stop (aborting its upstream call), each writes an error event (`server_shutting_down`, 503-style) and `[DONE]`, and sockets close only after that (at most 1 s more). A stream still waiting for its first token gets a JSON 503 with `Connection: close`.
- **Idle keep-alive connections are closed every 100 ms while draining**, not only once at the start, so a request that finishes during shutdown does not hold the server open until the timeout.
- **The mock respects backpressure** (waits for `drain`) like a real server, which is what lets the end-to-end slow-client test prove the gateway stops reading upstream when the client stops reading.
- **CI uses `actions/checkout@v5` and `actions/setup-node@v5`**: the v4 actions target Node 20, which GitHub Actions deprecated.

## Phase 3 – Limits & accounting

- **Keys without limits use env defaults**: `RATE_LIMIT_DEFAULT_RPM=60`, `RATE_LIMIT_DEFAULT_TPM=200000` (decided at plan approval). Per-key `rpm_limit`/`tpm_limit` override them and travel in the cached key entry, so admission needs no database read; changing them invalidates the cache entry at once.
- **Sliding window = Redis sorted set + hash + running token total per key, in one Lua script.** Expiry, both checks and the insert are atomic, so concurrent requests cannot overshoot (tested: 50 parallel at limit 10 → exactly 10). Time comes from Redis `TIME`, so instances with skewed clocks share one window.
- **Sorted-set member = request id plus a random 8-char suffix.** The request id may come from the client (`x-request-id`); a client reusing one id would otherwise overwrite its own entry and shrink its window.
- **Token-limit estimate = prompt estimate + `max_tokens`/`max_completion_tokens` × `n`** (prompt only when none is given), replaced by the actual count after the call. A request larger than the whole per-minute limit gets 429 `request_too_large` (it can never pass, but OpenAI also uses 429 for this).
- **Admission runs once per request**, after validation, model lookup and capability checks, and before the first provider call. Retries and fallbacks never consume more. Requests rejected before that (400/403/404) do not count toward limits.
- **Failed requests still count as requests** but give their tokens and money back: otherwise a client could hammer the gateway with requests that fail upstream without ever hitting its request limit.
- **Settlement**: all providers fail, a provider 4xx before any token, or a cancel before any token → release (tokens and reservation returned, $0). Anything that produced tokens → the actual count and the actual cost, even above the reservation.
- **Budget reservation = cost of prompt estimate + max output at the highest price among the candidate routes**, reserved on the key's and the tenant's counters in one Lua script. Without `max_tokens` only the prompt is reserved, so the final charge can exceed the reservation (documented in Known limitations).
- **A budget is exceeded once spend reaches it, or when the reservation would take it over**: 429 `budget_exceeded` with `Retry-After` until the start of next month (UTC). A budget of 0 blocks all requests.
- **Budgets are per UTC calendar month**, counted in integer micro-dollars in Redis (`tg:budget:{key|tenant}:<id>:<YYYY-MM>`, expiring after 40 days). A missing counter is rebuilt from ClickHouse (`sum(cost_usd)` for the month) with `SET NX`; if ClickHouse is unavailable the request follows `RATE_LIMIT_FAILURE_MODE`.
- **`RATE_LIMIT_FAILURE_MODE` (default `fail_open`) covers both Redis and the budget spend source.** fail_open serves the request without the failed check and logs a warning (at most every 10 s per message); fail_closed answers 503 `rate_limit_unavailable` with `Retry-After: 1`.
- **Missing price → conservative default, never $0** (decided at plan approval): `DEFAULT_PRICE_INPUT_PER_MTOK`/`DEFAULT_PRICE_OUTPUT_PER_MTOK`, else the highest input and output price in the table, else $15/$75 per million for an empty table. The event is flagged `price_missing`; a warning is logged at most once per model per hour.
- **Prices are append-only and cannot be back-dated** (`effective_from` must be now or later, with 60 s tolerance): recorded costs never change, and a lookup for any past time gives the price that applied then. Prices are cached in memory like models (`REGISTRY_CACHE_TTL_MS`); the instance that took the admin call reloads at once.
- **Money columns are `DECIMAL(14,6)` in Postgres and `Decimal(18,9)` in ClickHouse**; costs are computed in integer micro-dollars (rounded up), so sums never drift.
- **The seed adds reference prices** for every seeded route that has no price yet (effective 2025-01-01). It never adds a row for a model an admin already priced. Prices must be checked against the providers' current lists.
- **Usage events add `key_id`, `price_missing` and `stream`** to the spec's columns: `key_id` lets per-key budgets be rebuilt (the prefix is not guaranteed unique), the other two explain costs on the dashboard. `pii_counts` is a `Map(String, UInt32)`; `route_tier` is empty until Phase 6; `cache_status` is `none` until Phase 4.
- **Requests rejected by admission are recorded** as usage events with status `rejected` (0 tokens, $0), so the dashboard can show rate-limit pressure.
- **Gateway overhead = latency − time waiting on providers (including retries and backoff) − time waiting on the client** (backpressure). It is the gateway's own work: auth, validation, admission, pricing, serialization.
- **ClickHouse deduplication**: each batch gets a UUID when it is cut and keeps it through every retry and spill; it is sent as `insert_deduplication_token`, and the table sets `non_replicated_deduplication_window = 10000` (a plain MergeTree ignores the token without it). Tested: re-inserting a batch, and a "failed" insert that actually landed, are stored once.
- **The DDL lives in `src/db/clickhouse.ts`** (not a separate SQL file), so the image needs no extra files. It runs at startup and again lazily before the first insert, so a ClickHouse that is down at startup never blocks the gateway.
- **Usage pipeline limits**: flush every `USAGE_FLUSH_INTERVAL_MS` (1 s) or at `USAGE_BATCH_SIZE` (500). While ClickHouse is down, batches are retried with exponential backoff (1 s → 30 s). Past `USAGE_BUFFER_MAX` (50k) events in memory, the oldest batches spill to a Redis list capped at `USAGE_SPILL_MAX` (500k) **events** (counted exactly with a side counter). Beyond the cap the oldest batches are dropped, counted and logged at error level. Spilled batches are written back, oldest first, after a successful insert.
- **Shutdown order**: HTTP drains → provider connections close → usage buffer flushes (what ClickHouse does not take in 5 s is spilled to Redis) → ClickHouse client → Redis → Postgres.
- **ClickHouse is a non-critical `/ready` component** by default: usage is buffered while it is down, so the gateway can keep serving.
- **Settlement runs after the response is sent** for successful requests (it never delays the client); for errors it runs just before the error response. Either way it never throws.
