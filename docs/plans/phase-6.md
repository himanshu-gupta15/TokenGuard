# Phase 6 – Cost-aware routing (`model: "auto"`)

## Flow

auth → validate → PII redaction → **classify** (redacted request) → tier → **plan**: one
fallback chain over the tier models' routes → capability / context checks → admission → cache
(namespace `auto`) → run the chain (retries, circuit breaker, fallbacks) → headers + usage event.

## Classifier (`src/routing/classifier.ts`)

Behind a `RouteClassifier` interface (`classify(request, needs) → { tier, reason, features }`)
so a small ML model can replace it. The heuristic scores:

| Feature | Effect |
| --- | --- |
| prompt length (tokens) | > 400: +1, > 1500: +2 |
| turns (user messages) | ≥ 4: +1 |
| code (fences, code-like lines) | +2; with debug/optimize/refactor words: +1 |
| math (LaTeX, equations, math words) | +2 |
| strong reasoning words (prove, step by step, analyze, derive, design a system, trade-offs, ...) | +2 each, up to +4 |
| medium task words (explain, write an email / essay, compare, plan, outline, ...) | +1 each, up to +2 |
| requested output (`max_tokens`) | ≥ 800: +1, ≥ 2000: +2 |
| tools / JSON mode | +1 |
| simple task cue (translate, summarize, fix grammar, classify, extract, what is ...) with nothing else | −2 |

score ≤ 0 → cheap, 1–3 → standard, ≥ 4 → strong. The reason names the features that decided it.

## Plan (`src/routing/autoRouter.ts`)

- Tiers map to model ids in config: `ROUTING_CHEAP_MODELS`, `ROUTING_STANDARD_MODELS`,
  `ROUTING_STRONG_MODELS` (comma-separated; unset = `auto` answers 400 `auto_routing_not_configured`).
- Order: the chosen tier, then the tiers above it, then the tiers below (last resort).
- Each tier model's routes go through the capability/context checks: a tier whose routes cannot
  serve the request (context window, tools, vision, JSON mode) is skipped upward, with the reason.
- The whole chain runs through the existing fallback runner, so circuit-open or failing
  providers move to the next route and then the next tier: never fail while another tier works.
- The key must allow `auto` and each tier model (empty allow-list = everything).

## Output

- Headers `x-tokenguard-route-tier` (tier that answered) and `x-tokenguard-route-reason`.
- Log line `routing decision` (tier, reason, chosen model, numeric features: never prompt text).
- Usage event `route_tier`; `requested_model: auto`.
- `/v1/models` lists `auto` when configured.

## Eval (`bench/routing-eval.json`, `bench/routing-eval.ts`)

120+ prompts labeled cheap / standard / strong. The script reports accuracy, a confusion
matrix, under-routing (strong prompts sent lower), and estimated cost vs. always using the strong
model (reference prices of the configured tier models, output length per labeled tier).

## Tests

Classifier unit tests per feature; tier ordering; context window forces upward; capabilities
(tools, vision, JSON) pick a capable tier; all providers of the chosen tier circuit-open → next
tier; failing tier → next tier; nothing works → error; headers, logs, usage event; key allow-list;
not configured → 400; cache with auto; streaming; eval accuracy guard.
