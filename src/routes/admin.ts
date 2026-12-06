/**
 * Admin API (ADMIN_TOKEN only). Every response uses snake_case like the rest of the API.
 * Key hashes and provider keys are never returned; a new API key's plaintext is returned once.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { KeyCache } from '../auth/keyCache.js';
import { generateApiKey } from '../crypto/apiKeys.js';
import { credentialContext, type SecretBox } from '../crypto/secretBox.js';
import { MAX_ROUTES, NotFoundError, PROVIDERS, type ApiKeyRecord, type ModelRecord, type ModelRoute, type Store, type Tenant } from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { requireAdmin } from '../middleware/auth.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { formatParam } from '../validation/chatRequest.js';

export interface AdminDeps {
  adminToken: string;
  store: Store;
  keyCache: KeyCache;
  secretBox: SecretBox;
  registry: ProviderRegistry;
  keyCacheTtlSeconds: number;
}

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const param = issue ? formatParam(issue.path) : '';
    throw errors.badRequest(`Invalid value for '${param}': ${issue?.message ?? 'invalid'}`, 'invalid_request', param);
  }
  return result.data;
}

const tenantJson = (t: Tenant) => ({ id: t.id, name: t.name, status: t.status, created_at: t.createdAt.toISOString() });
const keyJson = (k: ApiKeyRecord) => ({
  id: k.id,
  tenant_id: k.tenantId,
  name: k.name,
  prefix: k.prefix,
  allowed_models: k.allowedModels,
  expires_at: k.expiresAt?.toISOString() ?? null,
  revoked_at: k.revokedAt?.toISOString() ?? null,
  created_at: k.createdAt.toISOString(),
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
const tenantStatusBody = z.object({ status: z.enum(['active', 'disabled']) });
const createKeyBody = z.object({
  name: z.string().trim().min(1).max(200),
  allowed_models: z.array(z.string().min(1)).default([]),
  expires_at: z.iso
    .datetime({ offset: true })
    .refine((v) => Date.parse(v) > Date.now(), 'must be in the future')
    .optional(),
});
const providerParam = z.enum(PROVIDERS);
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

export function adminRouter(deps: AdminDeps): Router {
  const router = Router();
  router.use('/admin', requireAdmin(deps.adminToken));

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
      res.status(201).json(tenantJson(await deps.store.createTenant(body.name)));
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
      const body = parse(tenantStatusBody, req.body);
      const tenant = await deps.store.setTenantStatus(req.params.id ?? '', body.status);
      if (!tenant) throw notFound('tenant');
      // Cached entries carry the tenant status, so any status change drops all of the tenant's keys.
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
        });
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
      await invalidate(() => deps.keyCache.invalidateKey(key.keyHash, key.tenantId));
      res.json(keyJson(key));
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
      res.status(204).end();
    }),
  );

  router.get(
    '/admin/models',
    asyncHandler(async (_req, res) => {
      res.json({ object: 'list', data: (await deps.store.listModels()).map(modelJson) });
    }),
  );

  // Model ids may contain "/" (OpenRouter style), so the id is everything after /admin/models/.
  router.put(
    /^\/admin\/models\/(.+)$/,
    asyncHandler(async (req, res) => {
      const id = (req.params as Record<string, string | undefined>)[0] ?? '';
      if (!MODEL_ID.test(id) || id === 'auto') {
        throw errors.badRequest("Model ids are 1-128 chars of [A-Za-z0-9._:/-] and cannot be 'auto'.", 'invalid_request', 'id');
      }
      const body = parse(modelBody, req.body);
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
      res.json(modelJson(model));
    }),
  );

  return router;
}
