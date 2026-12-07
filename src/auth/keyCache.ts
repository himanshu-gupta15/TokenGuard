/**
 * Cache of API-key lookups, so Postgres is not hit on every request.
 *
 * - Positive entries (TTL KEY_CACHE_TTL_SECONDS) hold a snapshot of the key and its tenant status,
 *   including expiresAt, which the authenticator checks on every request.
 * - "Not found" entries (TTL KEY_NEGATIVE_CACHE_TTL_SECONDS) stop random invalid keys from
 *   flooding Postgres.
 * - Each tenant has a set of its cached key hashes, so disabling a tenant drops all of them.
 * - Invalidation also leaves a short "block" marker. A request that read Postgres just before a
 *   revoke/disable cannot write its stale result back afterwards: writes are refused while the
 *   marker exists. Without it, a revoked key could stay usable for a full TTL.
 */
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { PLAN_IDS } from '../billing/plans.js';

export const cachedKeySchema = z.object({
  keyId: z.string(),
  tenantId: z.string(),
  prefix: z.string(),
  keyHash: z.string(),
  allowedModels: z.array(z.string()),
  /** Epoch ms, or null for keys that never expire. */
  expiresAt: z.number().nullable(),
  revoked: z.boolean(),
  tenantDisabled: z.boolean(),
  // Limits travel with the cached key, so admission needs no database read. Entries written by
  // an older version lack these fields, fail validation and are treated as a miss.
  rpmLimit: z.number().nullable(),
  tpmLimit: z.number().nullable(),
  keyBudgetUsd: z.number().nullable(),
  tenantBudgetUsd: z.number().nullable(),
  tenantCacheThreshold: z.number().nullable(),
  tenantPiiEnabled: z.boolean().nullable(),
  tenantPiiDetectors: z.array(z.string()),
  tenantPlan: z.enum(PLAN_IDS),
});
export type CachedKey = z.infer<typeof cachedKeySchema>;

export type CacheLookup = { kind: 'hit'; entry: CachedKey } | { kind: 'not_found' } | { kind: 'miss' };

export interface KeyCache {
  get(keyHash: string): Promise<CacheLookup>;
  /** Returns false if the write was refused because the key or tenant was just invalidated. */
  set(entry: CachedKey): Promise<boolean>;
  setNotFound(keyHash: string): Promise<void>;
  invalidateKey(keyHash: string, tenantId: string): Promise<void>;
  /** Returns how many cached keys were dropped. */
  invalidateTenant(tenantId: string): Promise<number>;
}

export interface KeyCacheTtls {
  positiveSeconds: number;
  negativeSeconds: number;
  /** How long writes stay blocked after an invalidation. Must exceed any Postgres lookup time. */
  blockSeconds: number;
}

export const DEFAULT_BLOCK_SECONDS = 30;
const NOT_FOUND = 'nf';

const k = {
  entry: (hash: string) => `tg:auth:key:${hash}`,
  tenantKeys: (tenantId: string) => `tg:auth:tenant-keys:${tenantId}`,
  blockKey: (hash: string) => `tg:auth:block:key:${hash}`,
  blockTenant: (tenantId: string) => `tg:auth:block:tenant:${tenantId}`,
};

// KEYS: entry, tenant set, key block, tenant block. ARGV: json, ttl, hash.
const SET_SCRIPT = `
if redis.call('EXISTS', KEYS[3]) == 1 or redis.call('EXISTS', KEYS[4]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SADD', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]) + 1)
return 1`;

// KEYS: tenant set, tenant block. ARGV: entry key prefix, block ttl.
const INVALIDATE_TENANT_SCRIPT = `
redis.call('SET', KEYS[2], '1', 'EX', ARGV[2])
local hashes = redis.call('SMEMBERS', KEYS[1])
for _, h in ipairs(hashes) do redis.call('DEL', ARGV[1] .. h) end
redis.call('DEL', KEYS[1])
return #hashes`;

/**
 * Redis implementation. The scripts touch keys they build from set members, which assumes a
 * single Redis node or Sentinel (not Cluster); see DECISIONS.md.
 */
export class RedisKeyCache implements KeyCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttl: KeyCacheTtls,
  ) {}

  async get(keyHash: string): Promise<CacheLookup> {
    const raw = await this.redis.get(k.entry(keyHash));
    if (raw === null) return { kind: 'miss' };
    if (raw === NOT_FOUND) return { kind: 'not_found' };
    try {
      const parsed = cachedKeySchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.keyHash === keyHash) return { kind: 'hit', entry: parsed.data };
    } catch {
      // fall through: a corrupt entry is treated as a miss
    }
    return { kind: 'miss' };
  }

  async set(entry: CachedKey): Promise<boolean> {
    const result = await this.redis.eval(
      SET_SCRIPT,
      4,
      k.entry(entry.keyHash),
      k.tenantKeys(entry.tenantId),
      k.blockKey(entry.keyHash),
      k.blockTenant(entry.tenantId),
      JSON.stringify(entry),
      this.ttl.positiveSeconds,
      entry.keyHash,
    );
    return result === 1;
  }

  async setNotFound(keyHash: string): Promise<void> {
    // NX: never overwrite a real entry with "not found".
    await this.redis.set(k.entry(keyHash), NOT_FOUND, 'EX', this.ttl.negativeSeconds, 'NX');
  }

  async invalidateKey(keyHash: string, tenantId: string): Promise<void> {
    await this.redis
      .multi()
      .set(k.blockKey(keyHash), '1', 'EX', this.ttl.blockSeconds)
      .del(k.entry(keyHash))
      .srem(k.tenantKeys(tenantId), keyHash)
      .exec();
  }

  async invalidateTenant(tenantId: string): Promise<number> {
    const dropped = await this.redis.eval(
      INVALIDATE_TENANT_SCRIPT,
      2,
      k.tenantKeys(tenantId),
      k.blockTenant(tenantId),
      k.entry(''),
      this.ttl.blockSeconds,
    );
    return Number(dropped);
  }
}

/** Same behavior in process memory, with an injectable clock. Used by the fast test suite. */
export class MemoryKeyCache implements KeyCache {
  private readonly entries = new Map<string, { value: CachedKey | typeof NOT_FOUND; until: number }>();
  private readonly tenantKeys = new Map<string, Set<string>>();
  private readonly blocks = new Map<string, number>();
  /** When true, every call rejects like an unreachable Redis. */
  failing = false;

  constructor(
    private readonly ttl: KeyCacheTtls,
    private readonly now: () => number = Date.now,
  ) {}

  private check(): void {
    if (this.failing) throw new Error('Stream isn\'t writeable (memory cache failing)');
  }

  private blocked(name: string): boolean {
    const until = this.blocks.get(name);
    return until !== undefined && until > this.now();
  }

  async get(keyHash: string): Promise<CacheLookup> {
    this.check();
    const item = this.entries.get(keyHash);
    if (!item || item.until <= this.now()) return { kind: 'miss' };
    return item.value === NOT_FOUND ? { kind: 'not_found' } : { kind: 'hit', entry: { ...item.value } };
  }

  async set(entry: CachedKey): Promise<boolean> {
    this.check();
    if (this.blocked(`key:${entry.keyHash}`) || this.blocked(`tenant:${entry.tenantId}`)) return false;
    this.entries.set(entry.keyHash, { value: { ...entry }, until: this.now() + this.ttl.positiveSeconds * 1000 });
    const set = this.tenantKeys.get(entry.tenantId) ?? new Set<string>();
    set.add(entry.keyHash);
    this.tenantKeys.set(entry.tenantId, set);
    return true;
  }

  async setNotFound(keyHash: string): Promise<void> {
    this.check();
    const current = this.entries.get(keyHash);
    if (current && current.until > this.now()) return;
    this.entries.set(keyHash, { value: NOT_FOUND, until: this.now() + this.ttl.negativeSeconds * 1000 });
  }

  async invalidateKey(keyHash: string, tenantId: string): Promise<void> {
    this.check();
    this.blocks.set(`key:${keyHash}`, this.now() + this.ttl.blockSeconds * 1000);
    this.entries.delete(keyHash);
    this.tenantKeys.get(tenantId)?.delete(keyHash);
  }

  async invalidateTenant(tenantId: string): Promise<number> {
    this.check();
    this.blocks.set(`tenant:${tenantId}`, this.now() + this.ttl.blockSeconds * 1000);
    const hashes = this.tenantKeys.get(tenantId) ?? new Set<string>();
    for (const hash of hashes) this.entries.delete(hash);
    this.tenantKeys.delete(tenantId);
    return hashes.size;
  }
}
