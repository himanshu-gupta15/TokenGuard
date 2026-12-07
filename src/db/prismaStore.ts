import { randomUUID } from 'node:crypto';
import { effectivePlan, retentionAfterChange, type BillingPlan, type PlanId } from '../billing/plans.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type { ApiKey, Model, ModelPrice as PriceRow, ModelRoute as RouteRow, Tenant as TenantRow } from '../generated/prisma/client.js';
import {
  ConflictError,
  NotFoundError,
  type ApiKeyRecord,
  type KeyLimits,
  type ModelPrice,
  type NewModelPrice,
  type KeyWithTenant,
  type ModelInput,
  type ModelRecord,
  type ModelRoute,
  type NewApiKey,
  type ProviderCredentialRecord,
  type ProviderName,
  type Store,
  type Tenant,
  type TenantSettings,
  type TenantStatus,
} from './store.js';

/** Decimal columns hold USD amounts with 6 decimals; a JS number represents them exactly enough. */
const toNumber = (value: Prisma.Decimal | null): number | null => (value === null ? null : value.toNumber());

export const toTenant = (row: TenantRow): Tenant => ({
  id: row.id,
  name: row.name,
  status: row.status === 'ACTIVE' ? 'active' : 'disabled',
  monthlyBudgetUsd: toNumber(row.monthlyBudgetUsd),
  cacheSimilarityThreshold: row.cacheSimilarityThreshold,
  piiEnabled: row.piiEnabled,
  piiDetectors: row.piiDetectors,
  createdAt: row.createdAt,
  deletedAt: row.deletedAt,
  billingPlan: row.billingPlan.toLowerCase() as BillingPlan,
  planOverride: row.planOverride === null ? null : (row.planOverride.toLowerCase() as PlanId),
  retentionKeepDays: row.retentionKeepDays,
  retentionKeepUntil: row.retentionKeepUntil,
});

export const planToDb = (plan: PlanId) => plan.toUpperCase() as 'FREE' | 'TEAM' | 'ENTERPRISE';

const toPrice = (row: PriceRow): ModelPrice => ({
  id: row.id,
  provider: row.provider,
  upstreamModel: row.upstreamModel,
  inputPerMTok: row.inputPerMTok.toNumber(),
  outputPerMTok: row.outputPerMTok.toNumber(),
  effectiveFrom: row.effectiveFrom,
  createdAt: row.createdAt,
});

const toKey = (row: ApiKey): ApiKeyRecord => ({
  id: row.id,
  tenantId: row.tenantId,
  name: row.name,
  prefix: row.prefix,
  keyHash: row.keyHash,
  allowedModels: row.allowedModels,
  expiresAt: row.expiresAt,
  revokedAt: row.revokedAt,
  createdAt: row.createdAt,
  rpmLimit: row.rpmLimit,
  tpmLimit: row.tpmLimit,
  monthlyBudgetUsd: toNumber(row.monthlyBudgetUsd),
  createdByUserId: row.createdByUserId,
});

const toRoute = (row: RouteRow): ModelRoute => ({
  // Values are validated on write (admin API), so the cast only narrows a known string.
  provider: row.provider as ProviderName,
  upstreamModel: row.upstreamModel,
  contextWindow: row.contextWindow,
  maxOutputTokens: row.maxOutputTokens,
  supportsTools: row.supportsTools,
  supportsVision: row.supportsVision,
  supportsJsonMode: row.supportsJsonMode,
});

const toModel = (row: Model & { routes: RouteRow[] }): ModelRecord => ({
  id: row.id,
  enabled: row.enabled,
  routes: [...row.routes].sort((a, b) => a.position - b.position).map(toRoute),
  createdAt: row.createdAt,
});

const withRoutes = { routes: { orderBy: { position: 'asc' } } } as const;

export const isKnownError = (err: unknown, code: string): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;

export const isUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export class PrismaStore implements Store {
  constructor(private readonly prisma: PrismaClient) {}

  async createTenant(name: string): Promise<Tenant> {
    return toTenant(await this.prisma.tenant.create({ data: { name } }));
  }

  async getTenant(id: string): Promise<Tenant | null> {
    if (!isUuid(id)) return null;
    const row = await this.prisma.tenant.findUnique({ where: { id } });
    return row ? toTenant(row) : null;
  }

  async findTenantByName(name: string): Promise<Tenant | null> {
    const row = await this.prisma.tenant.findFirst({ where: { name }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    return row ? toTenant(row) : null;
  }

  async setTenantStatus(id: string, status: TenantStatus): Promise<Tenant | null> {
    if (!isUuid(id)) return null;
    try {
      const row = await this.prisma.tenant.update({
        where: { id },
        data: { status: status === 'active' ? 'ACTIVE' : 'DISABLED' },
      });
      return toTenant(row);
    } catch (err) {
      if (isKnownError(err, 'P2025')) return null;
      throw err;
    }
  }

  async renameTenant(id: string, name: string): Promise<Tenant | null> {
    if (!isUuid(id)) return null;
    try {
      return toTenant(await this.prisma.tenant.update({ where: { id }, data: { name } }));
    } catch (err) {
      if (isKnownError(err, 'P2025')) return null;
      throw err;
    }
  }

  async listTenants(): Promise<Tenant[]> {
    return (await this.prisma.tenant.findMany({ orderBy: { createdAt: 'desc' } })).map(toTenant);
  }

  async updateTenantSettings(id: string, patch: Partial<TenantSettings>): Promise<Tenant | null> {
    if (!isUuid(id)) return null;
    try {
      return toTenant(await this.prisma.tenant.update({ where: { id }, data: patch }));
    } catch (err) {
      if (isKnownError(err, 'P2025')) return null;
      throw err;
    }
  }

  async setPlanOverride(id: string, plan: PlanId | null, now: number): Promise<Tenant | null> {
    if (!isUuid(id)) return null;
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<TenantRow[]>`SELECT * FROM "Tenant" WHERE id = ${id} FOR UPDATE`;
      const row = rows[0];
      if (!row) return null;
      const before = toTenant(row);
      const retention = retentionAfterChange(before, { billingPlan: before.billingPlan, planOverride: plan }, now);
      return toTenant(await tx.tenant.update({ where: { id }, data: { planOverride: plan === null ? null : planToDb(plan), ...retention } }));
    });
  }

  async createApiKey(key: NewApiKey): Promise<ApiKeyRecord> {
    if (!isUuid(key.tenantId)) throw new NotFoundError('tenant');
    try {
      return toKey(await this.prisma.apiKey.create({ data: key }));
    } catch (err) {
      if (isKnownError(err, 'P2003')) throw new NotFoundError('tenant');
      throw err;
    }
  }

  async listApiKeys(tenantId: string): Promise<ApiKeyRecord[]> {
    if (!isUuid(tenantId)) return [];
    const rows = await this.prisma.apiKey.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
    return rows.map(toKey);
  }

  async revokeApiKey(id: string): Promise<ApiKeyRecord | null> {
    if (!isUuid(id)) return null;
    // Only set revokedAt the first time, so the original revocation time is kept.
    await this.prisma.apiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
    const row = await this.prisma.apiKey.findUnique({ where: { id } });
    return row ? toKey(row) : null;
  }

  async findKeyByHash(keyHash: string): Promise<KeyWithTenant | null> {
    const row = await this.prisma.apiKey.findUnique({
      where: { keyHash },
      include: { tenant: { select: { status: true, monthlyBudgetUsd: true, cacheSimilarityThreshold: true, piiEnabled: true, piiDetectors: true, billingPlan: true, planOverride: true } } },
    });
    if (!row) return null;
    return {
      ...toKey(row),
      tenantStatus: row.tenant.status === 'ACTIVE' ? 'active' : 'disabled',
      tenantBudgetUsd: toNumber(row.tenant.monthlyBudgetUsd),
      tenantCacheThreshold: row.tenant.cacheSimilarityThreshold,
      tenantPiiEnabled: row.tenant.piiEnabled,
      tenantPiiDetectors: row.tenant.piiDetectors,
      tenantPlan: effectivePlan({
        billingPlan: row.tenant.billingPlan.toLowerCase() as BillingPlan,
        planOverride: row.tenant.planOverride === null ? null : (row.tenant.planOverride.toLowerCase() as PlanId),
      }),
    };
  }

  async updateApiKeyLimits(id: string, patch: Partial<KeyLimits>): Promise<ApiKeyRecord | null> {
    if (!isUuid(id)) return null;
    try {
      return toKey(await this.prisma.apiKey.update({ where: { id }, data: patch }));
    } catch (err) {
      if (isKnownError(err, 'P2025')) return null;
      throw err;
    }
  }

  async upsertProviderCredential(c: ProviderCredentialRecord): Promise<void> {
    // Prisma's upsert cannot target a nullable compound key, and the gateway-wide case relies on
    // the partial unique index, so this is plain SQL with the matching ON CONFLICT target.
    const id = randomUUID();
    if (c.tenantId === null) {
      await this.prisma.$executeRaw`
        INSERT INTO "ProviderCredential" ("id","provider","tenantId","ciphertext","iv","authTag","keyVersion","updatedAt")
        VALUES (${id}, ${c.provider}, NULL, ${c.ciphertext}, ${c.iv}, ${c.authTag}, ${c.keyVersion}, now())
        ON CONFLICT ("provider") WHERE "tenantId" IS NULL
        DO UPDATE SET "ciphertext" = EXCLUDED."ciphertext", "iv" = EXCLUDED."iv", "authTag" = EXCLUDED."authTag",
                      "keyVersion" = EXCLUDED."keyVersion", "updatedAt" = now()`;
      return;
    }
    if (!isUuid(c.tenantId)) throw new NotFoundError('tenant');
    try {
      await this.prisma.$executeRaw`
        INSERT INTO "ProviderCredential" ("id","provider","tenantId","ciphertext","iv","authTag","keyVersion","updatedAt")
        VALUES (${id}, ${c.provider}, ${c.tenantId}, ${c.ciphertext}, ${c.iv}, ${c.authTag}, ${c.keyVersion}, now())
        ON CONFLICT ("provider","tenantId")
        DO UPDATE SET "ciphertext" = EXCLUDED."ciphertext", "iv" = EXCLUDED."iv", "authTag" = EXCLUDED."authTag",
                      "keyVersion" = EXCLUDED."keyVersion", "updatedAt" = now()`;
    } catch (err) {
      // Raw queries surface the FK violation as Postgres code 23503.
      if (err instanceof Error && /23503|foreign key/i.test(err.message)) throw new NotFoundError('tenant');
      throw err;
    }
  }

  async deleteProviderCredential(provider: string, tenantId: string | null): Promise<boolean> {
    if (tenantId !== null && !isUuid(tenantId)) return false;
    const result = await this.prisma.providerCredential.deleteMany({ where: { provider, tenantId } });
    return result.count > 0;
  }

  async listProviderCredentials(): Promise<ProviderCredentialRecord[]> {
    const rows = await this.prisma.providerCredential.findMany();
    return rows.map((r) => ({
      provider: r.provider,
      tenantId: r.tenantId,
      ciphertext: Buffer.from(r.ciphertext),
      iv: Buffer.from(r.iv),
      authTag: Buffer.from(r.authTag),
      keyVersion: r.keyVersion,
    }));
  }

  async upsertModel(model: ModelInput): Promise<ModelRecord> {
    const routes = model.routes.map((r, position) => ({ ...r, position }));
    // Replace the whole chain in one transaction so readers never see a half-written list.
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.model.upsert({ where: { id: model.id }, create: { id: model.id, enabled: model.enabled }, update: { enabled: model.enabled } });
      await tx.modelRoute.deleteMany({ where: { modelId: model.id } });
      await tx.modelRoute.createMany({ data: routes.map((r) => ({ ...r, modelId: model.id })) });
      return tx.model.findUniqueOrThrow({ where: { id: model.id }, include: withRoutes });
    });
    return toModel(row);
  }

  async listModels(): Promise<ModelRecord[]> {
    return (await this.prisma.model.findMany({ orderBy: { id: 'asc' }, include: withRoutes })).map(toModel);
  }

  async addModelPrice(price: NewModelPrice): Promise<ModelPrice> {
    try {
      return toPrice(await this.prisma.modelPrice.create({ data: price }));
    } catch (err) {
      if (isKnownError(err, 'P2002')) throw new ConflictError('price');
      throw err;
    }
  }

  async listModelPrices(): Promise<ModelPrice[]> {
    const rows = await this.prisma.modelPrice.findMany({ orderBy: [{ provider: 'asc' }, { upstreamModel: 'asc' }, { effectiveFrom: 'asc' }] });
    return rows.map(toPrice);
  }
}
