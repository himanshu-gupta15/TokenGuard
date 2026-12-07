/**
 * Persistence boundary. PrismaStore is the real implementation; MemoryStore backs the fast test
 * suite. Both are run against the same contract tests (tests/contract/store.contract.ts).
 */
import type { BillingPlan, PlanId, PlanState } from '../billing/plans.js';
import type { SealedSecret } from '../crypto/secretBox.js';

export type TenantStatus = 'active' | 'disabled';

export const PROVIDERS = ['openai', 'groq', 'openrouter', 'gemini', 'mock'] as const;
export type ProviderName = (typeof PROVIDERS)[number];

export interface Tenant {
  id: string;
  name: string;
  status: TenantStatus;
  /** USD per UTC calendar month; null = no limit. */
  monthlyBudgetUsd: number | null;
  /** Semantic cache hit threshold; null = CACHE_SIMILARITY_THRESHOLD. */
  cacheSimilarityThreshold: number | null;
  /** null = the gateway default (PII_ENABLED). */
  piiEnabled: boolean | null;
  /** Upper-case detector names; empty = the gateway default (PII_DETECTORS). */
  piiDetectors: string[];
  createdAt: Date;
  /** Set when the organization was deleted (it is also disabled). */
  deletedAt: Date | null;
  /** What billing grants (kept in step with the subscription by webhooks and the reconcile job). */
  billingPlan: BillingPlan;
  /** Set by a super admin (Enterprise, or a manual plan); wins over billingPlan. */
  planOverride: PlanId | null;
  /** After a downgrade: the longer retention kept until retentionKeepUntil (the warning period). */
  retentionKeepDays: number | null;
  retentionKeepUntil: Date | null;
}

export type { PlanState };

/** Tenant settings an admin can change (null = gateway default). */
export type TenantSettings = Pick<Tenant, 'monthlyBudgetUsd' | 'cacheSimilarityThreshold' | 'piiEnabled' | 'piiDetectors'>;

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
  /** null = the RATE_LIMIT_DEFAULT_* values. */
  rpmLimit: number | null;
  tpmLimit: number | null;
  /** USD per UTC calendar month; null = no limit. */
  monthlyBudgetUsd: number | null;
  /** The dashboard user who created it; null for admin-token and seed keys. */
  createdByUserId: string | null;
}

/** A key plus what authentication and admission need from its tenant, in one lookup. */
export interface KeyWithTenant extends ApiKeyRecord {
  tenantStatus: TenantStatus;
  tenantBudgetUsd: number | null;
  tenantCacheThreshold: number | null;
  tenantPiiEnabled: boolean | null;
  tenantPiiDetectors: string[];
  /** The plan in force (planOverride ?? billingPlan). */
  tenantPlan: PlanId;
}

export interface KeyLimits {
  rpmLimit: number | null;
  tpmLimit: number | null;
  monthlyBudgetUsd: number | null;
}

export interface NewApiKey {
  tenantId: string;
  name: string;
  prefix: string;
  keyHash: string;
  allowedModels: string[];
  expiresAt: Date | null;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  monthlyBudgetUsd?: number | null;
  createdByUserId?: string | null;
}

/** USD per million tokens, effective from `effectiveFrom` until a later row for the same model. */
export interface ModelPrice {
  id: string;
  provider: string;
  upstreamModel: string;
  inputPerMTok: number;
  outputPerMTok: number;
  effectiveFrom: Date;
  createdAt: Date;
}

export type NewModelPrice = Omit<ModelPrice, 'id' | 'createdAt'>;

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
  /** Returns null if the tenant does not exist. */
  renameTenant(id: string, name: string): Promise<Tenant | null>;
  /** Every tenant, newest first (super-admin view). */
  listTenants(): Promise<Tenant[]>;
  /** Updates only the given settings. Returns null if the tenant does not exist. */
  updateTenantSettings(id: string, patch: Partial<TenantSettings>): Promise<Tenant | null>;
  /**
   * Sets or clears a super admin's plan override, adjusting retention as a plan change does
   * (a shorter retention starts after the warning period). Null if the tenant does not exist.
   */
  setPlanOverride(id: string, plan: PlanId | null, now: number): Promise<Tenant | null>;

  createApiKey(key: NewApiKey): Promise<ApiKeyRecord>;
  listApiKeys(tenantId: string): Promise<ApiKeyRecord[]>;
  /** Sets revokedAt (keeps the first revocation time). Returns null if the key does not exist. */
  revokeApiKey(id: string): Promise<ApiKeyRecord | null>;
  findKeyByHash(keyHash: string): Promise<KeyWithTenant | null>;
  /** Updates only the given fields. Returns null if the key does not exist. */
  updateApiKeyLimits(id: string, patch: Partial<KeyLimits>): Promise<ApiKeyRecord | null>;

  /** Insert or replace the credential for (provider, tenantId); tenantId null = gateway-wide. */
  upsertProviderCredential(credential: ProviderCredentialRecord): Promise<void>;
  deleteProviderCredential(provider: string, tenantId: string | null): Promise<boolean>;
  listProviderCredentials(): Promise<ProviderCredentialRecord[]>;

  /** Insert or replace a model and its whole route list (atomically). */
  upsertModel(model: ModelInput): Promise<ModelRecord>;
  listModels(): Promise<ModelRecord[]>;

  /** Appends a price row. Throws ConflictError if one exists for the same model and effectiveFrom. */
  addModelPrice(price: NewModelPrice): Promise<ModelPrice>;
  /** Every price row, ordered by provider, upstreamModel, effectiveFrom. */
  listModelPrices(): Promise<ModelPrice[]>;
}

export class ConflictError extends Error {
  constructor(what: string) {
    super(`${what} already exists`);
    this.name = 'ConflictError';
  }
}

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}
