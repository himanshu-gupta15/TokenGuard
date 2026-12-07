/**
 * Public demo (DEMO_MODE=true): a playground anyone can try without signing in, on one demo
 * organization with strict limits. It runs the real chat handler, so visitors see real caching,
 * routing and PII redaction, but:
 * - requests must come from the web app's origin;
 * - limits are per client IP, per minute and per day, and fail closed (a Redis outage stops the
 *   demo rather than opening a free proxy);
 * - only allowlisted models, user/assistant text messages, capped prompt length and max_tokens,
 *   always streamed, PII redaction always on;
 * - the demo org's monthly budget caps total spend, and disabling that org (super admin) turns
 *   the demo off at once.
 * The client IP is never stored: usage events carry `demo:<hash of the IP>`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import type { RateLimiter } from '../accounting/rateLimiter.js';
import type { Store, Tenant } from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import type { Logger } from '../logger.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { inspectChat } from './chat.js';

export interface DemoLimits {
  orgName: string;
  models: string[];
  rpmPerIp: number;
  dailyPerIp: number;
  maxTokens: number;
  maxPromptChars: number;
  monthlyBudgetUsd: number;
}

export interface DemoDeps {
  store: Store;
  rateLimiter: RateLimiter;
  chat: RequestHandler;
  logger: Logger;
  webOrigins: string[];
  limits: DemoLimits;
}

const demoBody = z.object({
  model: z.string().min(1).max(128),
  messages: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().min(1) }))
    .min(1)
    .max(20),
  temperature: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().optional(),
});

/** The request the chat handler gets: rebuilt from checked fields only (no tools, system prompts, n, seeds…). */
export function demoRequest(raw: unknown, limits: DemoLimits): Record<string, unknown> {
  const parsed = demoBody.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const param = issue?.path.join('.') ?? '';
    throw errors.badRequest(`Invalid value for '${param}': ${issue?.message ?? 'invalid'}. The demo takes user and assistant text messages only.`, 'invalid_request', param);
  }
  const body = parsed.data;
  if (!limits.models.includes(body.model)) {
    throw errors.badRequest(`The demo can use ${limits.models.join(', ')}. Sign up to use every model.`, 'model_not_allowed', 'model');
  }
  if (body.messages.at(-1)?.role !== 'user') throw errors.badRequest('The last message must be from the user.', 'invalid_request', 'messages');
  const chars = body.messages.reduce((n, m) => n + m.content.length, 0);
  if (chars > limits.maxPromptChars) {
    throw errors.badRequest(`The demo takes up to ${limits.maxPromptChars} characters per conversation. Start a new one, or sign up for full limits.`, 'prompt_too_long', 'messages');
  }
  return {
    model: body.model,
    messages: body.messages,
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    max_tokens: Math.min(body.max_tokens ?? limits.maxTokens, limits.maxTokens),
    stream: true,
    stream_options: { include_usage: true },
  };
}

/** A stable, non-reversible id for a client IP (no raw IPs in usage events or limiter keys). */
export const ipKey = (ip: string): string => createHash('sha256').update(`tokenguard-demo:${ip}`).digest('hex').slice(0, 24);

export function demoRouter(deps: DemoDeps): Router {
  const router = Router();
  const { limits } = deps;
  const origins = new Set(deps.webOrigins);

  // Find or create the demo org once per process, and keep its budget and PII settings enforced.
  let ensured: Promise<string> | null = null;
  const demoTenantId = (): Promise<string> => {
    ensured ??= (async () => {
      const tenant = (await deps.store.findTenantByName(limits.orgName)) ?? (await deps.store.createTenant(limits.orgName));
      await deps.store.updateTenantSettings(tenant.id, { monthlyBudgetUsd: limits.monthlyBudgetUsd, piiEnabled: true });
      return tenant.id;
    })().catch((err: unknown) => {
      ensured = null;
      throw err;
    });
    return ensured;
  };
  const unavailable = () => new ApiError(503, 'The demo is not available right now. Please try again later.', 'service_unavailable_error', 'demo_unavailable');

  // Per-IP limits that fail closed.
  const allow = async (bucket: string, perWindow: number, windowMs: number) => {
    let decision;
    try {
      decision = await deps.rateLimiter.acquire(bucket, randomUUID(), 0, { rpm: perWindow, tpm: 1_000_000_000, windowMs });
    } catch (err) {
      deps.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'demo rate limiter unavailable; refusing demo requests');
      throw unavailable();
    }
    if (!decision.allowed) {
      const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
      throw new ApiError(429, 'You have reached the demo limit. Sign up for free to keep going.', 'rate_limit_error', 'demo_rate_limited', null, { 'retry-after': String(seconds) });
    }
  };

  router.get('/api/demo', (_req, res) => {
    res.set('cache-control', 'no-store').json({
      enabled: true,
      models: limits.models,
      max_tokens: limits.maxTokens,
      max_prompt_chars: limits.maxPromptChars,
      requests_per_minute: limits.rpmPerIp,
      requests_per_day: limits.dailyPerIp,
    });
  });

  router.post(
    '/api/demo/chat',
    asyncHandler(async (req: Request, _res, next) => {
      const origin = req.headers.origin;
      if (typeof origin !== 'string' || !origins.has(origin)) throw new ApiError(403, 'The demo can only be used from the TokenGuard website.', 'permission_error', 'origin_not_allowed');
      const body = demoRequest(req.body, limits);
      const who = ipKey(req.ip ?? 'unknown');
      await allow(`demo:min:${who}`, limits.rpmPerIp, 60_000);
      await allow(`demo:day:${who}`, limits.dailyPerIp, 86_400_000);
      let tenant: Tenant | null;
      try {
        tenant = await deps.store.getTenant(await demoTenantId());
      } catch {
        throw unavailable();
      }
      if (!tenant || tenant.status !== 'active' || tenant.deletedAt) throw unavailable();
      req.body = body;
      req.auth = {
        keyId: `demo:${who}`,
        tenantId: tenant.id,
        keyPrefix: 'demo',
        allowedModels: limits.models,
        rpmLimit: limits.rpmPerIp,
        tpmLimit: 20_000,
        keyBudgetUsd: null,
        tenantBudgetUsd: tenant.monthlyBudgetUsd,
        tenantCacheThreshold: tenant.cacheSimilarityThreshold,
        tenantPiiEnabled: true,
        tenantPlan: 'free',
        tenantPiiDetectors: [],
      };
      inspectChat(req);
      next();
    }),
    deps.chat,
  );
  return router;
}
