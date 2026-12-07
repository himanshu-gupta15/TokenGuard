# TokenGuard

Open-source, OpenAI-compatible LLM gateway: point the official OpenAI SDK at TokenGuard by changing only `baseURL` and `apiKey`, and get caching, PII redaction, cost-aware routing, retries/fallbacks, rate limits and usage analytics.

> **Status: Phase 2 (streaming & reliability).** `POST /v1/chat/completions` (streaming and non-streaming) and `GET /v1/models` work with the OpenAI SDK, against OpenAI, Groq, OpenRouter, Gemini and the mock provider, with retries, fallback chains, a circuit breaker and capability checks. Rate limits and accounting arrive in Phase 3.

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

## Admin API

All `/admin/*` routes take `Authorization: Bearer $ADMIN_TOKEN` (gateway API keys are refused).

| Method & path | Purpose |
| --- | --- |
| `POST /admin/tenants` `{name}` | Create a tenant |
| `GET /admin/tenants/{id}` | Read a tenant |
| `PATCH /admin/tenants/{id}` `{status: active\|disabled}` | Enable/disable; all of the tenant's cached keys are dropped immediately |
| `POST /admin/tenants/{id}/keys` `{name, allowed_models?, expires_at?}` | Create an API key; the plaintext `key` is returned once |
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
| `npm run test:db` | Same contract tests against real Postgres + Redis. Needs `TEST_DATABASE_URL` (name ending in `_test`) and `TEST_REDIS_URL` (non-zero DB) |
| `npm run db:migrate` / `npm run db:seed` | Apply migrations / create or update the dev tenant, key and models (idempotent: re-running creates nothing twice and keeps the existing key) |
| `npm run lint` / `npm run typecheck` | ESLint / `tsc --noEmit` |
| `npm run mock` | Start the mock provider (`MOCK_PORT`, default 9090) |

## Configuration

All config comes from environment variables, validated at startup; the server refuses to start and lists every problem if anything is invalid. See [.env.example](.env.example).

## Health and readiness

- `GET /health`: always 200 while the process serves HTTP.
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

It also serves `GET /v1/models`, deterministic `POST /v1/embeddings`, and Gemini `generateContent` / `streamGenerateContent` endpoints controlled by the model name (`...-error-<status>`, `...-malformed`, `...-blocked`, `...-midstream-fail`).

## Graceful shutdown

On SIGTERM/SIGINT: mark draining, stop accepting connections, let in-flight requests and streams finish (up to `SHUTDOWN_TIMEOUT_MS`). Streams still open after that get a final SSE error event (`server_shutting_down`) and `data: [DONE]` before their connection closes, and their upstream requests are aborted; a stream still waiting for its first token gets a JSON 503 instead. Then buffers are flushed and datastore connections closed.

## Known limitations

- **A slow first token sends headers early.** If the first chunk takes longer than `STREAM_HEARTBEAT_MS` (15 s), a heartbeat sends the response headers before the provider is known. The `x-tokenguard-*` result headers are then missing, and a failure before the first chunk arrives as an SSE error event instead of a JSON error with a 5xx status. Fallback still works in that window.
- **Circuit breaker state is per gateway instance.** Each instance learns about a failing provider on its own; with N instances, a provider can see up to N times `CIRCUIT_FAILURE_THRESHOLD` failures before every instance stops calling it.
- **Connect timeout precision is about one second.** undici checks connect timeouts on a coarse timer, so `PROVIDER_CONNECT_TIMEOUT_MS=300` fired after roughly 1 s in testing. Values of several seconds (the default is 10 s) behave as configured.
- **One tokenizer for every estimate.** Context-window checks and missing-usage estimates use `o200k_base` for all providers, plus a flat 85 tokens per image. Llama, Gemini and others tokenize differently, so a request close to a model's limit can pass the check and still be rejected by the provider (which returns a 400).
- **Redis Cluster is not supported.** The key-cache Lua scripts touch keys derived from set members, which Cluster rejects across slots. Use a single Redis node or Sentinel.
- **Admin changes to models and provider keys take up to 30 seconds to reach other instances** (`REGISTRY_CACHE_TTL_MS`). The instance that handled the admin call applies them at once. API-key revocation and tenant disabling are immediate everywhere (they go through Redis).

## Design decisions

See [DECISIONS.md](DECISIONS.md).
