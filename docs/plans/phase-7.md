# Phase 7 – Dashboard, benchmarks, docs

## Dashboard
- `GET /admin/stats?from=&to=&tenant_id=` (admin token). Reads usage_events and returns:
  - totals: requests, errors, rejected, error rate, cache hit rate, cost and cost saved, tokens, fallbacks;
  - latency and gateway overhead p50/p95/p99 (successful requests only);
  - per-provider requests/errors/error rate; route tier mix; top models by cost;
  - PII redaction counts by type;
  - a timeline with gaps filled.
- One `UsageStats` interface, two implementations:
  - ClickHouse: parameterised SQL with `quantilesExact`.
  - Memory (tests and local runs): the same definitions in TypeScript.
- The window defaults to the last 24 h and is capped at 92 days. The bucket size is picked from the window, so there are at most about 300 points.
- If ClickHouse is down, the endpoint returns a 503 in OpenAI error format. It never shows partial numbers as if they were complete.
- `GET /dashboard` is a static HTML page with a separate `dashboard.js`, which satisfies helmet's default CSP with no inline script.
  - It asks for the admin token, keeps it in `sessionStorage` only, and calls `/admin/stats`.
  - All values are written with `textContent`, never `innerHTML`.
  - The page itself holds no data and needs no token. The data needs the token.

## Benchmarks (bench/, raw results in bench/results/)
1. **overhead.** Gateway overhead p50/p95/p99 at 50/200/500 concurrent requests.
   - Setup: mock provider (fixed latency), cache off.
   - The gateway runs in its own process with real Postgres/Redis/ClickHouse (the test databases), so the load generator does not share its event loop.
   - Reports the gateway's own `gateway_overhead_ms` from usage events and client-side latency minus mock latency.
2. **cache.** Cache hit rate and cost saved on a realistic query set with exact repeats and paraphrases, replayed through the gateway.
3. **semantic-fp.** False-positive rate on "similar but different" pairs, with and without the number/entity guard, plus the true-paraphrase hit rate.
   - Needs a real embedding model, so it runs with whatever embedder is configured.
   - The mock embedder is only a plumbing check and is labelled as such.
4. PII and routing evals already exist (`bench:pii`, `bench:routing`).

## Docs
- README overhaul: Mermaid architecture diagram, setup guide, feature list, benchmark results, Known limitations.
- DECISIONS Phase 7.
