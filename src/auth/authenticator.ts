import type { PlanId } from '../billing/plans.js';
import { hashApiKey, hashesEqual, isWellFormedApiKey } from '../crypto/apiKeys.js';
import type { KeyWithTenant } from '../db/store.js';
import { ApiError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { CachedKey, CacheLookup, KeyCache } from './keyCache.js';

/** What a request knows about its caller after authentication. */
export interface AuthContext {
  keyId: string;
  tenantId: string;
  keyPrefix: string;
  allowedModels: string[];
  /** null = gateway defaults. */
  rpmLimit: number | null;
  tpmLimit: number | null;
  /** USD per month; null = no limit. */
  keyBudgetUsd: number | null;
  tenantBudgetUsd: number | null;
  /** Semantic cache threshold; null = gateway default. */
  tenantCacheThreshold: number | null;
  tenantPiiEnabled: boolean | null;
  tenantPiiDetectors: string[];
  /** The org's plan in force (custom PII detectors and other plan features follow it). */
  tenantPlan: PlanId;
}

export interface KeyLookup {
  findKeyByHash(keyHash: string): Promise<KeyWithTenant | null>;
}

const unauthorized = (message: string, code: string) => new ApiError(401, message, 'authentication_error', code);

export const authErrors = {
  missing: () =>
    unauthorized(
      "You didn't provide an API key. Send it in the Authorization header as 'Bearer tg_live_...'.",
      'missing_api_key',
    ),
  scheme: () => unauthorized("Authorization header must use the 'Bearer' scheme.", 'invalid_auth_scheme'),
  // The same message for malformed and unknown keys, so callers learn nothing about which keys exist.
  invalid: () => unauthorized('Incorrect API key provided.', 'invalid_api_key'),
  revoked: () => unauthorized('This API key has been revoked.', 'api_key_revoked'),
  expired: () => unauthorized('This API key has expired.', 'api_key_expired'),
  tenantDisabled: () => unauthorized('This account is disabled. Contact your administrator.', 'account_disabled'),
  unavailable: () =>
    new ApiError(
      503,
      'Authentication is temporarily unavailable. Please retry.',
      'service_unavailable_error',
      'auth_unavailable',
      null,
      { 'Retry-After': '1' },
    ),
};

export function toCachedKey(record: KeyWithTenant): CachedKey {
  return {
    keyId: record.id,
    tenantId: record.tenantId,
    prefix: record.prefix,
    keyHash: record.keyHash,
    allowedModels: record.allowedModels,
    expiresAt: record.expiresAt ? record.expiresAt.getTime() : null,
    revoked: record.revokedAt !== null,
    tenantDisabled: record.tenantStatus !== 'active',
    rpmLimit: record.rpmLimit,
    tpmLimit: record.tpmLimit,
    keyBudgetUsd: record.monthlyBudgetUsd,
    tenantBudgetUsd: record.tenantBudgetUsd,
    tenantCacheThreshold: record.tenantCacheThreshold,
    tenantPiiEnabled: record.tenantPiiEnabled,
    tenantPiiDetectors: record.tenantPiiDetectors,
    tenantPlan: record.tenantPlan,
  };
}

/** Extracts the key from an Authorization header value, or throws the right 401. */
export function parseAuthorization(header: string | undefined): string {
  if (header === undefined || header.trim() === '') throw authErrors.missing();
  const match = /^(\S+)\s+(\S+)$/.exec(header.trim());
  if (!match || match[1]?.toLowerCase() !== 'bearer' || match[2] === undefined) throw authErrors.scheme();
  if (!isWellFormedApiKey(match[2])) throw authErrors.invalid();
  return match[2];
}

/**
 * Redis cache first, Postgres on a miss. Cache failures fall back to Postgres; a Postgres failure
 * on an uncached key is a 503, never "allowed by default".
 */
export class Authenticator {
  private lastCacheWarning = 0;

  constructor(
    private readonly store: KeyLookup,
    private readonly cache: KeyCache,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  async authenticate(apiKey: string): Promise<AuthContext> {
    const keyHash = hashApiKey(apiKey);

    const cached = await this.cacheGet(keyHash);
    if (cached.kind === 'not_found') throw authErrors.invalid();
    if (cached.kind === 'hit') return this.evaluate(cached.entry, keyHash);

    let record: KeyWithTenant | null;
    try {
      record = await this.store.findKeyByHash(keyHash);
    } catch (err) {
      this.logger.error({ error: err instanceof Error ? err.message : String(err) }, 'api key lookup failed');
      throw authErrors.unavailable();
    }

    if (!record) {
      await this.cacheCall('setNotFound', () => this.cache.setNotFound(keyHash));
      throw authErrors.invalid();
    }
    const entry = toCachedKey(record);
    await this.cacheCall('set', () => this.cache.set(entry));
    return this.evaluate(entry, keyHash);
  }

  /** Every rule is checked on every request, cached or not, including expiry. */
  private evaluate(entry: CachedKey, keyHash: string): AuthContext {
    if (!hashesEqual(entry.keyHash, keyHash)) throw authErrors.invalid();
    if (entry.revoked) throw authErrors.revoked();
    if (entry.tenantDisabled) throw authErrors.tenantDisabled();
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) throw authErrors.expired();
    return {
      keyId: entry.keyId,
      tenantId: entry.tenantId,
      keyPrefix: entry.prefix,
      allowedModels: entry.allowedModels,
      rpmLimit: entry.rpmLimit,
      tpmLimit: entry.tpmLimit,
      keyBudgetUsd: entry.keyBudgetUsd,
      tenantBudgetUsd: entry.tenantBudgetUsd,
      tenantCacheThreshold: entry.tenantCacheThreshold,
      tenantPiiEnabled: entry.tenantPiiEnabled,
      tenantPiiDetectors: entry.tenantPiiDetectors,
      tenantPlan: entry.tenantPlan,
    };
  }

  private async cacheGet(keyHash: string): Promise<CacheLookup> {
    return (await this.cacheCall('get', () => this.cache.get(keyHash))) ?? { kind: 'miss' };
  }

  /** Cache errors are logged (at most every 10 s) and otherwise ignored. */
  private async cacheCall<T>(op: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      const now = Date.now();
      if (now - this.lastCacheWarning > 10_000) {
        this.lastCacheWarning = now;
        this.logger.warn({ op, error: err instanceof Error ? err.message : String(err) }, 'key cache unavailable');
      }
      return undefined;
    }
  }
}
