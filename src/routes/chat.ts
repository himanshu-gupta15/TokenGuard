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
import type { Request, Response } from 'express';
import { Router } from 'express';
import type { Admission, Ticket } from '../accounting/admission.js';
import { costMicros, microsToUsd, type PriceBook } from '../accounting/pricing.js';
import { countTextTokens } from '../accounting/tokens.js';
import type { UsageBuffer } from '../accounting/usageBuffer.js';
import type { UsageStatus } from '../accounting/usageEvent.js';
import type { AuthContext, Authenticator } from '../auth/authenticator.js';
import type { ModelRoute } from '../db/store.js';
import { ApiError } from '../errors.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { getAuth, requireApiKey } from '../middleware/auth.js';
import { toClientError } from '../providers/errors.js';
import type { StreamRegistry } from '../lifecycle.js';
import type { Adapters, ProviderRegistry } from '../providers/registry.js';
import { ProviderError, type ChatChunk, type ChatCompletion, type ChatStream, type ProviderTarget } from '../providers/types.js';
import type { CircuitBreaker } from '../reliability/circuitBreaker.js';
import { FallbackError, runWithFallback, type FallbackSuccess, type RouteLog } from '../reliability/fallback.js';
import type { RetryPolicy } from '../reliability/retry.js';
import { GatewayTimeout, timeoutController } from '../reliability/timeouts.js';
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
  /** Time spent waiting on providers and on the client; the rest is gateway overhead. */
  private externalMs = 0;
  private done = false;
  private readonly started = Date.now();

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
    // Provider-reported usage when we have it; otherwise a tokenizer estimate of only the tokens
    // actually generated (a cancelled stream bills only what was produced; a request that
    // produced nothing bills nothing).
    const generated = status === 'ok' || this.completionText.length > 0;
    const promptTokens = this.usage?.prompt_tokens ?? (generated ? this.promptEstimate : 0);
    const completionTokens = this.usage?.completion_tokens ?? countTextTokens(this.completionText);
    const tokens = promptTokens + completionTokens;
    const estimated = this.usage === null && tokens > 0;

    let cost = 0;
    let priceMissing = false;
    if (this.provider && this.upstreamModel && tokens > 0) {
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
        priceMissing,
        ttftMs: this.ttftMs,
        latencyMs,
      },
      'chat completion finished',
    );

    if (this.ticket) await (tokens === 0 ? this.ticket.release() : this.ticket.settle(tokens, cost));

    this.accounting.usage.add({
      timestamp: new Date(this.started).toISOString(),
      request_id: this.req.requestId,
      tenant_id: this.auth.tenantId,
      key_id: this.auth.keyId,
      key_prefix: this.auth.keyPrefix,
      requested_model: this.modelId,
      final_model: this.upstreamModel ?? '',
      provider: this.provider ?? '',
      route_tier: '',
      cache_status: 'none',
      similarity: null,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      usage_estimated: estimated,
      cost_usd: microsToUsd(cost),
      cost_saved_usd: 0,
      price_missing: priceMissing,
      latency_ms: latencyMs,
      ttft_ms: this.ttftMs,
      gateway_overhead_ms: Math.max(0, Math.round(latencyMs - this.externalMs)),
      status,
      error_code: errorCode,
      retries: this.retries,
      fallback: this.fallback,
      stream: this.stream,
      pii_counts: {},
    });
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

function resultHeaders(run: FallbackSuccess<unknown>, droppedParams: string[]): Record<string, string> {
  const headers: Record<string, string> = {
    'x-tokenguard-provider': run.target.provider,
    'x-tokenguard-model': run.target.upstreamModel,
    'x-tokenguard-retries': String(run.retries),
    'x-tokenguard-fallback': String(run.position > 0),
  };
  if (droppedParams.length > 0) headers['x-tokenguard-dropped-params'] = droppedParams.join(',');
  return headers;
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

export function chatRouter(deps: ChatDeps): Router {
  const router = Router();
  const { timeouts } = deps;

  router.post(
    '/v1/chat/completions',
    requireApiKey(deps.authenticator),
    asyncHandler(async (req, res) => {
      const auth = getAuth(req);
      const request = parseChatRequest(req.body);

      if (request.model === 'auto') {
        throw new ApiError(400, "Cost routing (model: 'auto') is not available yet.", 'invalid_request_error', 'auto_routing_not_available', 'model');
      }
      const model = await deps.registry.getModel(request.model);
      if (!model) throw modelErrors.notFound(request.model);
      if (!isModelAllowed(auth.allowedModels, model.id)) throw modelErrors.notAllowed(model.id);

      // Capability and context checks happen before any provider is called.
      const needs = requestNeeds(request);
      const checked = model.routes.map((route, position) => ({ route, position, rejection: checkRoute(route, needs) }));
      const candidates = checked.filter((c) => c.rejection === null);
      if (candidates.length === 0) {
        throw noRouteCanServe(model.id, checked.flatMap((c) => (c.rejection ? [{ route: c.route, rejection: c.rejection }] : [])));
      }
      const skipped = checked.filter((c) => c.rejection !== null);
      if (skipped.length > 0) {
        req.log.info(
          { skipped: skipped.map((c) => ({ provider: c.route.provider, upstreamModel: c.route.upstreamModel, reason: c.rejection?.reason })) },
          'routes skipped by capability checks',
        );
      }

      const clientGone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) clientGone.abort();
      });
      const deadline = timeoutController(timeouts.requestMs, 'request');
      const shutdown = new AbortController();
      const signal = AbortSignal.any([clientGone.signal, deadline.controller.signal, shutdown.signal]);
      const outcome = new Outcome(req, auth, model.id, request.stream === true, needs.promptTokens, deps.accounting);
      const run = <T>(attempt: (target: ProviderTarget, signal: AbortSignal) => Promise<T>) =>
        runWithFallback({
          modelId: model.id,
          candidates,
          resolve: (route) => deps.registry.resolveTarget(model.id, route, auth.tenantId),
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

        if (request.stream === true) await streamCompletion(req, res, request, run, outcome, clientGone.signal, shutdown);
        else await completion(res, request, run, outcome);
      } finally {
        deadline.clear();
        // Unexpected errors still settle the reservation and record the request.
        if (!outcome.finished) await outcome.finish('error', 'internal_error');
      }
    }),
  );

  type Runner = <T>(attempt: (target: ProviderTarget, signal: AbortSignal) => Promise<T>) => Promise<FallbackSuccess<T>>;

  async function completion(res: Response, request: ChatRequest, run: Runner, outcome: Outcome): Promise<void> {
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
    if (body.usage) outcome.usage = body.usage;
    else outcome.completionText = body.choices.map((c) => c.message.content ?? '').join('');
    if (droppedParams.length > 0) res.req.log.info({ provider: result.target.provider, droppedParams }, 'params dropped for provider');
    res.set(resultHeaders(result, droppedParams)).json(body);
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
      await outcome.finish(err.cancelled ? 'client_cancelled' : 'error', err.apiError.code);
      if (err.cancelled) return writer.end();
      if (!writer.committed) throw err.apiError; // nothing sent yet: a normal JSON error
      return writer.fail(err.apiError);
    }

    const { stream, controller } = result.value;
    outcome.fromRun(result, result.target, result.position);
    if (stream.droppedParams.length > 0) req.log.info({ provider: result.target.provider, droppedParams: stream.droppedParams }, 'params dropped for provider');
    // If heartbeats already committed the response, these headers can no longer be sent.
    writer.commit(resultHeaders(result, stream.droppedParams));

    let chunk: ChatChunk = result.value.first;
    try {
      for (;;) {
        if (chunk.usage) outcome.usage = chunk.usage;
        outcome.completionText += chunkText(chunk);
        let out: ChatChunk | null = chunk;
        if (!wantsUsage && chunk.usage !== undefined) {
          // We asked the provider for usage; the client did not.
          const { usage: _usage, ...rest } = chunk;
          out = rest.choices.length > 0 ? rest : null;
        }
        if (out) {
          outcome.firstToken();
          await outcome.external(writer.data(out));
        }
        const next = await outcome.external(nextChunk(stream, timeouts.idleMs, controller));
        if (next.done) break;
        chunk = next.value;
      }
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
        await writer.fail(shuttingDown());
        return;
      }
      if (!(raw instanceof ProviderError)) throw raw;
      if (raw.kind !== 'aborted' && raw.timeoutPhase !== 'request') deps.breaker.failure({ key: result.target.circuitKey, probe: false });
      req.log.warn({ provider: raw.provider, kind: raw.kind, status: raw.status, timeoutPhase: raw.timeoutPhase }, 'provider failed mid-stream');
      const apiError = midStreamError(raw);
      await outcome.finish('upstream_failed_midstream', apiError.code);
      await writer.fail(apiError);
    } finally {
      writer.stopHeartbeat();
      await stream.chunks.return(undefined).catch(() => undefined);
    }
  }

  return router;
}
