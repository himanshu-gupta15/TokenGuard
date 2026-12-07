/**
 * Sliding-window rate limits per API key: requests per window and tokens per window.
 *
 * Redis layout per key (the {keyId} hash tag keeps the three keys in one Cluster slot):
 *   tg:rl:{keyId}:z  sorted set, member = unique request member, score = time (ms)
 *   tg:rl:{keyId}:h  hash, member -> tokens reserved for it
 *   tg:rl:{keyId}:t  running total of the tokens in the window
 *
 * acquire() expires old entries, checks both limits and records the request in one Lua script,
 * so concurrent requests can never overshoot. Time comes from the Redis server (TIME), so
 * gateway instances with skewed clocks share one window.
 *
 * reconcile() replaces a request's reserved tokens with the actual count after the call
 * (0 releases them). A request whose entry already left the window is not adjusted.
 */
import type { Redis } from 'ioredis';

export interface RateLimits {
  rpm: number;
  tpm: number;
  windowMs: number;
}

export type RateRejection = 'requests' | 'tokens' | 'too_large';

export interface RateDecision {
  allowed: boolean;
  rejection: RateRejection | null;
  limitRequests: number;
  remainingRequests: number;
  limitTokens: number;
  remainingTokens: number;
  /** When a rejected request could succeed (0 when allowed). */
  retryAfterMs: number;
}

export interface RateLimiter {
  acquire(keyId: string, member: string, tokens: number, limits: RateLimits): Promise<RateDecision>;
  reconcile(keyId: string, member: string, tokens: number): Promise<void>;
}

const keys = (keyId: string) => [`tg:rl:{${keyId}}:z`, `tg:rl:{${keyId}}:h`, `tg:rl:{${keyId}}:t`];

// KEYS: zset, hash, total. ARGV: window ms, member, tokens, rpm, tpm.
// Returns {allowed, rejection (0 none, 1 requests, 2 tokens, 3 too large), count, used, retryAfterMs}.
const ACQUIRE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local window = tonumber(ARGV[1])
local tokens = tonumber(ARGV[3])
local rpm = tonumber(ARGV[4])
local tpm = tonumber(ARGV[5])
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now - window)
if #expired > 0 then
  local freed = 0
  for _, m in ipairs(expired) do
    freed = freed + tonumber(redis.call('HGET', KEYS[2], m) or '0')
    redis.call('HDEL', KEYS[2], m)
  end
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
  redis.call('DECRBY', KEYS[3], freed)
end
local count = redis.call('ZCARD', KEYS[1])
local used = tonumber(redis.call('GET', KEYS[3]) or '0')
if count == 0 or used < 0 then
  used = 0
  redis.call('SET', KEYS[3], 0)
end
if tokens > tpm then return {0, 3, count, used, window} end
if count + 1 > rpm then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  return {0, 1, count, used, tonumber(oldest[2]) + window - now}
end
if used + tokens > tpm then
  local need = used + tokens - tpm
  local entries = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
  local freed = 0
  local wait = window
  for i = 1, #entries, 2 do
    freed = freed + tonumber(redis.call('HGET', KEYS[2], entries[i]) or '0')
    if freed >= need then
      wait = tonumber(entries[i + 1]) + window - now
      break
    end
  end
  return {0, 2, count, used, wait}
end
redis.call('ZADD', KEYS[1], now, ARGV[2])
redis.call('HSET', KEYS[2], ARGV[2], tokens)
redis.call('INCRBY', KEYS[3], tokens)
for i = 1, 3 do redis.call('PEXPIRE', KEYS[i], window + 1000) end
return {1, 0, count + 1, used + tokens, 0}`;

// KEYS: zset, hash, total. ARGV: member, tokens.
const RECONCILE = `
local old = redis.call('HGET', KEYS[2], ARGV[1])
if not old then return 0 end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('INCRBY', KEYS[3], tonumber(ARGV[2]) - tonumber(old))
return 1`;

const REJECTIONS: (RateRejection | null)[] = [null, 'requests', 'tokens', 'too_large'];

function decision(limits: RateLimits, allowed: boolean, code: number, count: number, used: number, retryAfterMs: number): RateDecision {
  return {
    allowed,
    rejection: REJECTIONS[code] ?? null,
    limitRequests: limits.rpm,
    remainingRequests: Math.max(0, limits.rpm - count),
    limitTokens: limits.tpm,
    remainingTokens: Math.max(0, limits.tpm - used),
    retryAfterMs: Math.max(0, retryAfterMs),
  };
}

export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async acquire(keyId: string, member: string, tokens: number, limits: RateLimits): Promise<RateDecision> {
    const raw = (await this.redis.eval(ACQUIRE, 3, ...keys(keyId), limits.windowMs, member, Math.ceil(tokens), limits.rpm, limits.tpm)) as number[];
    const [allowed = 0, code = 0, count = 0, used = 0, retry = 0] = raw.map(Number);
    return decision(limits, allowed === 1, code, count, used, retry);
  }

  async reconcile(keyId: string, member: string, tokens: number): Promise<void> {
    await this.redis.eval(RECONCILE, 3, ...keys(keyId), member, Math.ceil(tokens));
  }
}

/** The same algorithm in process memory, with an injectable clock (fast test suite). */
export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { member: string; at: number; tokens: number }[]>();
  /** When true, every call rejects like an unreachable Redis. */
  failing = false;

  constructor(private readonly now: () => number = Date.now) {}

  async acquire(keyId: string, member: string, tokens: number, limits: RateLimits): Promise<RateDecision> {
    if (this.failing) throw new Error('Connection is closed (memory rate limiter failing)');
    const now = this.now();
    const entries = (this.windows.get(keyId) ?? []).filter((e) => e.at > now - limits.windowMs);
    this.windows.set(keyId, entries);
    const used = entries.reduce((sum, e) => sum + e.tokens, 0);
    const need = Math.ceil(tokens);
    if (need > limits.tpm) return decision(limits, false, 3, entries.length, used, limits.windowMs);
    if (entries.length + 1 > limits.rpm) {
      return decision(limits, false, 1, entries.length, used, (entries[0]?.at ?? now) + limits.windowMs - now);
    }
    if (used + need > limits.tpm) {
      let freed = 0;
      let wait = limits.windowMs;
      for (const e of entries) {
        freed += e.tokens;
        if (freed >= used + need - limits.tpm) {
          wait = e.at + limits.windowMs - now;
          break;
        }
      }
      return decision(limits, false, 2, entries.length, used, wait);
    }
    entries.push({ member, at: now, tokens: need });
    return decision(limits, true, 0, entries.length, used + need, 0);
  }

  async reconcile(keyId: string, member: string, tokens: number): Promise<void> {
    if (this.failing) throw new Error('Connection is closed (memory rate limiter failing)');
    const entry = this.windows.get(keyId)?.find((e) => e.member === member);
    if (entry) entry.tokens = Math.ceil(tokens);
  }
}
