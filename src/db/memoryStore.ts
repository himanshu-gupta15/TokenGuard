import { randomUUID } from 'node:crypto';
import { effectivePlan, retentionAfterChange, type PlanId } from '../billing/plans.js';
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
  type NewApiKey,
  type ProviderCredentialRecord,
  type Store,
  type Tenant,
  type TenantSettings,
  type TenantStatus,
} from './store.js';

/**
 * In-memory Store for tests and local experiments. Mirrors PrismaStore's behavior, including
 * the uniqueness rules; `failing` simulates Postgres being down.
 */
export class MemoryStore implements Store {
  readonly tenants = new Map<string, Tenant>();
  readonly keys = new Map<string, ApiKeyRecord>();
  readonly credentials: ProviderCredentialRecord[] = [];
  readonly models = new Map<string, ModelRecord>();
  readonly prices: ModelPrice[] = [];
  /** When true, every call rejects like an unreachable database. */
  failing = false;
  /** Number of findKeyByHash calls, to prove caches avoid the database. */
  keyLookups = 0;

  private check(): void {
    if (this.failing) throw new Error('connect ECONNREFUSED (memory store failing)');
  }

  async createTenant(name: string): Promise<Tenant> {
    this.check();
    const tenant: Tenant = { id: randomUUID(), name, status: 'active', monthlyBudgetUsd: null, cacheSimilarityThreshold: null, piiEnabled: null, piiDetectors: [], createdAt: new Date(), deletedAt: null,
      billingPlan: 'free', planOverride: null, retentionKeepDays: null, retentionKeepUntil: null };
    this.tenants.set(tenant.id, tenant);
    return { ...tenant };
  }

  async getTenant(id: string): Promise<Tenant | null> {
    this.check();
    const t = this.tenants.get(id);
    return t ? { ...t } : null;
  }

  async findTenantByName(name: string): Promise<Tenant | null> {
    this.check();
    const t = [...this.tenants.values()].filter((x) => x.name === name).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    return t ? { ...t } : null;
  }

  async setTenantStatus(id: string, status: TenantStatus): Promise<Tenant | null> {
    this.check();
    const t = this.tenants.get(id);
    if (!t) return null;
    t.status = status;
    return { ...t };
  }

  async renameTenant(id: string, name: string): Promise<Tenant | null> {
    this.check();
    const t = this.tenants.get(id);
    if (!t) return null;
    t.name = name;
    return { ...t };
  }

  async listTenants(): Promise<Tenant[]> {
    this.check();
    return [...this.tenants.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).map((t) => ({ ...t }));
  }

  async updateTenantSettings(id: string, patch: Partial<TenantSettings>): Promise<Tenant | null> {
    this.check();
    const t = this.tenants.get(id);
    if (!t) return null;
    if (patch.monthlyBudgetUsd !== undefined) t.monthlyBudgetUsd = patch.monthlyBudgetUsd;
    if (patch.cacheSimilarityThreshold !== undefined) t.cacheSimilarityThreshold = patch.cacheSimilarityThreshold;
    if (patch.piiEnabled !== undefined) t.piiEnabled = patch.piiEnabled;
    if (patch.piiDetectors !== undefined) t.piiDetectors = [...patch.piiDetectors];
    return { ...t };
  }

  async setPlanOverride(id: string, plan: PlanId | null, now: number): Promise<Tenant | null> {
    this.check();
    const t = this.tenants.get(id);
    if (!t) return null;
    Object.assign(t, retentionAfterChange(t, { billingPlan: t.billingPlan, planOverride: plan }, now), { planOverride: plan });
    return { ...t };
  }

  async createApiKey(key: NewApiKey): Promise<ApiKeyRecord> {
    this.check();
    if (!this.tenants.has(key.tenantId)) throw new NotFoundError('tenant');
    if ([...this.keys.values()].some((k) => k.keyHash === key.keyHash)) throw new Error('duplicate key hash');
    const record: ApiKeyRecord = {
      ...key,
      rpmLimit: key.rpmLimit ?? null,
      tpmLimit: key.tpmLimit ?? null,
      monthlyBudgetUsd: key.monthlyBudgetUsd ?? null,
      createdByUserId: key.createdByUserId ?? null,
      id: randomUUID(),
      revokedAt: null,
      createdAt: new Date(),
    };
    this.keys.set(record.id, record);
    return { ...record };
  }

  async listApiKeys(tenantId: string): Promise<ApiKeyRecord[]> {
    this.check();
    return [...this.keys.values()].filter((k) => k.tenantId === tenantId).map((k) => ({ ...k }));
  }

  async revokeApiKey(id: string): Promise<ApiKeyRecord | null> {
    this.check();
    const k = this.keys.get(id);
    if (!k) return null;
    k.revokedAt ??= new Date();
    return { ...k };
  }

  async findKeyByHash(keyHash: string): Promise<KeyWithTenant | null> {
    this.keyLookups++;
    this.check();
    const k = [...this.keys.values()].find((key) => key.keyHash === keyHash);
    if (!k) return null;
    const tenant = this.tenants.get(k.tenantId);
    return { ...k, tenantStatus: tenant?.status ?? 'disabled', tenantBudgetUsd: tenant?.monthlyBudgetUsd ?? null,
      tenantCacheThreshold: tenant?.cacheSimilarityThreshold ?? null,
      tenantPiiEnabled: tenant?.piiEnabled ?? null,
      tenantPiiDetectors: [...(tenant?.piiDetectors ?? [])],
      tenantPlan: tenant ? effectivePlan(tenant) : 'free',
    };
  }

  async updateApiKeyLimits(id: string, patch: Partial<KeyLimits>): Promise<ApiKeyRecord | null> {
    this.check();
    const k = this.keys.get(id);
    if (!k) return null;
    if (patch.rpmLimit !== undefined) k.rpmLimit = patch.rpmLimit;
    if (patch.tpmLimit !== undefined) k.tpmLimit = patch.tpmLimit;
    if (patch.monthlyBudgetUsd !== undefined) k.monthlyBudgetUsd = patch.monthlyBudgetUsd;
    return { ...k };
  }

  async upsertProviderCredential(c: ProviderCredentialRecord): Promise<void> {
    this.check();
    if (c.tenantId !== null && !this.tenants.has(c.tenantId)) throw new NotFoundError('tenant');
    const i = this.credentials.findIndex((x) => x.provider === c.provider && x.tenantId === c.tenantId);
    if (i >= 0) this.credentials[i] = { ...c };
    else this.credentials.push({ ...c });
  }

  async deleteProviderCredential(provider: string, tenantId: string | null): Promise<boolean> {
    this.check();
    const i = this.credentials.findIndex((x) => x.provider === provider && x.tenantId === tenantId);
    if (i < 0) return false;
    this.credentials.splice(i, 1);
    return true;
  }

  async listProviderCredentials(): Promise<ProviderCredentialRecord[]> {
    this.check();
    return this.credentials.map((c) => ({ ...c }));
  }

  async upsertModel(model: ModelInput): Promise<ModelRecord> {
    this.check();
    const existing = this.models.get(model.id);
    const record: ModelRecord = { ...model, routes: model.routes.map((r) => ({ ...r })), createdAt: existing?.createdAt ?? new Date() };
    this.models.set(model.id, record);
    return { ...record, routes: record.routes.map((r) => ({ ...r })) };
  }

  async listModels(): Promise<ModelRecord[]> {
    this.check();
    return [...this.models.values()].sort((a, b) => a.id.localeCompare(b.id)).map((m) => ({ ...m, routes: m.routes.map((r) => ({ ...r })) }));
  }

  async addModelPrice(price: NewModelPrice): Promise<ModelPrice> {
    this.check();
    const same = (p: ModelPrice) =>
      p.provider === price.provider && p.upstreamModel === price.upstreamModel && p.effectiveFrom.getTime() === price.effectiveFrom.getTime();
    if (this.prices.some(same)) throw new ConflictError('price');
    const row: ModelPrice = { ...price, id: randomUUID(), createdAt: new Date() };
    this.prices.push(row);
    return { ...row };
  }

  async listModelPrices(): Promise<ModelPrice[]> {
    this.check();
    return [...this.prices]
      .sort(
        (a, b) =>
          a.provider.localeCompare(b.provider) ||
          a.upstreamModel.localeCompare(b.upstreamModel) ||
          a.effectiveFrom.getTime() - b.effectiveFrom.getTime(),
      )
      .map((p) => ({ ...p }));
  }
}
