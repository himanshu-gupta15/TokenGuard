/**
 * Admin API (ADMIN_TOKEN only). Every response uses snake_case like the rest of the API.
 * Key hashes and provider keys are never returned; a new API key's plaintext is returned once.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { budgetMonth, monthRange, type BudgetStore } from '../accounting/budget.js';
import type { AuditSink } from '../accounts/audit.js';
import type { AuditEntry } from '../accounts/store.js';
import { microsToUsd, type PriceBook } from '../accounting/pricing.js';
import { MAX_RANGE_MS, pickBucketSeconds, type StatsSource } from '../accounting/stats.js';
import type { KeyCache } from '../auth/keyCache.js';
import type { CacheService } from '../cache/cacheService.js';
import { generateApiKey } from '../crypto/apiKeys.js';
import { credentialContext, type SecretBox } from '../crypto/secretBox.js';
import type { SpendSource } from '../db/clickhouse.js';
import {
  ConflictError,
  MAX_ROUTES,
  NotFoundError,
  PROVIDERS,
  type ApiKeyRecord,
  type KeyLimits,
  type ModelPrice,
  type ModelRecord,
  type ModelRoute,
  type Store,
  type Tenant,
  type TenantSettings,
} from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { requireAdmin } from '../middleware/auth.js';
import { PII_TYPES } from '../pii/detectors.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { formatParam } from '../validation/chatRequest.js';

export interface AdminDeps {
  adminToken: string;
  store: Store;
  keyCache: KeyCache;
  secretBox: SecretBox;
  registry: ProviderRegistry;
  keyCacheTtlSeconds: number;
  prices: PriceBook;
  budgets: BudgetStore;
  spend: SpendSource | null;
  stats: StatsSource | null;
  cache: CacheService;
  now?: () => number;
  /** Records changes made with the admin token (actor 'admin_token'), when accounts are enabled. */
  audit?: AuditSink;
}

export function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const param = issue ? formatParam(issue.path) : '';
    throw errors.badRequest(`Invalid value for '${param}': ${issue?.message ?? 'invalid'}`, 'invalid_request', param);
  }
  return result.data;
}

/** ISO 8601 time or Unix milliseconds. */
const instant = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .transform((v, ctx) => {
    const ms = /^\d{1,15}$/.test(v) ? Number(v) : Date.parse(v);
    if (!Number.isFinite(ms)) {
      ctx.addIssue({ code: 'custom', message: 'expected an ISO 8601 time or Unix milliseconds' });
      return z.NEVER;
    }
    return ms;
  });
const statsQuerySchema = z.object({
  from: instant.optional(),
  to: instant.optional(),
  tenant_id: z.string().trim().min(1).max(64).optional(),
});
const statsUnavailable = () =>
  new ApiError(503, 'Usage statistics are unavailable (ClickHouse unreachable). Please retry.', 'service_unavailable_error', 'stats_unavailable');

const tenantJson = (t: Tenant) => ({
  id: t.id,
  name: t.name,
  status: t.status,
  monthly_budget_usd: t.monthlyBudgetUsd,
  cache_similarity_threshold: t.cacheSimilarityThreshold,
  pii_enabled: t.piiEnabled,
  pii_detectors: t.piiDetectors.map((d) => d.toLowerCase()),
  created_at: t.createdAt.toISOString(),
});
export const keyJson = (k: ApiKeyRecord) => ({
  id: k.id,
  tenant_id: k.tenantId,
  name: k.name,
  prefix: k.prefix,
  allowed_models: k.allowedModels,
  expires_at: k.expiresAt?.toISOString() ?? null,
  revoked_at: k.revokedAt?.toISOString() ?? null,
  created_at: k.createdAt.toISOString(),
  rpm_limit: k.rpmLimit,
  tpm_limit: k.tpmLimit,
  monthly_budget_usd: k.monthlyBudgetUsd,
});
const priceJson = (p: ModelPrice) => ({
  id: p.id,
  provider: p.provider,
  upstream_model: p.upstreamModel,
  input_per_mtok: p.inputPerMTok,
  output_per_mtok: p.outputPerMTok,
  effective_from: p.effectiveFrom.toISOString(),
  created_at: p.createdAt.toISOString(),
});
const routeJson = (r: ModelRoute) => ({
  provider: r.provider,
  upstream_model: r.upstreamModel,
  context_window: r.contextWindow,
  max_output_tokens: r.maxOutputTokens,
  supports_tools: r.supportsTools,
  supports_vision: r.supportsVision,
  supports_json_mode: r.supportsJsonMode,
});
const modelJson = (m: ModelRecord) => ({ id: m.id, enabled: m.enabled, routes: m.routes.map(routeJson) });

const notFound = (what: string) => errors.notFound(`${what} not found.`, `${what}_not_found`);

const createTenantBody = z.object({ name: z.string().trim().min(1).max(200) });
/** USD amounts: non-negative, at most 6 decimals (micro-dollars), bounded. */
export const usd = z
  .number()
  .min(0)
  .max(100_000_000)
  .refine((v) => Math.abs(Math.round(v * 1e6) - v * 1e6) < 1e-3, 'at most 6 decimal places');
export const limit = z.number().int().positive().max(1_000_000_000);
export const atLeastOne = (body: object) => Object.values(body).some((v) => v !== undefined);
const tenantPatchBody = z
  .object({
    status: z.enum(['active', 'disabled']).optional(),
    monthly_budget_usd: usd.nullable().optional(),
    cache_similarity_threshold: z.number().min(0).max(1).nullable().optional(),
    pii_enabled: z.boolean().nullable().optional(),
    // null or [] = the gateway default (PII_DETECTORS).
    pii_detectors: z
      .array(z.string().transform((s) => s.toUpperCase()).pipe(z.enum(PII_TYPES)))
      .max(PII_TYPES.length)
      .nullable()
      .optional(),
  })
  .refine(atLeastOne, 'set at least one of status, monthly_budget_usd, cache_similarity_threshold, pii_enabled, pii_detectors');
export const keyLimitsBody = z
  .object({ rpm_limit: limit.nullable().optional(), tpm_limit: limit.nullable().optional(), monthly_budget_usd: usd.nullable().optional() })
  .refine(atLeastOne, 'set at least one of rpm_limit, tpm_limit, monthly_budget_usd');
/** Prices may start now or later, never in the past: history is not rewritten. */
const PRICE_BACKDATE_TOLERANCE_MS = 60_000;
const priceBody = z.object({
  provider: z.enum(PROVIDERS),
  upstream_model: z.string().min(1).max(256),
  input_per_mtok: usd,
  output_per_mtok: usd,
  effective_from: z.iso.datetime({ offset: true }).optional(),
});
export const createKeyBody = z.object({
  rpm_limit: limit.nullable().default(null),
  tpm_limit: limit.nullable().default(null),
  monthly_budget_usd: usd.nullable().default(null),
  name: z.string().trim().min(1).max(200),
  allowed_models: z.array(z.string().min(1)).default([]),
  expires_at: z.iso
    .datetime({ offset: true })
    .refine((v) => Date.parse(v) > Date.now(), 'must be in the future')
    .optional(),
});
export const providerParam = z.enum(PROVIDERS);
const credentialBody = z.object({ api_key: z.string().min(1).max(4096), tenant_id: z.uuid().nullable().default(null) });
const routeBody = z.object({
  provider: z.enum(PROVIDERS),
  upstream_model: z.string().min(1).max(256),
  context_window: z.number().int().positive(),
  max_output_tokens: z.number().int().positive().nullable().default(null),
  supports_tools: z.boolean().default(false),
  supports_vision: z.boolean().default(false),
  supports_json_mode: z.boolean().default(false),
});
/** `routes` is the fallback chain, tried in order; the first entry is the primary. */
const modelBody = z.object({
  enabled: z.boolean().default(true),
  routes: z.array(routeBody).min(1).max(MAX_ROUTES),
});
const MODEL_ID = /^[A-Za-z0-9._:/-]{1,128}$/;

export interface CatalogDeps {
  store: Store;
  registry: ProviderRegistry;
  prices: PriceBook;
  stats: StatsSource | null;
  now?: () => number;
}

/**
 * Platform-wide operations shared by the admin-token API (/admin) and the web app's super-admin
 * API (/api/super): models and their route chains, the price table, and platform statistics.
 * Inputs are raw request values; failures are ApiErrors.
 */
export function catalog(deps: CatalogDeps) {
  const now = () => (deps.now ?? Date.now)();
  return {
    async stats(rawQuery: unknown) {
      const query = parse(statsQuerySchema, rawQuery);
      const to = query.to ?? now();
      const from = query.from ?? to - 24 * 3600_000;
      if (from >= to) throw errors.badRequest("'from' must be before 'to'.", 'invalid_request', 'from');
      if (to - from > MAX_RANGE_MS) throw errors.badRequest('The time range can be at most 92 days.', 'invalid_request', 'from');
      const tenantId = query.tenant_id ?? null;
      if (tenantId !== null && !(await deps.store.getTenant(tenantId))) throw notFound('tenant');
      if (!deps.stats) throw statsUnavailable();
      const bucketSeconds = pickBucketSeconds(to - from);
      let stats;
      try {
        stats = await deps.stats.stats({ from, to, tenantId, bucketSeconds });
      } catch {
        throw statsUnavailable();
      }
      return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), tenant_id: tenantId, bucket_seconds: bucketSeconds, ...stats };
    },

    async listPrices(provider: unknown, model: unknown) {
      const p = typeof provider === 'string' ? provider : undefined;
      const m = typeof model === 'string' ? model : undefined;
      const rows = (await deps.store.listModelPrices()).filter((r) => (p === undefined || r.provider === p) && (m === undefined || r.upstreamModel === m));
      return rows.map(priceJson);
    },

    async addPrice(rawBody: unknown) {
      const body = parse(priceBody, rawBody);
      const at = now();
      const effectiveFrom = body.effective_from ? new Date(body.effective_from) : new Date(at);
      if (effectiveFrom.getTime() < at - PRICE_BACKDATE_TOLERANCE_MS) {
        throw errors.badRequest('effective_from cannot be in the past: prices are append-only so recorded costs never change.', 'invalid_request', 'effective_from');
      }
      try {
        const price = await deps.store.addModelPrice({
          provider: body.provider,
          upstreamModel: body.upstream_model,
          inputPerMTok: body.input_per_mtok,
          outputPerMTok: body.output_per_mtok,
          effectiveFrom,
        });
        deps.prices.invalidate();
        return price;
      } catch (err) {
        if (err instanceof ConflictError) {
          throw new ApiError(409, 'A price for this model with the same effective_from already exists.', 'invalid_request_error', 'price_exists', 'effective_from');
        }
        throw err;
      }
    },

    async listModels() {
      return (await deps.store.listModels()).map(modelJson);
    },

    async putModel(id: string, rawBody: unknown) {
      if (!MODEL_ID.test(id) || id === 'auto') {
        throw errors.badRequest("Model ids are 1-128 chars of [A-Za-z0-9._:/-] and cannot be 'auto'.", 'invalid_request', 'id');
      }
      const body = parse(modelBody, rawBody);
      const model = await deps.store.upsertModel({
        id,
        enabled: body.enabled,
        routes: body.routes.map((r) => ({
          provider: r.provider,
          upstreamModel: r.upstream_model,
          contextWindow: r.context_window,
          maxOutputTokens: r.max_output_tokens,
          supportsTools: r.supports_tools,
          supportsVision: r.supports_vision,
          supportsJsonMode: r.supports_json_mode,
        })),
      });
      deps.registry.invalidate();
      return model;
    },
  };
}

export type Catalog = ReturnType<typeof catalog>;
export { priceJson, modelJson };

export function adminRouter(deps: AdminDeps): Router {
  const router = Router();
  router.use('/admin', requireAdmin(deps.adminToken));
  const ops = catalog(deps);
  const audit = async (req: Request, entry: Omit<AuditEntry, 'actor' | 'ip'>) => {
    if (deps.audit) await deps.audit({ ...entry, actor: { type: 'admin_token' }, ip: req.ip ?? null });
  };

  /** The database change is already saved; tell the admin if the cache could not be cleared. */
  async function invalidate(run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch {
      throw new ApiError(
        503,
        `The change was saved, but the key cache could not be cleared. Cached copies expire within ${deps.keyCacheTtlSeconds} s; retry this request to clear them now.`,
        'service_unavailable_error',
        'cache_invalidation_failed',
      );
    }
  }

  router.post(
    '/admin/tenants',
    asyncHandler(async (req, res) => {
      const body = parse(createTenantBody, req.body);
      const tenant = await deps.store.createTenant(body.name);
      await audit(req, { tenantId: tenant.id, action: 'org.create', targetType: 'org', targetId: tenant.id });
      res.status(201).json(tenantJson(tenant));
    }),
  );

  router.get(
    '/admin/tenants/:id',
    asyncHandler(async (req, res) => {
      const tenant = await deps.store.getTenant(req.params.id ?? '');
      if (!tenant) throw notFound('tenant');
      res.json(tenantJson(tenant));
    }),
  );

  router.patch(
    '/admin/tenants/:id',
    asyncHandler(async (req, res) => {
      const body = parse(tenantPatchBody, req.body);
      const id = req.params.id ?? '';
      let tenant = await deps.store.getTenant(id);
      if (!tenant) throw notFound('tenant');
      if (body.status !== undefined) tenant = await deps.store.setTenantStatus(id, body.status);
      const settings: Partial<TenantSettings> = {};
      if (body.monthly_budget_usd !== undefined) settings.monthlyBudgetUsd = body.monthly_budget_usd;
      if (body.cache_similarity_threshold !== undefined) settings.cacheSimilarityThreshold = body.cache_similarity_threshold;
      if (body.pii_enabled !== undefined) settings.piiEnabled = body.pii_enabled;
      if (body.pii_detectors !== undefined) settings.piiDetectors = [...new Set(body.pii_detectors ?? [])];
      if (tenant && Object.keys(settings).length > 0) tenant = await deps.store.updateTenantSettings(id, settings);
      if (!tenant) throw notFound('tenant');
      const target = { tenantId: tenant.id, targetType: 'org', targetId: tenant.id };
      if (body.status !== undefined) await audit(req, { ...target, action: `org.${body.status === 'active' ? 'enable' : 'disable'}` });
      if (body.monthly_budget_usd !== undefined) await audit(req, { ...target, action: 'org.budget_change', metadata: { monthly_budget_usd: body.monthly_budget_usd } });
      const other = Object.keys(settings).filter((k) => k !== 'monthlyBudgetUsd');
      if (other.length > 0) await audit(req, { ...target, action: 'org.settings_change', metadata: { fields: other.sort().join(',') } });
      // Cached entries carry the tenant status and budget, so any change drops all of the tenant's keys.
      await invalidate(() => deps.keyCache.invalidateTenant(tenant.id));
      res.json(tenantJson(tenant));
    }),
  );

  router.post(
    '/admin/tenants/:id/keys',
    asyncHandler(async (req, res) => {
      const body = parse(createKeyBody, req.body);
      const generated = generateApiKey();
      try {
        const record = await deps.store.createApiKey({
          tenantId: req.params.id ?? '',
          name: body.name,
          prefix: generated.prefix,
          keyHash: generated.hash,
          allowedModels: body.allowed_models,
          expiresAt: body.expires_at ? new Date(body.expires_at) : null,
          rpmLimit: body.rpm_limit,
          tpmLimit: body.tpm_limit,
          monthlyBudgetUsd: body.monthly_budget_usd,
        });
        await audit(req, { tenantId: record.tenantId, action: 'key.create', targetType: 'api_key', targetId: record.id, metadata: { prefix: record.prefix } });
        // The only time the plaintext key is ever returned.
        res.status(201).json({ ...keyJson(record), key: generated.plaintext });
      } catch (err) {
        if (err instanceof NotFoundError) throw notFound('tenant');
        throw err;
      }
    }),
  );

  router.get(
    '/admin/tenants/:id/keys',
    asyncHandler(async (req, res) => {
      const tenant = await deps.store.getTenant(req.params.id ?? '');
      if (!tenant) throw notFound('tenant');
      res.json({ object: 'list', data: (await deps.store.listApiKeys(tenant.id)).map(keyJson) });
    }),
  );

  router.post(
    '/admin/keys/:id/revoke',
    asyncHandler(async (req, res) => {
      const key = await deps.store.revokeApiKey(req.params.id ?? '');
      if (!key) throw notFound('key');
      await audit(req, { tenantId: key.tenantId, action: 'key.revoke', targetType: 'api_key', targetId: key.id, metadata: { prefix: key.prefix } });
      await invalidate(() => deps.keyCache.invalidateKey(key.keyHash, key.tenantId));
      res.json(keyJson(key));
    }),
  );

  router.patch(
    '/admin/keys/:id',
    asyncHandler(async (req, res) => {
      const body = parse(keyLimitsBody, req.body);
      const patch: Partial<KeyLimits> = {};
      if (body.rpm_limit !== undefined) patch.rpmLimit = body.rpm_limit;
      if (body.tpm_limit !== undefined) patch.tpmLimit = body.tpm_limit;
      if (body.monthly_budget_usd !== undefined) patch.monthlyBudgetUsd = body.monthly_budget_usd;
      const key = await deps.store.updateApiKeyLimits(req.params.id ?? '', patch);
      if (!key) throw notFound('key');
      const keyTarget = { tenantId: key.tenantId, targetType: 'api_key', targetId: key.id };
      if (body.monthly_budget_usd !== undefined) await audit(req, { ...keyTarget, action: 'key.budget_change', metadata: { monthly_budget_usd: body.monthly_budget_usd } });
      if (body.rpm_limit !== undefined || body.tpm_limit !== undefined) {
        await audit(req, { ...keyTarget, action: 'key.limits_change', metadata: { rpm_limit: key.rpmLimit, tpm_limit: key.tpmLimit } });
      }
      // Limits travel in the cached key entry.
      await invalidate(() => deps.keyCache.invalidateKey(key.keyHash, key.tenantId));
      res.json(keyJson(key));
    }),
  );

  router.get(
    '/admin/tenants/:id/spend',
    asyncHandler(async (req, res) => {
      const tenant = await deps.store.getTenant(req.params.id ?? '');
      if (!tenant) throw notFound('tenant');
      const month = budgetMonth((deps.now ?? Date.now)());
      const { start, end } = monthRange(month);
      // The live counter includes in-flight reservations; without one, fall back to recorded spend.
      const spent = async (kind: 'key' | 'tenant', id: string) => {
        try {
          const counter = await deps.budgets.get(month, { kind, id });
          if (counter !== null) return { spent_usd: microsToUsd(counter), source: 'counter' as const };
        } catch {
          // Redis unavailable: try recorded spend
        }
        try {
          if (deps.spend) return { spent_usd: microsToUsd(await deps.spend.spendMicros(kind, id, start, end)), source: 'recorded' as const };
        } catch {
          // ClickHouse unavailable too
        }
        return { spent_usd: null, source: 'unavailable' as const };
      };
      const keys = await deps.store.listApiKeys(tenant.id);
      res.json({
        month,
        tenant: { id: tenant.id, monthly_budget_usd: tenant.monthlyBudgetUsd, ...(await spent('tenant', tenant.id)) },
        keys: await Promise.all(
          keys.map(async (k) => ({ id: k.id, prefix: k.prefix, monthly_budget_usd: k.monthlyBudgetUsd, ...(await spent('key', k.id)) })),
        ),
      });
    }),
  );

  // Dashboard numbers for a time window, for all tenants or one.
  router.get(
    '/admin/stats',
    asyncHandler(async (req, res) => {
      const stats = await ops.stats(req.query);
      res.set('cache-control', 'no-store');
      res.json(stats);
    }),
  );

  router.delete(
    '/admin/tenants/:id/cache',
    asyncHandler(async (req, res) => {
      const tenant = await deps.store.getTenant(req.params.id ?? '');
      if (!tenant) throw notFound('tenant');
      try {
        const result = await deps.cache.purge(tenant.id);
        await audit(req, { tenantId: tenant.id, action: 'org.cache_purge', targetType: 'org', targetId: tenant.id });
        res.json({ tenant_id: tenant.id, purged: true, exact_entries: result.exactEntries });
      } catch {
        throw new ApiError(503, 'The cache could not be purged (Redis or Qdrant unavailable). Please retry.', 'service_unavailable_error', 'cache_unavailable');
      }
    }),
  );

  router.post(
    '/admin/prices',
    asyncHandler(async (req, res) => {
      const price = await ops.addPrice(req.body);
      await audit(req, { tenantId: null, action: 'price.add', targetType: 'model_price', targetId: `${price.provider}/${price.upstreamModel}`, metadata: { input_per_mtok: price.inputPerMTok, output_per_mtok: price.outputPerMTok } });
      res.status(201).json(priceJson(price));
    }),
  );

  router.get(
    '/admin/prices',
    asyncHandler(async (req, res) => {
      res.json({ object: 'list', data: await ops.listPrices(req.query.provider, req.query.upstream_model) });
    }),
  );

  router.put(
    '/admin/provider-credentials/:provider',
    asyncHandler(async (req, res) => {
      const provider = parse(providerParam, req.params.provider);
      const body = parse(credentialBody, req.body);
      const sealed = deps.secretBox.seal(body.api_key, credentialContext(provider, body.tenant_id));
      try {
        await deps.store.upsertProviderCredential({ provider, tenantId: body.tenant_id, ...sealed });
      } catch (err) {
        if (err instanceof NotFoundError) throw notFound('tenant');
        throw err;
      }
      deps.registry.invalidate();
      await audit(req, { tenantId: body.tenant_id, action: 'provider_key.set', targetType: 'provider', targetId: provider });
      res.status(204).end();
    }),
  );

  router.delete(
    '/admin/provider-credentials/:provider',
    asyncHandler(async (req, res) => {
      const provider = parse(providerParam, req.params.provider);
      const tenantId = parse(z.uuid().nullable(), typeof req.query.tenant_id === 'string' ? req.query.tenant_id : null);
      if (!(await deps.store.deleteProviderCredential(provider, tenantId))) throw notFound('credential');
      deps.registry.invalidate();
      await audit(req, { tenantId, action: 'provider_key.remove', targetType: 'provider', targetId: provider });
      res.status(204).end();
    }),
  );

  router.get(
    '/admin/models',
    asyncHandler(async (_req, res) => {
      res.json({ object: 'list', data: await ops.listModels() });
    }),
  );

  // Model ids may contain "/" (OpenRouter style), so the id is everything after /admin/models/.
  router.put(
    /^\/admin\/models\/(.+)$/,
    asyncHandler(async (req, res) => {
      const id = (req.params as Record<string, string | undefined>)[0] ?? '';
      const model = await ops.putModel(id, req.body);
      await audit(req, { tenantId: null, action: 'model.upsert', targetType: 'model', targetId: model.id, metadata: { enabled: model.enabled, routes: model.routes.length } });
      res.json(modelJson(model));
    }),
  );

  return router;
}
