/**
 * Exact + semantic response cache with single-flight. The cache must never cause a request to
 * fail: every Redis, Qdrant and embedding error or timeout is logged (throttled) and treated as
 * a miss, and storing happens after the response.
 *
 * lookup():
 *   1. bypass rules (policy.ts)
 *   2. exact entry (Redis)
 *   3. single-flight lock on the exact key: the first request continues; the others poll the
 *      exact entry until it appears (hit), the lock disappears without one (holder failed:
 *      fall through to a normal call) or CACHE_LOCK_WAIT_MS passes (fall through)
 *   4. semantic search (Qdrant) with the tenant + namespace filter, the tenant's threshold, and
 *      the number/entity guard
 * complete(): stores a cacheable answer (exact + semantic) and releases the lock. Call it exactly
 * once for every lookup that was not a hit or a bypass, also when the request failed.
 */
import { randomUUID } from 'node:crypto';
import type { Logger } from '../logger.js';
import { sleep } from '../reliability/timeouts.js';
import type { ChatRequest } from '../validation/chatRequest.js';
import type { Embedder } from './embeddings.js';
import type { CacheEntry, ExactCache } from './exactCache.js';
import { factsMatch } from './guard.js';
import { bypassReason, cacheNamespace, embeddingText, exactKey, type BypassReason } from './policy.js';
import type { VectorStore } from './vectorStore.js';

export type CacheStatus = 'hit-exact' | 'hit-semantic' | 'miss' | 'bypass';

export interface CacheConfig {
  enabled: boolean;
  ttlSeconds: number;
  maxEntriesPerTenant: number;
  maxTemperature: number;
  defaultThreshold: number;
  contextMessages: number;
  lockTtlMs: number;
  lockWaitMs: number;
  embeddingTimeoutMs: number;
  /** Upper bound for one Redis or Qdrant cache operation; a slower one counts as a failure. */
  opTimeoutMs: number;
  /** How often waiters check for the holder's answer. */
  pollMs?: number;
}

export interface CacheLookup {
  status: CacheStatus;
  bypass?: BypassReason;
  entry?: CacheEntry;
  similarity?: number;
  /** True when the answer came from another request in flight (single-flight). */
  coalesced?: boolean;
  tenantId: string;
  hash?: string;
  namespace?: string;
  text?: string | null;
  vector?: number[] | null;
  /** Set when this request holds the single-flight lock. */
  lockToken?: string | null;
}

export interface LookupInput {
  tenantId: string;
  /** The tenant's own threshold, or null for the default. */
  threshold: number | null;
  modelId: string;
  request: ChatRequest;
  headers: Record<string, string | string[] | undefined>;
  signal: AbortSignal;
}

const WARNING_INTERVAL_MS = 10_000;

export class CacheService {
  private readonly lastWarning = new Map<string, number>();

  constructor(
    private readonly exact: ExactCache,
    private readonly vectors: VectorStore | null,
    private readonly embedder: Embedder | null,
    private readonly config: CacheConfig,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  get semanticEnabled(): boolean {
    return this.vectors !== null && this.embedder !== null;
  }

  async lookup(input: LookupInput): Promise<CacheLookup> {
    const { tenantId, request } = input;
    const bypass = bypassReason(request, input.headers, { enabled: this.config.enabled, maxTemperature: this.config.maxTemperature });
    if (bypass) return { status: 'bypass', bypass, tenantId };

    const hash = exactKey(tenantId, input.modelId, request);
    const found = await this.safe('redis', () => this.exact.get(tenantId, hash));
    if (found) return { status: 'hit-exact', entry: found, tenantId, hash };

    // Single-flight: only one of many identical concurrent requests goes on.
    const token = randomUUID();
    const locked = await this.safe('redis', () => this.exact.lock(tenantId, hash, token, this.config.lockTtlMs));
    if (locked === false) {
      const coalesced = await this.waitForHolder(tenantId, hash, input.signal);
      if (coalesced) return { status: 'hit-exact', entry: coalesced, coalesced: true, tenantId, hash };
    }
    const lockToken = locked === true ? token : null;

    const namespace = cacheNamespace(input.modelId, request);
    const text = this.semanticEnabled ? embeddingText(request, this.config.contextMessages) : null;
    let vector: number[] | null = null;
    if (text && this.embedder && this.vectors) {
      const embedder = this.embedder;
      vector =
        (await this.safe('embeddings', () => embedder.embed(text, AbortSignal.any([input.signal, AbortSignal.timeout(this.config.embeddingTimeoutMs)])))) ??
        null;
      const vectors = this.vectors;
      const hit = vector ? await this.safe('qdrant', () => vectors.search(tenantId, namespace, vector ?? [], this.now())) : null;
      const threshold = input.threshold ?? this.config.defaultThreshold;
      if (hit && hit.score >= threshold) {
        const guard = factsMatch(text, hit.text);
        if (guard.match) {
          // Copy it to the exact key so identical requests waiting on the lock find it.
          if (lockToken) await this.storeExact(tenantId, hash, hit.entry);
          await this.release(tenantId, hash, lockToken);
          return { status: 'hit-semantic', entry: hit.entry, similarity: hit.score, tenantId, hash };
        }
        this.logger.debug({ similarity: hit.score, reason: guard.reason }, 'semantic cache candidate rejected by the number/entity guard');
      }
    }
    return { status: 'miss', tenantId, hash, namespace, text, vector, lockToken };
  }

  /** Stores `entry` (if any) for a miss, then releases the lock. Never throws. */
  async complete(lookup: CacheLookup, entry: CacheEntry | null): Promise<void> {
    if (lookup.status !== 'miss' || !lookup.hash) return;
    const { tenantId, hash } = lookup;
    try {
      if (entry) {
        await this.storeExact(tenantId, hash, entry);
        const { vector, text, namespace } = lookup;
        const vectors = this.vectors;
        if (vectors && vector && text && namespace) {
          await this.safe('qdrant', () =>
            vectors.upsert({ hash, vector, tenantId, namespace, text, entry, expiresAt: this.now() + this.config.ttlSeconds * 1000 }),
          );
        }
      }
    } finally {
      await this.release(tenantId, hash, lookup.lockToken ?? null);
    }
  }

  /** Deletes all of a tenant's cached answers (admin). Errors are thrown: the admin must know. */
  async purge(tenantId: string): Promise<{ exactEntries: number }> {
    const exactEntries = await this.exact.purge(tenantId);
    if (this.vectors) await this.vectors.deleteTenant(tenantId);
    return { exactEntries };
  }

  private async storeExact(tenantId: string, hash: string, entry: CacheEntry): Promise<void> {
    const evicted = await this.safe('redis', () => this.exact.set(tenantId, hash, entry, this.config.ttlSeconds, this.config.maxEntriesPerTenant));
    const vectors = this.vectors;
    if (vectors && evicted && evicted.length > 0) await this.safe('qdrant', () => vectors.delete(evicted));
  }

  private async release(tenantId: string, hash: string, token: string | null): Promise<void> {
    if (token) await this.safe('redis', () => this.exact.unlock(tenantId, hash, token));
  }

  /** Waits for the lock holder's answer. null = give up and call the provider normally. */
  private async waitForHolder(tenantId: string, hash: string, signal: AbortSignal): Promise<CacheEntry | null> {
    const deadline = this.now() + this.config.lockWaitMs;
    const poll = this.config.pollMs ?? 50;
    while (this.now() < deadline) {
      try {
        await sleep(poll, signal);
      } catch {
        return null; // client gone
      }
      const entry = await this.safe('redis', () => this.exact.get(tenantId, hash));
      if (entry) return entry;
      // Lock gone without an answer: the holder failed or its answer was not cacheable.
      if ((await this.safe('redis', () => this.exact.isLocked(tenantId, hash))) !== true) return null;
    }
    return null;
  }

  /**
   * Runs a cache operation; on any error, or when a Redis / Qdrant call takes longer than
   * opTimeoutMs, logs a throttled warning and returns undefined. (Embedding calls are aborted by
   * their own EMBEDDING_TIMEOUT_MS signal.)
   */
  private async safe<T>(component: 'redis' | 'qdrant' | 'embeddings', run: () => Promise<T>): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (component === 'embeddings') return await run();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${component} cache operation timed out after ${this.config.opTimeoutMs}ms`)), this.config.opTimeoutMs);
      });
      return await Promise.race([run(), timeout]);
    } catch (err) {
      const now = Date.now();
      if (now - (this.lastWarning.get(component) ?? -Infinity) >= WARNING_INTERVAL_MS) {
        this.lastWarning.set(component, now);
        this.logger.warn({ component, error: err instanceof Error ? err.message : String(err) }, 'cache unavailable; serving without it (fail open)');
      }
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
