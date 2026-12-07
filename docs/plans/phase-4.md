# Phase 4 – Caching (exact + semantic)

## Flow (POST /v1/chat/completions)

auth → validate → model + capability checks → **admission** (a hit still counts as a request)
→ **cache lookup** → hit: answer from cache (JSON or replayed SSE), settle 0 tokens / $0,
record `cost_saved_usd` → miss: call providers, then store the answer.

1. **Bypass** (`x-tokenguard-cache: bypass`): `temperature` > `CACHE_MAX_TEMPERATURE` (0.3),
   `n` > 1, tools / tool_choice / tool messages, images, `seed`, `logprobs` / `top_logprobs`,
   `x-tokenguard-cache: skip`, `Cache-Control: no-cache` or `no-store`.
2. **Exact** (Redis): key = SHA-256 of canonical JSON {tenant, model, messages, every
   answer-affecting param}. Stored under `tg:cache:{tenant}:e:<hash>` with `CACHE_TTL_SECONDS`.
3. **Single-flight**: on an exact miss, take a Redis lock for the key. Holders continue; others
   poll the exact entry for up to `CACHE_LOCK_WAIT_MS`, and fall through to a normal call if
   the lock disappears without an entry (holder failed) or the wait ends.
4. **Semantic** (Qdrant, holder only): embed the last user message plus the previous
   `CACHE_CONTEXT_MESSAGES` messages; search with mandatory filters tenant_id + namespace
   (model + system-prompt hash + params) + not expired; hit if score ≥ the tenant's threshold
   (default 0.95) **and** the number/entity guard passes.
5. **Store** only answers with one choice, `finish_reason: stop`, non-empty text, no tool calls.
   Max `CACHE_MAX_ENTRIES_PER_TENANT` entries per tenant (oldest evicted, Redis + Qdrant).

Every cache step fails open: errors and timeouts (`EMBEDDING_TIMEOUT_MS`, `QDRANT_TIMEOUT_MS`)
are logged (throttled) and treated as a miss; storing never delays or fails the response.

## Number / entity guard

Before a semantic hit is returned, both texts must have the same numbers (incl. percentages,
decimals, number words), dates (month/weekday names, relative days), named entities
(capitalized words that are not common words, quoted strings), negation, and comparison words
(more/less, before/after, max/min, ...).

## Other

- Per-tenant similarity threshold (new nullable Tenant column), carried in the cached key.
- `DELETE /admin/tenants/:id/cache` purges Redis entries and Qdrant points.
- Headers `x-tokenguard-cache: hit-exact | hit-semantic | miss | bypass`,
  `x-tokenguard-cache-similarity` on semantic hits.
- Embeddings: `EMBEDDING_PROVIDER` = openai | gemini | mock | none (gateway-wide credential).
- Usage events: `cache_status`, `similarity`, `cost_saved_usd` (cached tokens at today's price).
- The cache stores what the provider returned; Phase 5 makes that the redacted text.
- `CACHE_OP_TIMEOUT_MS` bounds every single Redis / Qdrant cache call (a hung backend is a miss).
- `POST /v1/embeddings` (deferred from Phase 1): OpenAI-compatible passthrough, Gemini
  `batchEmbedContents` translation, same auth / fallbacks / limits / usage as chat, not cached.

## Tests (memory + real Redis/Qdrant)

Tenant A never gets tenant B's answer (exact and semantic, same text); system prompt and params
separate namespaces; numbers / negation / names / dates mismatch → miss; bypass rules; stream
replay of a cached answer; 50 identical concurrent requests → 1 provider call; lock holder fails
→ waiters fall through; Redis down, Qdrant down, embeddings down → served normally;
TTL / max entries / purge; hits cost $0 and record cost saved.
