/**
 * Exact cache and single-flight locks in Redis. Every key carries the tenant id, on top of the
 * tenant being part of the hash itself.
 *
 *   tg:cache:{tenant}:e:<hash>     cached answer (JSON), TTL CACHE_TTL_SECONDS
 *   tg:cache:{tenant}:idx          sorted set of the tenant's hashes by insert time (max entries, purge)
 *   tg:cache:{tenant}:lock:<hash>  single-flight lock (random token), TTL CACHE_LOCK_TTL_MS
 */
import type { Redis } from 'ioredis';
import { z } from 'zod';

export const cacheEntrySchema = z.object({
  content: z.string(),
  /** Model string the provider returned (shown to the client). */
  model: z.string(),
  provider: z.string(),
  upstreamModel: z.string(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  createdAt: z.number(),
});
export type CacheEntry = z.infer<typeof cacheEntrySchema>;

export interface ExactCache {
  get(tenantId: string, hash: string): Promise<CacheEntry | null>;
  /** Stores an entry; returns hashes evicted to stay within `maxEntries`. */
  set(tenantId: string, hash: string, entry: CacheEntry, ttlSeconds: number, maxEntries: number): Promise<string[]>;
  /** Deletes every entry of the tenant; returns how many. */
  purge(tenantId: string): Promise<number>;
  /** True if the lock was taken. */
  lock(tenantId: string, hash: string, token: string, ttlMs: number): Promise<boolean>;
  /** Releases only a lock this token holds. */
  unlock(tenantId: string, hash: string, token: string): Promise<void>;
  isLocked(tenantId: string, hash: string): Promise<boolean>;
}

const k = {
  entry: (tenant: string, hash: string) => `tg:cache:{${tenant}}:e:${hash}`,
  index: (tenant: string) => `tg:cache:{${tenant}}:idx`,
  lock: (tenant: string, hash: string) => `tg:cache:{${tenant}}:lock:${hash}`,
  entryPrefix: (tenant: string) => `tg:cache:{${tenant}}:e:`,
};

function parse(raw: string | null): CacheEntry | null {
  if (raw === null) return null;
  try {
    const parsed = cacheEntrySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// KEYS: entry, index. ARGV: json, ttl s, hash, now ms, max entries, entry prefix.
// Drops index members older than the TTL, adds this one, evicts the oldest beyond max.
const SET = `
local now = tonumber(ARGV[4])
local ttl = tonumber(ARGV[2])
redis.call('SET', KEYS[1], ARGV[1], 'EX', ttl)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now - ttl * 1000)
redis.call('ZADD', KEYS[2], now, ARGV[3])
redis.call('EXPIRE', KEYS[2], ttl + 60)
local over = redis.call('ZCARD', KEYS[2]) - tonumber(ARGV[5])
local evicted = {}
if over > 0 then
  evicted = redis.call('ZPOPMIN', KEYS[2], over)
  local hashes = {}
  for i = 1, #evicted, 2 do
    redis.call('DEL', ARGV[6] .. evicted[i])
    table.insert(hashes, evicted[i])
  end
  return hashes
end
return {}`;

// KEYS: index. ARGV: entry prefix.
const PURGE = `
local hashes = redis.call('ZRANGE', KEYS[1], 0, -1)
for _, h in ipairs(hashes) do redis.call('DEL', ARGV[1] .. h) end
redis.call('DEL', KEYS[1])
return #hashes`;

const UNLOCK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

export class RedisExactCache implements ExactCache {
  constructor(
    private readonly redis: Redis,
    private readonly now: () => number = Date.now,
  ) {}

  async get(tenantId: string, hash: string): Promise<CacheEntry | null> {
    return parse(await this.redis.get(k.entry(tenantId, hash)));
  }

  async set(tenantId: string, hash: string, entry: CacheEntry, ttlSeconds: number, maxEntries: number): Promise<string[]> {
    const evicted = (await this.redis.eval(
      SET,
      2,
      k.entry(tenantId, hash),
      k.index(tenantId),
      JSON.stringify(entry),
      ttlSeconds,
      hash,
      this.now(),
      maxEntries,
      k.entryPrefix(tenantId),
    )) as string[];
    return evicted;
  }

  async purge(tenantId: string): Promise<number> {
    return Number(await this.redis.eval(PURGE, 1, k.index(tenantId), k.entryPrefix(tenantId)));
  }

  async lock(tenantId: string, hash: string, token: string, ttlMs: number): Promise<boolean> {
    return (await this.redis.set(k.lock(tenantId, hash), token, 'PX', ttlMs, 'NX')) === 'OK';
  }

  async unlock(tenantId: string, hash: string, token: string): Promise<void> {
    await this.redis.eval(UNLOCK, 1, k.lock(tenantId, hash), token);
  }

  async isLocked(tenantId: string, hash: string): Promise<boolean> {
    return (await this.redis.exists(k.lock(tenantId, hash))) === 1;
  }
}

/** Same behavior in memory (fast tests). `failing` simulates Redis being down, `hanging` a stuck Redis. */
export class MemoryExactCache implements ExactCache {
  private readonly entries = new Map<string, { entry: CacheEntry; until: number }>();
  private readonly index = new Map<string, Map<string, number>>();
  private readonly locks = new Map<string, { token: string; until: number }>();
  failing = false;
  /** Simulates a Redis that accepts commands but never answers. */
  hanging = false;

  constructor(private readonly now: () => number = Date.now) {}

  private async check(): Promise<void> {
    if (this.hanging) await new Promise<never>(() => {});
    if (this.failing) throw new Error('Connection is closed (memory cache failing)');
  }

  async get(tenantId: string, hash: string): Promise<CacheEntry | null> {
    await this.check();
    const item = this.entries.get(k.entry(tenantId, hash));
    return item && item.until > this.now() ? { ...item.entry } : null;
  }

  async set(tenantId: string, hash: string, entry: CacheEntry, ttlSeconds: number, maxEntries: number): Promise<string[]> {
    await this.check();
    const now = this.now();
    this.entries.set(k.entry(tenantId, hash), { entry: { ...entry }, until: now + ttlSeconds * 1000 });
    const index = this.index.get(tenantId) ?? new Map<string, number>();
    for (const [h, at] of index) if (at < now - ttlSeconds * 1000) index.delete(h);
    index.delete(hash);
    index.set(hash, now);
    this.index.set(tenantId, index);
    const evicted: string[] = [];
    const byAge = [...index.entries()].sort((a, b) => a[1] - b[1]);
    while (byAge.length > maxEntries) {
      const [h] = byAge.shift() ?? [];
      if (h === undefined) break;
      index.delete(h);
      this.entries.delete(k.entry(tenantId, h));
      evicted.push(h);
    }
    return evicted;
  }

  async purge(tenantId: string): Promise<number> {
    await this.check();
    const index = this.index.get(tenantId) ?? new Map<string, number>();
    for (const h of index.keys()) this.entries.delete(k.entry(tenantId, h));
    this.index.delete(tenantId);
    return index.size;
  }

  async lock(tenantId: string, hash: string, token: string, ttlMs: number): Promise<boolean> {
    await this.check();
    const key = k.lock(tenantId, hash);
    const held = this.locks.get(key);
    if (held && held.until > this.now()) return false;
    this.locks.set(key, { token, until: this.now() + ttlMs });
    return true;
  }

  async unlock(tenantId: string, hash: string, token: string): Promise<void> {
    await this.check();
    const key = k.lock(tenantId, hash);
    if (this.locks.get(key)?.token === token) this.locks.delete(key);
  }

  async isLocked(tenantId: string, hash: string): Promise<boolean> {
    await this.check();
    const held = this.locks.get(k.lock(tenantId, hash));
    return held !== undefined && held.until > this.now();
  }
}
