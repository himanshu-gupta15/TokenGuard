/**
 * POST /v1/embeddings: OpenAI-compatible embeddings through the model's routes, with the same
 * auth, model allow-list, retries, fallbacks, circuit breaker, rate limits, budgets and usage
 * events as chat. Not cached (an embedding is cheap and the response is large).
 *
 * OpenAI-compatible providers get the request as sent (model replaced by the upstream model),
 * so encoding_format: base64 (the OpenAI SDK default) and dimensions just work. Gemini is
 * translated to batchEmbedContents; base64 is produced here (little-endian float32, like OpenAI).
 */
import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import type { Ticket } from '../accounting/admission.js';
import { costMicros, microsToUsd } from '../accounting/pricing.js';
import { countTextTokens } from '../accounting/tokens.js';
import type { UsageStatus } from '../accounting/usageEvent.js';
import type { AuthContext, Authenticator } from '../auth/authenticator.js';
import { ApiError } from '../errors.js';
import type { CircuitBreaker } from '../reliability/circuitBreaker.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { getAuth, requireApiKey } from '../middleware/auth.js';
import { piiTypesFor } from '../pii/chat.js';
import type { PiiType } from '../pii/detectors.js';
import { PiiSession } from '../pii/session.js';
import { postJson } from '../providers/http.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { ProviderError, type ProviderTarget } from '../providers/types.js';
import { FallbackError, lastCalledProvider, runWithFallback, type FallbackSuccess } from '../reliability/fallback.js';
import type { RetryPolicy } from '../reliability/retry.js';
import { timeoutController } from '../reliability/timeouts.js';
import { parseEmbeddingsRequest, textInputs, type EmbeddingsRequest } from '../validation/embeddingsRequest.js';
import { isModelAllowed, modelErrors, resultHeaders, type ChatAccounting } from './chat.js';

export interface EmbeddingsDeps {
  authenticator: Authenticator;
  registry: ProviderRegistry;
  dispatcher: Dispatcher;
  breaker: CircuitBreaker;
  retry: RetryPolicy;
  timeouts: { attemptMs: number; requestMs: number };
  random?: () => number;
  accounting: ChatAccounting;
  pii: { enabled: boolean; detectors: readonly PiiType[] };
}

interface EmbeddingsResult {
  body: Record<string, unknown>;
  promptTokens: number | null;
}

const openAiBody = z.looseObject({
  data: z.array(z.looseObject({ embedding: z.union([z.array(z.number()), z.string()]) })),
  usage: z.looseObject({ prompt_tokens: z.number().int().nonnegative() }).optional(),
});
const geminiBody = z.object({ embeddings: z.array(z.object({ values: z.array(z.number()) })) });

/** OpenAI's base64 format: the float32 values, little-endian, base64-encoded. */
export function floatsToBase64(values: number[]): string {
  const buf = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => buf.writeFloatLE(v, i * 4));
  return buf.toString('base64');
}

/** Redacts text inputs (token arrays cannot be inspected and pass as they are). */
function redactEmbeddingsRequest(request: EmbeddingsRequest, pii: PiiSession): EmbeddingsRequest {
  const texts = textInputs(request);
  if (!pii.active || !texts) return request;
  pii.reserve(texts);
  const redacted = texts.map((t) => pii.redact(t));
  return { ...request, input: typeof request.input === 'string' ? (redacted[0] ?? '') : redacted };
}

function estimateTokens(request: EmbeddingsRequest): number {
  const texts = textInputs(request);
  if (texts) return texts.reduce((n, t) => n + countTextTokens(t), 0);
  const input = request.input as number[] | number[][];
  return input.reduce<number>((n, item) => n + (Array.isArray(item) ? item.length : 1), 0);
}

async function callOpenAiCompatible(request: EmbeddingsRequest, target: ProviderTarget, signal: AbortSignal, dispatcher: Dispatcher): Promise<EmbeddingsResult> {
  const raw = await postJson({
    provider: target.provider,
    url: `${target.baseUrl.replace(/\/+$/, '')}/embeddings`,
    headers: { authorization: `Bearer ${target.apiKey}` },
    body: { ...request, model: target.upstreamModel },
    signal,
    dispatcher,
  });
  const parsed = openAiBody.safeParse(raw);
  if (!parsed.success) throw new ProviderError(target.provider, 'malformed', 'embeddings response has no data', 200);
  return { body: parsed.data, promptTokens: parsed.data.usage?.prompt_tokens ?? null };
}

async function callGemini(request: EmbeddingsRequest, target: ProviderTarget, signal: AbortSignal, dispatcher: Dispatcher): Promise<EmbeddingsResult> {
  const texts = textInputs(request);
  if (!texts) throw new ProviderError('gemini', 'http', 'token-array input is not supported', 400, undefined, 'Gemini embeddings accept text input only, not token arrays.');
  const model = `models/${target.upstreamModel}`;
  const raw = await postJson({
    provider: 'gemini',
    url: `${target.baseUrl.replace(/\/+$/, '')}/v1beta/${model.split('/').map(encodeURIComponent).join('/')}:batchEmbedContents`,
    headers: { 'x-goog-api-key': target.apiKey },
    body: { requests: texts.map((text) => ({ model, content: { parts: [{ text }] }, ...(request.dimensions ? { outputDimensionality: request.dimensions } : {}) })) },
    signal,
    dispatcher,
  });
  const parsed = geminiBody.safeParse(raw);
  if (!parsed.success || parsed.data.embeddings.length !== texts.length) {
    throw new ProviderError('gemini', 'malformed', 'embeddings response does not match the inputs', 200);
  }
  const base64 = request.encoding_format === 'base64';
  return {
    body: {
      object: 'list',
      model: target.upstreamModel,
      data: parsed.data.embeddings.map((e, index) => ({ object: 'embedding', index, embedding: base64 ? floatsToBase64(e.values) : e.values })),
      // Gemini reports no usage: our tokenizer estimate (marked usage_estimated in the event).
      usage: { prompt_tokens: estimateTokens(request), total_tokens: estimateTokens(request) },
    },
    promptTokens: null,
  };
}

export function embeddingsRouter(deps: EmbeddingsDeps): Router {
  const router = Router();

  router.post(
    '/v1/embeddings',
    requireApiKey(deps.authenticator),
    asyncHandler(async (req, res) => {
      const auth = getAuth(req);
      // PII is redacted here too: no raw value goes to the embedding provider. The vectors are
      // of the redacted text, and nothing needs restoring in the response.
      const pii = new PiiSession(
        piiTypesFor({ tenantEnabled: auth.tenantPiiEnabled, tenantDetectors: auth.tenantPiiDetectors, defaultEnabled: deps.pii.enabled, defaultDetectors: deps.pii.detectors }),
      );
      const request = redactEmbeddingsRequest(parseEmbeddingsRequest(req.body), pii);
      const model = await deps.registry.getModel(request.model);
      if (!model) throw modelErrors.notFound(request.model);
      if (!isModelAllowed(auth.allowedModels, model.id)) throw modelErrors.notAllowed(model.id);

      const started = Date.now();
      const estimate = estimateTokens(request);
      const candidates = model.routes.map((route, position) => ({ route, position }));
      let reserve = 0;
      for (const { route } of candidates) {
        reserve = Math.max(reserve, costMicros(await deps.accounting.prices.quote(route.provider, route.upstreamModel, new Date(started)), estimate, 0));
      }

      let ticket: Ticket | null = null;
      let externalMs = 0;
      const record = async (status: UsageStatus, errorCode: string | null, run?: FallbackSuccess<EmbeddingsResult>, failedOn = '') => {
        try {
          await recordUsage(req, auth, model.id, started, externalMs, status, errorCode, ticket, run, estimate, deps, pii, failedOn);
        } catch (err) {
          req.log.error({ error: err instanceof Error ? err.message : String(err) }, 'usage accounting failed');
        }
      };

      try {
        ticket = await deps.accounting.admission.admit({ auth, member: `${req.requestId}:${randomUUID().slice(0, 8)}`, tokens: estimate, reserveMicros: reserve });
      } catch (err) {
        if (err instanceof ApiError) await record('rejected', err.code);
        throw err;
      }
      res.set(ticket.headers);

      const clientGone = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) clientGone.abort();
      });
      const deadline = timeoutController(deps.timeouts.requestMs, 'request');
      const signal = AbortSignal.any([clientGone.signal, deadline.controller.signal]);
      const externalStarted = performance.now();
      let run: FallbackSuccess<EmbeddingsResult>;
      try {
        run = await runWithFallback({
          modelId: model.id,
          candidates,
          resolve: (route) => deps.registry.resolveTarget(model.id, route, auth.tenantId),
          attempt: async (target, routeSignal) => {
            const attempt = timeoutController(deps.timeouts.attemptMs, 'attempt');
            const attemptSignal = AbortSignal.any([routeSignal, attempt.controller.signal]);
            try {
              return target.provider === 'gemini'
                ? await callGemini(request, target, attemptSignal, deps.dispatcher)
                : await callOpenAiCompatible(request, target, attemptSignal, deps.dispatcher);
            } finally {
              attempt.clear();
            }
          },
          signal,
          deadlineAt: Date.now() + deps.timeouts.requestMs,
          breaker: deps.breaker,
          retry: deps.retry,
          logger: req.log,
          random: deps.random,
        });
      } catch (err) {
        externalMs = performance.now() - externalStarted;
        if (!(err instanceof FallbackError)) {
          await record('error', 'internal_error');
          throw err;
        }
        await record(err.cancelled ? 'client_cancelled' : 'error', err.apiError.code, undefined, lastCalledProvider(err.routes));
        if (err.cancelled) return;
        throw err.apiError;
      } finally {
        deadline.clear();
      }
      externalMs = performance.now() - externalStarted;
      sendResult(res, run);
      await record('ok', null, run);
    }),
  );

  return router;
}

function sendResult(res: Response, run: FallbackSuccess<EmbeddingsResult>): void {
  res.set(resultHeaders(run, [])).json(run.value.body);
}

async function recordUsage(
  req: Request,
  auth: AuthContext,
  modelId: string,
  started: number,
  externalMs: number,
  status: UsageStatus,
  errorCode: string | null,
  ticket: Ticket | null,
  run: FallbackSuccess<EmbeddingsResult> | undefined,
  estimate: number,
  deps: EmbeddingsDeps,
  pii: PiiSession,
  failedOn: string,
): Promise<void> {
  const latencyMs = Date.now() - started;
  const target = run?.target;
  const promptTokens = run ? (run.value.promptTokens ?? estimate) : 0;
  const estimated = run !== undefined && run.value.promptTokens === null;
  let cost = 0;
  let priceMissing = false;
  if (target && promptTokens > 0) {
    const quote = await deps.accounting.prices.quote(target.provider, target.upstreamModel, new Date(started));
    cost = costMicros(quote, promptTokens, 0);
    priceMissing = quote.missing;
  }
  req.log.info(
    { status, errorCode, model: modelId, provider: target?.provider ?? null, upstreamModel: target?.upstreamModel ?? null, retries: run?.retries ?? 0, promptTokens, costUsd: microsToUsd(cost), latencyMs },
    'embeddings finished',
  );
  if (ticket) await (promptTokens === 0 ? ticket.release() : ticket.settle(promptTokens, cost));
  deps.accounting.usage.add({
    timestamp: new Date(started).toISOString(),
    request_id: req.requestId,
    tenant_id: auth.tenantId,
    key_id: auth.keyId,
    key_prefix: auth.keyPrefix,
    requested_model: modelId,
    final_model: target?.upstreamModel ?? '',
    provider: target?.provider ?? failedOn,
    route_tier: '',
    cache_status: 'none',
    similarity: null,
    prompt_tokens: promptTokens,
    completion_tokens: 0,
    usage_estimated: estimated,
    cost_usd: microsToUsd(cost),
    cost_saved_usd: 0,
    price_missing: priceMissing,
    latency_ms: latencyMs,
    ttft_ms: null,
    gateway_overhead_ms: Math.max(0, Math.round(latencyMs - externalMs)),
    status,
    error_code: errorCode,
    retries: run?.retries ?? 0,
    fallback: (run?.position ?? 0) > 0,
    stream: false,
    pii_counts: pii.countsForUsage(),
  });
}
