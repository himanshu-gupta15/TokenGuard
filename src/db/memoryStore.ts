import { randomUUID } from 'node:crypto';
import {
  NotFoundError,
  type ApiKeyRecord,
  type KeyWithTenant,
  type ModelInput,
  type ModelRecord,
  type NewApiKey,
  type ProviderCredentialRecord,
  type Store,
  type Tenant,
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
  /** When true, every call rejects like an unreachable database. */
  failing = false;
  /** Number of findKeyByHash calls, to prove caches avoid the database. */
  keyLookups = 0;

  private check(): void {
    if (this.failing) throw new Error('connect ECONNREFUSED (memory store failing)');
  }

  async createTenant(name: string): Promise<Tenant> {
    this.check();
    const tenant: Tenant = { id: randomUUID(), name, status: 'active', createdAt: new Date() };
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

  async createApiKey(key: NewApiKey): Promise<ApiKeyRecord> {
    this.check();
    if (!this.tenants.has(key.tenantId)) throw new NotFoundError('tenant');
    if ([...this.keys.values()].some((k) => k.keyHash === key.keyHash)) throw new Error('duplicate key hash');
    const record: ApiKeyRecord = { ...key, id: randomUUID(), revokedAt: null, createdAt: new Date() };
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
    return { ...k, tenantStatus: tenant?.status ?? 'disabled' };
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
}
