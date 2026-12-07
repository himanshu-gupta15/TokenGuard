/**
 * Persistence boundary. PrismaStore is the real implementation; MemoryStore backs the fast test
 * suite. Both are run against the same contract tests (tests/contract/store.contract.ts).
 */
import type { SealedSecret } from '../crypto/secretBox.js';

export type TenantStatus = 'active' | 'disabled';

export const PROVIDERS = ['openai', 'groq', 'openrouter', 'gemini', 'mock'] as const;
export type ProviderName = (typeof PROVIDERS)[number];

export interface Tenant {
  id: string;
  name: string;
  status: TenantStatus;
  createdAt: Date;
}

export interface ApiKeyRecord {
  id: string;
  tenantId: string;
  name: string;
  prefix: string;
  keyHash: string;
  allowedModels: string[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/** A key plus the status of its tenant: everything authentication needs, in one lookup. */
export interface KeyWithTenant extends ApiKeyRecord {
  tenantStatus: TenantStatus;
}

export interface NewApiKey {
  tenantId: string;
  name: string;
  prefix: string;
  keyHash: string;
  allowedModels: string[];
  expiresAt: Date | null;
}

export interface ProviderCredentialRecord extends SealedSecret {
  provider: string;
  tenantId: string | null;
}

/** One step of a model's fallback chain. Capabilities are per route: fallbacks can be other models. */
export interface ModelRoute {
  provider: ProviderName;
  upstreamModel: string;
  contextWindow: number;
  maxOutputTokens: number | null;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsJsonMode: boolean;
}

export interface ModelRecord {
  id: string;
  enabled: boolean;
  /** Tried in order; at least one. */
  routes: ModelRoute[];
  createdAt: Date;
}

export type ModelInput = Omit<ModelRecord, 'createdAt'>;

/** Longest fallback chain a model may have. */
export const MAX_ROUTES = 8;

export interface Store {
  createTenant(name: string): Promise<Tenant>;
  getTenant(id: string): Promise<Tenant | null>;
  /** Oldest tenant with exactly this name (names are not unique), or null. */
  findTenantByName(name: string): Promise<Tenant | null>;
  setTenantStatus(id: string, status: TenantStatus): Promise<Tenant | null>;

  createApiKey(key: NewApiKey): Promise<ApiKeyRecord>;
  listApiKeys(tenantId: string): Promise<ApiKeyRecord[]>;
  /** Sets revokedAt (keeps the first revocation time). Returns null if the key does not exist. */
  revokeApiKey(id: string): Promise<ApiKeyRecord | null>;
  findKeyByHash(keyHash: string): Promise<KeyWithTenant | null>;

  /** Insert or replace the credential for (provider, tenantId); tenantId null = gateway-wide. */
  upsertProviderCredential(credential: ProviderCredentialRecord): Promise<void>;
  deleteProviderCredential(provider: string, tenantId: string | null): Promise<boolean>;
  listProviderCredentials(): Promise<ProviderCredentialRecord[]>;

  /** Insert or replace a model and its whole route list (atomically). */
  upsertModel(model: ModelInput): Promise<ModelRecord>;
  listModels(): Promise<ModelRecord[]>;
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}
