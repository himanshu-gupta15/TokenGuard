# Phase 3 – Limits & accounting

Approved plan, with the changes requested at approval time.

## Request flow (chat completions)

1. Auth → parse → model lookup → capability checks (unchanged).
2. **Admission** (once per request, never per retry):
   - Rate limit: Redis Lua sliding window per key. One sorted set (member = request id plus a
     random suffix, score = time) and one hash (member → reserved tokens) plus a running token
     total. requests/min and tokens/min are checked and recorded atomically.
     Token estimate = tokenizer prompt estimate + `max_tokens`/`max_completion_tokens` if given.
   - Budget: reserve the worst-case cost (prompt estimate + max output, at the highest price
     among the candidate routes) on the key's and the tenant's monthly counters (UTC month,
     micro-dollars in Redis), atomically. Missing counter → rebuild from ClickHouse; ClickHouse
     unavailable → `RATE_LIMIT_FAILURE_MODE`.
   - Rejections: 429 `rate_limit_exceeded` / `budget_exceeded` with Retry-After. Redis down →
     `RATE_LIMIT_FAILURE_MODE` (fail_open default, loud throttled warning; fail_closed → 503).
3. Provider call (unchanged).
4. **Settle** (exactly once):
   - Tokens actually generated: provider usage, else the estimate (`usage_estimated`).
   - Total failure (all providers fail, 4xx before any token, cancelled before any token) →
     release the token and budget reservations.
   - Otherwise reconcile the token window and charge the actual cost, even above the
     reservation (no max_tokens given).
5. **Usage event** to the async buffer → ClickHouse.

Phase 4 hook: a cache hit settles with 0 tokens and $0 (it still counts as a request), and sets
`cost_saved_usd`.

## Pricing

- `ModelPrice` (provider, upstreamModel, inputPerMTok, outputPerMTok, effectiveFrom). Append-only;
  the price in effect at request time is used.
- No price → conservative default (`DEFAULT_PRICE_*_PER_MTOK`, default = highest price in the
  table), `price_missing: true`, warning at most once per model per hour.

## Usage pipeline

- In-memory buffer, flushed every `USAGE_FLUSH_INTERVAL_MS` or `USAGE_BATCH_SIZE` events.
- Every batch has a UUID used as `insert_deduplication_token`; the table sets
  `non_replicated_deduplication_window`, so a retried batch is not counted twice.
- ClickHouse down: batches stay in memory (with their id) up to `USAGE_BUFFER_MAX` events, then
  spill to a Redis list capped at `USAGE_SPILL_MAX` events (oldest dropped, counted, error log),
  retried with backoff. Redis down too → dropped with a counter and an error log.
- Shutdown: flush (then spill what is left) before Redis closes.
- Writing usage never blocks or fails a request.

## Admin

- `PATCH /admin/keys/:id` – rpm_limit, tpm_limit, monthly_budget_usd.
- `PATCH /admin/tenants/:id` – also accepts monthly_budget_usd.
- `POST /admin/prices`, `GET /admin/prices`.
- `GET /admin/tenants/:id/spend` – current month spend and budget.

## Tests

- Memory and real (Redis + ClickHouse) contract suites for the rate limiter, budgets and the
  usage sink/spill.
- 50 parallel requests at limit 10 → exactly 10 pass (real Redis and memory).
- Retrying the same batch in ClickHouse does not double-count.
- Release on total failure and on 4xx; cancelled stream bills generated tokens only.
- Missing price, buffer overflow → spill → cap, Redis down fail_open / fail_closed.
