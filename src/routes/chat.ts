/**
 * POST /v1/chat/completions, streaming and non-streaming.
 *
 * 1. Validate, find the model, check the key may use it.
 * 2. Drop routes that cannot serve the request (tools, vision, JSON mode, context window,
 *    output limit). None left: 400.
 * 3. Try the remaining routes in order with retries and the circuit breaker
 *    (src/reliability/fallback.ts).
 * 4. Streams: fallback is possible only until the first chunk is forwarded. After that a
 *    failure is reported inside the stream (error event, then [DONE]).
 *
 * 5. Admission (rate limits and budget reservation) happens once per request, after the
 *    checks above and before the first provider call; retries and fallbacks do not repeat it.
 *
 * Every admitted request ends with exactly one Outcome.finish(): one "chat completion finished"
 * log line (no prompt, no keys), the settlement of its rate-limit and budget reservations, and
 * one usage event for ClickHouse.
 */
import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { Router } from 'express';
import type { Admission, Ticket } from '../accounting/admission.js';
import { costMicros, microsToUsd, type PriceBook } from '../accounting/pricing.js';
import { countTextTokens } from '../accounting/tokens.js';
import type { UsageBuffer } from '../accounting/usageBuffer.js';
import type { UsageEvent, UsageStatus } from '../accounting/usageEvent.js';
import type { AuthContext, Authenticator } from '../auth/authenticator.js';
import type { CacheLookup, CacheService } from '../cache/cacheService.js';
import type { CacheEntry } from '../cache/exactCache.js';
import { chunksFromCache, completionFromCache } from '../cache/replay.js';
import type { ModelRoute } from '../db/store.js';
import { ApiError } from '../errors.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { getAuth, requireApiKey } from '../middleware/auth.js';
import { toClientError } from '../providers/errors.js';
import type { StreamRegistry } from '../lifecycle.js';
import type { Adapters, ProviderRegistry } from '../providers/registry.js';
import { ProviderError, type ChatChunk, type ChatCompletion, type ChatStream, type ProviderTarget } from '../providers/types.js';
import type { CircuitBreaker } from '../reliability/circuitBreaker.js';
import { piiTypesFor, redactChatRequest, restoreCompletion } from '../pii/chat.js';
import type { PiiType } from '../pii/detectors.js';
import { PiiSession } from '../pii/session.js';
import { ChunkRestorer } from '../pii/streamRestorer.js';
import { FallbackError, lastCalledProvider, runWithFallback, type FallbackSuccess, type RouteLog } from '../reliability/fallback.js';
import type { RetryPolicy } from '../reliability/retry.js';
import { GatewayTimeout, timeoutController } from '../reliability/timeouts.js';
import { AUTO_MODEL, isRoutingConfigured, planAuto, routeHeaders, routingErrors, type AutoPlan, type TierModels } from '../routing/autoRouter.js';
import type { RouteClassifier, Tier } from '../routing/classifier.js';
import { checkRoute, noRouteCanServe, requestNeeds, type RequestNeeds } from '../routing/capabilities.js';
import { SseWriter } from '../streaming/sseWriter.js';
import { chunkText } from '../streaming/upstream.js';
import { parseChatRequest, type ChatRequest } from '../validation/chatRequest.js';

export interface ChatTimeouts {
  /** One non-streaming attempt. */
  attemptMs: number;
  ttftMs: number;
  idleMs: number;
  heartbeatMs: number;
  /** Whole request, including retries, fallbacks and the full stream. */
  requestMs: number;
}

export interface ChatDeps {
  authenticator: Authenticator;
  registry: ProviderRegistry;
  adapters: Adapters;
  breaker: CircuitBreaker;
  retry: RetryPolicy;
  timeouts: ChatTimeouts;
  random?: () => number;
  /** Lets graceful shutdown end open streams with a final error event. */
  streams?: StreamRegistry;
  accounting: ChatAccounting;
  cache: CacheService;
  pii: { enabled: boolean; detectors: readonly PiiType[] };
  routing: { tiers: TierModels; classifier: RouteClassifier };
  /** DEBUG_LOG_PROMPTS: log the (redacted) messages at debug level. */
  logPrompts?: boolean;
}

export interface ChatAccounting {
  admission: Admission;
  prices: PriceBook;
  usage: UsageBuffer;
}

export const modelErrors = {
  notFound: (model: string) =>
    new ApiError(404, `The model '${model}' does not exist.`, 'invalid_request_error', 'model_not_found', 'model'),
  notAllowed: (model: string) =>
    new ApiError(403, `This API key is not allowed to use the model '${model}'.`, 'permission_error', 'model_not_allowed', 'model'),
};

export function isModelAllowed(allowedModels: string[], model: string): boolean {
  return allowedModels.length === 0 || allowedModels.includes(model);
}

const shuttingDown = () =>
  new ApiError(503, 'The server is shutting down; the response is incomplete. Please retry.', 'service_unavailable_error', 'server_shutting_down');

/**
 * Facts about one request. finish() runs once: it logs, settles the admission ticket and queues
 * the usage event. Never holds prompts or keys, and never throws.
 */
/**
 * The web-app playground (Phase 9) runs this same handler and wants to show what happened. For
 * a request registered here, a streamed response ends with one `event: tokenguard` SSE event
 * (before [DONE]) holding the redacted messages the provider saw and the request's usage event.
 * Nothing is registered for /v1 traffic, which is unchanged.
 */
export interface ChatInspection {
  /** The messages after PII redaction: exactly what was sent to the provider and the cache. */
  messages: ChatRequest['messages'];
  event: UsageEvent | null;
  routes: RouteLog[];
  route: { tier: string; reason: string; planned_tier: string; skipped: string[] } | null;
}
const inspected = new WeakMap<Request, { messages: ChatRequest['messages'] | null }>();
/** Marks a request for inspection (see ChatInspection). */
export function inspectChat(req: Request): void {
  inspected.set(req, { messages: null });
}

class Outcome {
  provider: string | null = null;
  upstreamModel: string | null = null;
  retries = 0;
  fallback = false;
  routes: RouteLog[] = [];
  usage: { prompt_tokens: number; completion_tokens: number } | null = null;
  completionText = '';
  ttftMs: number | null = null;
  ticket: Ticket | null = null;
  cache: CacheLookup | null = null;
  /** The `model: "auto"` plan, if any. */
  plan: AutoPlan | null = null;
  /** This request's PII mapping (counts go to the usage event; the mapping never does). */
  pii: PiiSession | null = null;
  /** What the provider answered, kept only to decide whether (and what) to cache. */
  answer = { content: '', finishReason: null as string | null, model: '', choices: 0, toolCalls: false };
  /** Time spent waiting on providers and on the client; the rest is gateway overhead. */
  private externalMs = 0;
  private position = 0;

  /** The tier that served (or was planned), for auto requests. */
  get routeTier(): Tier | null {
    if (!this.plan) return null;
    return this.provider ? (this.plan.candidates[this.position]?.tier ?? this.plan.plannedTier) : this.plan.plannedTier;
  }

  /** Route headers for the final result. */
  routeHeaders(): Record<string, string> {
    const tier = this.routeTier;
    return this.plan && tier ? routeHeaders(this.plan, tier) : {};
  }
  private done = false;
  private readonly started = Date.now();
  /** The usage event this request recorded (set by finish). */
  event: UsageEvent | null = null;

  constructor(
    private readonly req: Request,
    private readonly auth: AuthContext,
    private readonly modelId: string,
    private readonly stream: boolean,
    private readonly promptEstimate: number,
    private readonly accounting: ChatAccounting,
  ) {}

  get finished(): boolean {
    return this.done;
  }

  fromRun(run: { routes: RouteLog[]; retries: number }, target?: ProviderTarget, position?: number): void {
    this.routes = run.routes;
    this.retries = run.retries;
    if (target) {
      this.provider = target.provider;
      this.upstreamModel = target.upstreamModel;
      this.fallback = (position ?? 0) > 0;
      this.position = position ?? 0;
    }
  }

  firstToken(): void {
    this.ttftMs ??= Date.now() - this.started;
  }

  /** Awaits `work` and counts the wait as provider/client time, not gateway overhead. */
  async external<T>(work: Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      return await work;
    } finally {
      this.externalMs += performance.now() - started;
    }
  }

  /**
   * The answer as a cache entry, or null if it must not be cached: errors, empty answers,
   * finish_reason other than stop, several choices or tool calls. With PII handling on, also
   * answers in which the detectors still find PII (a value the model produced itself rather
   * than a placeholder): cached, it would be served to other users of the tenant.
   */
  cacheEntry(): CacheEntry | null {
    const a = this.answer;
    if (!this.provider || !this.upstreamModel || a.finishReason !== 'stop' || a.choices !== 1 || a.toolCalls || a.content.trim() === '') return null;
    if (this.pii?.containsPii(a.content)) return null;
    const promptTokens = this.usage?.prompt_tokens ?? this.promptEstimate;
    const completionTokens = this.usage?.completion_tokens ?? countTextTokens(a.content);
    return {
      content: a.content,
      model: a.model || this.upstreamModel,
      provider: this.provider,
      upstreamModel: this.upstreamModel,
      promptTokens,
      completionTokens,
      createdAt: Date.now(),
    };
  }

  async finish(status: UsageStatus, errorCode: string | null = null): Promise<void> {
    if (this.done) return;
    this.done = true;
    try {
      await this.record(status, errorCode);
    } catch (err) {
      this.req.log.error({ error: err instanceof Error ? err.message : String(err) }, 'usage accounting failed');
    }
  }

  private async record(status: UsageStatus, errorCode: string | null): Promise<void> {
    const latencyMs = Date.now() - this.started;
    const hit = this.cache?.entry;
    // Provider-reported usage when we have it; otherwise a tokenizer estimate of only the tokens
    // actually generated (a cancelled stream bills only what was produced; a request that
    // produced nothing bills nothing).
    const generated = !hit && (status === 'ok' || this.completionText.length > 0);
    const promptTokens = this.usage?.prompt_tokens ?? (generated ? this.promptEstimate : 0);
    const completionTokens = this.usage?.completion_tokens ?? countTextTokens(this.completionText);
    const tokens = promptTokens + completionTokens;
    const estimated = this.usage === null && tokens > 0;

    let cost = 0;
    let saved = 0;
    let priceMissing = false;
    if (hit) {
      // A cache hit bills nothing; what the same answer would have cost today is the saving.
      const quote = await this.accounting.prices.quote(hit.provider, hit.upstreamModel, new Date(this.started));
      saved = costMicros(quote, hit.promptTokens, hit.completionTokens);
      priceMissing = quote.missing;
    } else if (this.provider && this.upstreamModel && tokens > 0) {
      const quote = await this.accounting.prices.quote(this.provider, this.upstreamModel, new Date(this.started));
      cost = costMicros(quote, promptTokens, completionTokens);
      priceMissing = quote.missing;
    }

    this.req.log.info(
      {
        status,
        errorCode,
        stream: this.stream,
        model: this.modelId,
        provider: this.provider,
        upstreamModel: this.upstreamModel,
        retries: this.retries,
        fallback: this.fallback,
        routes: this.routes,
        promptTokens,
        completionTokens,
        usageEstimated: estimated,
        costUsd: microsToUsd(cost),
        costSavedUsd: microsToUsd(saved),
        cache: this.cache?.status ?? null,
        routeTier: this.routeTier,
        piiCounts: this.pii?.counts ?? {},
        priceMissing,
        ttftMs: this.ttftMs,
        latencyMs,
      },
      'chat completion finished',
    );

    if (this.ticket) await (tokens === 0 ? this.ticket.release() : this.ticket.settle(tokens, cost));

    this.event = {
      timestamp: new Date(this.started).toISOString(),
      request_id: this.req.requestId,
      tenant_id: this.auth.tenantId,
      key_id: this.auth.keyId,
      key_prefix: this.auth.keyPrefix,
      requested_model: this.modelId,
      final_model: hit ? hit.upstreamModel : (this.upstreamModel ?? ''),
      // A failed request is charged to the last provider called (final_model stays '').
      provider: hit ? 'cache' : (this.provider ?? lastCalledProvider(this.routes)),
      route_tier: this.routeTier ?? '',
      cache_status: this.cache?.status ?? 'none',
      similarity: this.cache?.similarity ?? null,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      usage_estimated: estimated,
      cost_usd: microsToUsd(cost),
      cost_saved_usd: microsToUsd(saved),
      price_missing: priceMissing,
      latency_ms: latencyMs,
      ttft_ms: this.ttftMs,
      gateway_overhead_ms: Math.max(0, Math.round(latencyMs - this.externalMs)),
      status,
      error_code: errorCode,
      retries: this.retries,
      fallback: this.fallback,
      stream: this.stream,
      pii_counts: this.pii?.countsForUsage() ?? {},
    };
    this.accounting.usage.add(this.event);
  }
}

/** Highest cost any candidate route could charge for this request (the budget reservation). */
async function worstCaseCost(prices: PriceBook, candidates: { route: ModelRoute }[], promptTokens: number, outputTokens: number): Promise<number> {
  let worst = 0;
  const at = new Date();
  for (const { route } of candidates) {
    const quote = await prices.quote(route.provider, route.upstreamModel, at);
    worst = Math.max(worst, costMicros(quote, promptTokens, outputTokens));
  }
  return worst;
}

/** Output tokens the request may produce: max output per choice times n (0 if unbounded). */
const requestedOutput = (needs: RequestNeeds, request: ChatRequest): number => (needs.maxOutputTokens ?? 0) * (request.n ?? 1);

export function resultHeaders(run: FallbackSuccess<unknown>, droppedParams: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    'x-tokenguard-provider': run.target.provider,
    'x-tokenguard-model': run.target.upstreamModel,
    'x-tokenguard-retries': String(run.retries),
    'x-tokenguard-fallback': String(run.position > 0),
  };
  if (droppedParams.length > 0) headers['x-tokenguard-dropped-params'] = droppedParams.join(',');
  return headers;
}

/** Collects what the cache needs to know about a streamed answer. */
function noteAnswer(outcome: Outcome, chunk: ChatChunk): void {
  const answer = outcome.answer;
  if (typeof chunk.model === 'string' && !answer.model) answer.model = chunk.model;
  for (const choice of chunk.choices) {
    const index = choice.index ?? 0;
    answer.choices = Math.max(answer.choices, index + 1);
    if (index === 0 && typeof choice.delta?.content === 'string') answer.content += choice.delta.content;
    if ((choice.delta?.tool_calls?.length ?? 0) > 0) answer.toolCalls = true;
    if (index === 0 && choice.finish_reason) answer.finishReason = choice.finish_reason;
  }
}

/** Waits for the next chunk; aborts the upstream call if it takes longer than `ms`. */
async function nextChunk(stream: ChatStream, ms: number, controller: AbortController): Promise<IteratorResult<ChatChunk, void>> {
  const timer = setTimeout(() => controller.abort(new GatewayTimeout('idle')), ms);
  try {
    return await stream.chunks.next();
  } finally {
    clearTimeout(timer);
  }
}

/** The error event sent when a stream breaks after data was already forwarded. */
function midStreamError(err: ProviderError): ApiError {
  if (err.kind === 'timeout' && err.timeoutPhase === 'request') {
    return new ApiError(504, 'The request ran out of time before the response was complete.', 'server_error', 'request_timeout');
  }
  const base = toClientError(err);
  return new ApiError(
    502,
    `The upstream provider (${err.provider}) failed mid-stream; the response is incomplete. ${base.message}`,
    'server_error',
    base.code,
  );
}

/** POST /v1/chat/completions for API keys. */
export function chatRouter(deps: ChatDeps): Router {
  return Router().post('/v1/chat/completions', requireApiKey(deps.authenticator), chatHandler(deps));
}

/** The chat completion handler. It expects `req.auth` to be set (by requireApiKey, or by the playground). */
export function chatHandler(deps: ChatDeps): RequestHandler {
  const { timeouts } = deps;

  /**
   * For an inspected request: record the outcome now, then send it as the `tokenguard` event, so
   * it arrives before [DONE] (or the error event). A no-op for every other request.
   */
  async function sendInspection(req: Request, writer: SseWriter, outcome: Outcome, status: UsageStatus, errorCode: string | null = null): Promise<void> {
    const inspection = inspected.get(req);
    if (!inspection || writer.closed) return;
    await outcome.finish(status, errorCode);
    const plan = outcome.plan;
    const tier = outcome.routeTier;
    const body: ChatInspection = {
      messages: inspection.messages ?? [],
      event: outcome.event,
      routes: outcome.routes,
      route: plan && tier ? { tier, reason: plan.decision.reason, planned_tier: plan.plannedTier, skipped: plan.skipped } : null,
    };
    await writer.event('tokenguard', body);
  }

  const handle = asyncHandler(async (req, res) => {
      const auth = getAuth(req);
      const parsed = parseChatRequest(req.body);

      // PII: everything after this line (cache, providers, logs) sees only placeholders.
      const pii = new PiiSession(
        piiTypesFor({ tenantEnabled: auth.tenantPiiEnabled, tenantDetectors: auth.tenantPiiDetectors, defaultEnabled: deps.pii.enabled, defaultDetectors: deps.pii.detectors }),
      );
      const request = redactChatRequest(parsed, pii);
      const inspection = inspected.get(req);
      if (inspection) inspection.messages = request.messages;
      if (deps.logPrompts) req.log.debug({ messages: request.messages }, 'chat request (PII-redacted)');

      // Capability and context checks happen before any provider is called.
      const needs = requestNeeds(request);
      let modelId: string;
      let candidates: { route: ModelRoute; position: number }[];
      /** Public model id of each candidate route (differs per route only for auto). */
      const routeModel = new Map<ModelRoute, string>();
      let plan: AutoPlan | null = null;

      if (request.model === AUTO_MODEL) {
        if (!isRoutingConfigured(deps.routing.tiers)) throw routingErrors.notConfigured();
        if (!isModelAllowed(auth.allowedModels, AUTO_MODEL)) throw modelErrors.notAllowed(AUTO_MODEL);
        const models = new Map((await deps.registry.listModels()).map((m) => [m.id, m]));
        plan = planAuto({ request, needs, classifier: deps.routing.classifier, tiers: deps.routing.tiers, models, allowed: (id) => isModelAllowed(auth.allowedModels, id) });
        modelId = AUTO_MODEL;
        candidates = plan.candidates;
        for (const c of plan.candidates) routeModel.set(c.route, c.modelId);
        const { features } = plan.decision;
        // Numbers and keyword names only: never prompt text.
        req.log.info(
          {
            tier: plan.decision.tier,
            plannedTier: plan.plannedTier,
            reason: plan.decision.reason,
            score: plan.decision.score,
            model: plan.candidates[0]?.modelId,
            skippedTiers: plan.skipped,
            features,
          },
          'routing decision',
        );
        res.set(routeHeaders(plan, plan.plannedTier));
      } else {
        const model = await deps.registry.getModel(request.model);
        if (!model) throw modelErrors.notFound(request.model);
        if (!isModelAllowed(auth.allowedModels, model.id)) throw modelErrors.notAllowed(model.id);
        modelId = model.id;
        const checked = model.routes.map((route, position) => ({ route, position, rejection: checkRoute(route, needs) }));
        candidates = checked.filter((c) => c.rejection === null);
        if (candidates.length === 0) {
          throw noRouteCanServe(model.id, checked.flatMap((c) => (c.rejection ? [{ route: c.route, rejection: c.rejection }] : [])));
        }
        for (const c of candidates) routeModel.set(c.route, model.id);
        const skipped = checked.filter((c) => c.rejection !== null);
        if (skipped.length > 0) {
          req.log.info(
            { skipped: skipped.map((c) => ({ provider: c.route.provider, upstreamModel: c.route.upstreamModel, reason: c.rejection?.reason })) },
            'routes skipped by capability checks',
          );
        }
      }

      const clientGone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) clientGone.abort();
      });
      const deadline = timeoutController(timeouts.requestMs, 'request');
      const shutdown = new AbortController();
      const signal = AbortSignal.any([clientGone.signal, deadline.controller.signal, shutdown.signal]);
      const outcome = new Outcome(req, auth, modelId, request.stream === true, needs.promptTokens, deps.accounting);
      outcome.pii = pii;
      outcome.plan = plan;
      const run = <T>(attempt: (target: ProviderTarget, signal: AbortSignal) => Promise<T>) =>
        runWithFallback({
          modelId,
          candidates,
          resolve: (route) => deps.registry.resolveTarget(routeModel.get(route) ?? modelId, route, auth.tenantId),
          attempt,
          signal,
          deadlineAt: Date.now() + timeouts.requestMs,
          breaker: deps.breaker,
          retry: deps.retry,
          logger: req.log,
          random: deps.random,
        });

      try {
        // Admission: once per request, never per retry or fallback.
        const output = requestedOutput(needs, request);
        try {
          outcome.ticket = await deps.accounting.admission.admit({
            auth,
            // Unique even if a client reuses an x-request-id, so it cannot shrink its own window.
            member: `${req.requestId}:${randomUUID().slice(0, 8)}`,
            tokens: needs.promptTokens + output,
            reserveMicros: await worstCaseCost(deps.accounting.prices, candidates, needs.promptTokens, output),
          });
        } catch (err) {
          if (err instanceof ApiError) await outcome.finish('rejected', err.code);
          throw err;
        }
        res.set(outcome.ticket.headers);

        // Cache: after admission (a hit still counts as a request, but costs 0 tokens and $0).
        const lookup = await deps.cache.lookup({
          tenantId: auth.tenantId,
          threshold: auth.tenantCacheThreshold,
          modelId,
          request,
          headers: req.headers,
          signal,
        });
        outcome.cache = lookup;
        res.setHeader('x-tokenguard-cache', lookup.status);
        if (lookup.similarity !== undefined) res.setHeader('x-tokenguard-cache-similarity', lookup.similarity.toFixed(4));
        if (lookup.entry) {
          // The cache holds redacted text: restore it with this request's values.
          await serveFromCache(res, request, { ...lookup.entry, content: pii.restore(lookup.entry.content) }, outcome);
          return;
        }
        try {
          if (request.stream === true) await streamCompletion(req, res, request, run, outcome, clientGone.signal, shutdown);
          else await completion(res, request, run, outcome, pii);
        } finally {
          // Store a cacheable answer and release the single-flight lock, after the response.
          void deps.cache.complete(lookup, outcome.finished ? outcome.cacheEntry() : null);
        }
      } finally {
        deadline.clear();
        // Unexpected errors still settle the reservation and record the request.
        if (!outcome.finished) await outcome.finish('error', 'internal_error');
      }
  });

  /** Answers from the cache: JSON, or the cached answer replayed as SSE chunks. */
  async function serveFromCache(res: Response, request: ChatRequest, entry: CacheEntry, outcome: Outcome): Promise<void> {
    const headers = {
      'x-tokenguard-provider': 'cache',
      'x-tokenguard-model': entry.upstreamModel,
      'x-tokenguard-retries': '0',
      'x-tokenguard-fallback': 'false',
    };
    if (request.stream !== true) {
      res.set(headers).json(completionFromCache(entry));
      await outcome.finish('ok');
      return;
    }
    const writer = new SseWriter(res, timeouts.heartbeatMs);
    writer.commit(headers);
    outcome.firstToken();
    for (const chunk of chunksFromCache(entry, request.stream_options?.include_usage === true)) {
      if (writer.closed) break;
      await outcome.external(writer.data(chunk));
    }
    if (writer.closed) {
      await outcome.finish('client_cancelled', 'client_cancelled');
      return;
    }
    await sendInspection(res.req, writer, outcome, 'ok');
    await outcome.external(writer.done());
    await outcome.finish('ok');
  }

  type Runner = <T>(attempt: (target: ProviderTarget, signal: AbortSignal) => Promise<T>) => Promise<FallbackSuccess<T>>;

  async function completion(res: Response, request: ChatRequest, run: Runner, outcome: Outcome, pii: PiiSession): Promise<void> {
    let result: FallbackSuccess<{ body: ChatCompletion; droppedParams: string[] }>;
    try {
      result = await outcome.external(run(async (target, signal) => {
        const attempt = timeoutController(timeouts.attemptMs, 'attempt');
        try {
          return await deps.adapters[target.provider].chat(request, target, AbortSignal.any([signal, attempt.controller.signal]));
        } finally {
          attempt.clear();
        }
      }));
    } catch (err) {
      if (!(err instanceof FallbackError)) throw err;
      outcome.fromRun(err);
      await outcome.finish(err.cancelled ? 'client_cancelled' : 'error', err.apiError.code);
      if (err.cancelled) return;
      throw err.apiError;
    }

    const { body, droppedParams } = result.value;
    outcome.fromRun(result, result.target, result.position);
    outcome.answer = {
      content: body.choices[0]?.message.content ?? '',
      finishReason: body.choices[0]?.finish_reason ?? null,
      model: body.model,
      choices: body.choices.length,
      toolCalls: body.choices.some((c) => (c.message.tool_calls?.length ?? 0) > 0),
    };
    if (body.usage) outcome.usage = body.usage;
    else outcome.completionText = body.choices.map((c) => c.message.content ?? '').join('');
    if (droppedParams.length > 0) res.req.log.info({ provider: result.target.provider, droppedParams }, 'params dropped for provider');
    res.set({ ...resultHeaders(result, droppedParams), ...outcome.routeHeaders() }).json(pii.active ? restoreCompletion(body, pii) : body);
    await outcome.finish('ok');
  }

  async function streamCompletion(
    req: Request,
    res: Response,
    request: ChatRequest,
    run: Runner,
    outcome: Outcome,
    clientGone: AbortSignal,
    shutdown: AbortController,
  ): Promise<void> {
    // On shutdown, aborting `shutdown` stops the upstream call; the code below then sends the
    // final error event. Shutdown waits for that through `finished`.
    let markFinished = () => {};
    const finished = new Promise<void>((resolve) => {
      markFinished = resolve;
    });
    const unregister = deps.streams?.registerStream(async () => {
      shutdown.abort();
      await finished;
    });
    try {
      await streamBody(req, res, request, run, outcome, clientGone, shutdown.signal);
    } finally {
      unregister?.();
      // Report "finished" only once the last bytes are flushed, so shutdown does not cut them off.
      if (res.writableEnded && !res.writableFinished && !res.destroyed) {
        await new Promise<void>((resolve) => {
          res.once('finish', resolve);
          res.once('close', resolve);
        });
      }
      markFinished();
    }
  }

  async function streamBody(
    req: Request,
    res: Response,
    request: ChatRequest,
    run: Runner,
    outcome: Outcome,
    clientGone: AbortSignal,
    shutdown: AbortSignal,
  ): Promise<void> {
    const wantsUsage = request.stream_options?.include_usage === true;
    const writer = new SseWriter(res, timeouts.heartbeatMs);
    writer.startHeartbeat();

    // Open a stream and wait for its first chunk (within the TTFT timeout). Until then the
    // client has received no data, so failures can be retried or fall back.
    let result: FallbackSuccess<{ stream: ChatStream; first: ChatChunk; controller: AbortController }>;
    try {
      result = await outcome.external(run(async (target, signal) => {
        const controller = new AbortController();
        const attemptSignal = AbortSignal.any([signal, controller.signal]);
        const ttft = setTimeout(() => controller.abort(new GatewayTimeout('ttft')), timeouts.ttftMs);
        try {
          const stream = await deps.adapters[target.provider].stream(request, target, attemptSignal);
          const first = await stream.chunks.next();
          if (first.done) throw new ProviderError(target.provider, 'malformed', 'stream ended before any data', 200);
          return { stream, first: first.value, controller };
        } finally {
          clearTimeout(ttft);
        }
      }));
    } catch (err) {
      writer.stopHeartbeat();
      if (!(err instanceof FallbackError)) {
        if (!writer.committed) throw err;
        req.log.error({ error: err instanceof Error ? err.message : String(err) }, 'stream setup failed');
        await writer.fail(new ApiError(500, 'Internal server error.', 'server_error', 'internal_error'));
        return;
      }
      outcome.fromRun(err);
      if (shutdown.aborted && !clientGone.aborted) {
        await outcome.finish('server_shutdown', 'server_shutting_down');
        if (writer.committed) return writer.fail(shuttingDown());
        // Answer here rather than via the error handler: shutdown closes sockets as soon as this
        // stream reports it is finished.
        const error = shuttingDown();
        res.status(error.status).set({ Connection: 'close', 'Retry-After': '1' }).json(error.toBody());
        return;
      }
      if (writer.committed && !err.cancelled) await sendInspection(req, writer, outcome, 'error', err.apiError.code);
      await outcome.finish(err.cancelled ? 'client_cancelled' : 'error', err.apiError.code);
      if (err.cancelled) return writer.end();
      if (!writer.committed) throw err.apiError; // nothing sent yet: a normal JSON error
      return writer.fail(err.apiError);
    }

    const { stream, controller } = result.value;
    outcome.fromRun(result, result.target, result.position);
    if (stream.droppedParams.length > 0) req.log.info({ provider: result.target.provider, droppedParams: stream.droppedParams }, 'params dropped for provider');
    // If heartbeats already committed the response, these headers can no longer be sent.
    writer.commit({ ...resultHeaders(result, stream.droppedParams), ...outcome.routeHeaders() });

    let chunk: ChatChunk = result.value.first;
    // Placeholders can be split across chunks: the restorer holds back possible prefixes.
    const restorer = outcome.pii?.active ? new ChunkRestorer(outcome.pii) : null;
    const releaseHeld = async () => {
      const held = restorer?.flush({ id: chunk.id, object: chunk.object, created: chunk.created, model: chunk.model });
      if (held) await outcome.external(writer.data(held));
    };
    try {
      for (;;) {
        if (chunk.usage) outcome.usage = chunk.usage;
        outcome.completionText += chunkText(chunk);
        noteAnswer(outcome, chunk);
        let out: ChatChunk | null = chunk;
        if (!wantsUsage && chunk.usage !== undefined) {
          // We asked the provider for usage; the client did not.
          const { usage: _usage, ...rest } = chunk;
          out = rest.choices.length > 0 ? rest : null;
        }
        if (out) {
          outcome.firstToken();
          await outcome.external(writer.data(restorer ? restorer.transform(out) : out));
        }
        const next = await outcome.external(nextChunk(stream, timeouts.idleMs, controller));
        if (next.done) break;
        chunk = next.value;
      }
      await releaseHeld();
      await sendInspection(req, writer, outcome, 'ok');
      await outcome.external(writer.done());
      await outcome.finish('ok');
    } catch (raw) {
      if (clientGone.aborted) {
        req.log.info({ provider: result.target.provider }, 'client disconnected; upstream request aborted');
        await outcome.finish('client_cancelled', 'client_cancelled');
        writer.end();
        return;
      }
      if (shutdown.aborted) {
        req.log.info({ provider: result.target.provider }, 'server shutting down; stream ended with an error event');
        await outcome.finish('server_shutdown', 'server_shutting_down');
        await releaseHeld().catch(() => undefined);
        await writer.fail(shuttingDown());
        return;
      }
      if (!(raw instanceof ProviderError)) throw raw;
      if (raw.kind !== 'aborted' && raw.timeoutPhase !== 'request') deps.breaker.failure({ key: result.target.circuitKey, probe: false });
      req.log.warn({ provider: raw.provider, kind: raw.kind, status: raw.status, timeoutPhase: raw.timeoutPhase }, 'provider failed mid-stream');
      const apiError = midStreamError(raw);
      await releaseHeld().catch(() => undefined);
      await sendInspection(req, writer, outcome, 'upstream_failed_midstream', apiError.code);
      await outcome.finish('upstream_failed_midstream', apiError.code);
      await writer.fail(apiError);
    } finally {
      writer.stopHeartbeat();
      await stream.chunks.return(undefined).catch(() => undefined);
    }
  }

  return handle;
}
