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
 * Every request ends with one "chat completion finished" log line (no prompt, no keys) that
 * Phase 3 turns into a usage event.
 */
import type { Request, Response } from 'express';
import { Router } from 'express';
import { countTextTokens } from '../accounting/tokens.js';
import type { Authenticator } from '../auth/authenticator.js';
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
import { checkRoute, noRouteCanServe, requestNeeds } from '../routing/capabilities.js';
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

type Status = 'ok' | 'client_cancelled' | 'error' | 'upstream_failed_midstream' | 'server_shutdown';

const shuttingDown = () =>
  new ApiError(503, 'The server is shutting down; the response is incomplete. Please retry.', 'service_unavailable_error', 'server_shutting_down');

/** Facts about one request, logged once at the end. Never holds prompts or keys. */
class Outcome {
  provider: string | null = null;
  upstreamModel: string | null = null;
  retries = 0;
  fallback = false;
  routes: RouteLog[] = [];
  usage: { prompt_tokens: number; completion_tokens: number } | null = null;
  completionText = '';
  ttftMs: number | null = null;
  private readonly started = Date.now();

  constructor(
    private readonly req: Request,
    private readonly modelId: string,
    private readonly stream: boolean,
    private readonly promptEstimate: number,
  ) {}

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

  finish(status: Status, errorCode: string | null = null): void {
    // Provider-reported usage when we have it; otherwise a tokenizer estimate (only the tokens
    // actually generated, so a cancelled stream bills only what was produced).
    const estimated = this.usage === null;
    const promptTokens = this.usage?.prompt_tokens ?? (status === 'ok' || this.completionText ? this.promptEstimate : 0);
    const completionTokens = this.usage?.completion_tokens ?? countTextTokens(this.completionText);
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
        ttftMs: this.ttftMs,
        latencyMs: Date.now() - this.started,
      },
      'chat completion finished',
    );
  }
}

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
      const outcome = new Outcome(req, model.id, request.stream === true, needs.promptTokens);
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
        if (request.stream === true) await streamCompletion(req, res, request, run, outcome, clientGone.signal, shutdown);
        else await completion(res, request, run, outcome);
      } finally {
        deadline.clear();
      }
    }),
  );

  type Runner = <T>(attempt: (target: ProviderTarget, signal: AbortSignal) => Promise<T>) => Promise<FallbackSuccess<T>>;

  async function completion(res: Response, request: ChatRequest, run: Runner, outcome: Outcome): Promise<void> {
    let result: FallbackSuccess<{ body: ChatCompletion; droppedParams: string[] }>;
    try {
      result = await run(async (target, signal) => {
        const attempt = timeoutController(timeouts.attemptMs, 'attempt');
        try {
          return await deps.adapters[target.provider].chat(request, target, AbortSignal.any([signal, attempt.controller.signal]));
        } finally {
          attempt.clear();
        }
      });
    } catch (err) {
      if (!(err instanceof FallbackError)) throw err;
      outcome.fromRun(err);
      outcome.finish(err.cancelled ? 'client_cancelled' : 'error', err.apiError.code);
      if (err.cancelled) return;
      throw err.apiError;
    }

    const { body, droppedParams } = result.value;
    outcome.fromRun(result, result.target, result.position);
    if (body.usage) outcome.usage = body.usage;
    else outcome.completionText = body.choices.map((c) => c.message.content ?? '').join('');
    if (droppedParams.length > 0) res.req.log.info({ provider: result.target.provider, droppedParams }, 'params dropped for provider');
    res.set(resultHeaders(result, droppedParams)).json(body);
    outcome.finish('ok');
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
      result = await run(async (target, signal) => {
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
      });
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
        outcome.finish('server_shutdown', 'server_shutting_down');
        if (writer.committed) return writer.fail(shuttingDown());
        // Answer here rather than via the error handler: shutdown closes sockets as soon as this
        // stream reports it is finished.
        const error = shuttingDown();
        res.status(error.status).set({ Connection: 'close', 'Retry-After': '1' }).json(error.toBody());
        return;
      }
      outcome.finish(err.cancelled ? 'client_cancelled' : 'error', err.apiError.code);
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
          await writer.data(out);
        }
        const next = await nextChunk(stream, timeouts.idleMs, controller);
        if (next.done) break;
        chunk = next.value;
      }
      await writer.done();
      outcome.finish('ok');
    } catch (raw) {
      if (clientGone.aborted) {
        req.log.info({ provider: result.target.provider }, 'client disconnected; upstream request aborted');
        outcome.finish('client_cancelled', 'client_cancelled');
        writer.end();
        return;
      }
      if (shutdown.aborted) {
        req.log.info({ provider: result.target.provider }, 'server shutting down; stream ended with an error event');
        outcome.finish('server_shutdown', 'server_shutting_down');
        await writer.fail(shuttingDown());
        return;
      }
      if (!(raw instanceof ProviderError)) throw raw;
      if (raw.kind !== 'aborted' && raw.timeoutPhase !== 'request') deps.breaker.failure({ key: result.target.circuitKey, probe: false });
      req.log.warn({ provider: raw.provider, kind: raw.kind, status: raw.status, timeoutPhase: raw.timeoutPhase }, 'provider failed mid-stream');
      const apiError = midStreamError(raw);
      outcome.finish('upstream_failed_midstream', apiError.code);
      await writer.fail(apiError);
    } finally {
      writer.stopHeartbeat();
      await stream.chunks.return(undefined).catch(() => undefined);
    }
  }

  return router;
}
