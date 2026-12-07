/**
 * Cache backend behavior: exact cache + locks (Redis or memory) and vector store (Qdrant or
 * memory). Run with memory backends (npm test) and real Redis + Qdrant (npm run test:db).
 */
import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CacheEntry, ExactCache } from '../../src/cache/exactCache.js';
import type { CachePoint, VectorStore } from '../../src/cache/vectorStore.js';

export interface CacheHarness {
  exact: ExactCache;
  vectors: VectorStore;
  /** Moves time forward (fake clock) or waits (real Redis TTLs). */
  advance: (ms: number) => Promise<void>;
  now: () => number;
}

export const entry = (content: string, overrides: Partial<CacheEntry> = {}): CacheEntry => ({
  content,
  model: 'm-up',
  provider: 'mock',
  upstreamModel: 'm-up',
  promptTokens: 10,
  completionTokens: 5,
  createdAt: Date.now(),
  ...overrides,
});

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** Unit vector pointing mostly along axis `i` (8 dims). */
const vec = (i: number, wobble = 0) => {
  const v = Array.from({ length: 8 }, (_, j): number => (j === i ? 1 : 0));
  v[(i + 1) % 8] = wobble;
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

export function defineCacheContract(name: string, setup: () => Promise<CacheHarness>) {
  describe(`cache backends contract (${name})`, () => {
    let h: CacheHarness;
    let tenantA: string;
    let tenantB: string;
    beforeEach(async () => {
      h = await setup();
      tenantA = randomUUID();
      tenantB = randomUUID();
    });

    describe('exact cache', () => {
      it('stores and returns an entry for its tenant only', async () => {
        const key = hash('q1');
        await h.exact.set(tenantA, key, entry('answer A'), 60, 100);
        expect((await h.exact.get(tenantA, key))?.content).toBe('answer A');
        expect(await h.exact.get(tenantB, key)).toBeNull();
      });

      it('expires entries after their TTL', async () => {
        const key = hash('ttl');
        await h.exact.set(tenantA, key, entry('short-lived'), 1, 100);
        await h.advance(1100);
        expect(await h.exact.get(tenantA, key)).toBeNull();
      });

      it('evicts the oldest entries beyond the per-tenant maximum, and never touches other tenants', async () => {
        await h.exact.set(tenantB, hash('b'), entry('B'), 60, 2);
        const evicted: string[] = [];
        for (const q of ['1', '2', '3']) {
          evicted.push(...(await h.exact.set(tenantA, hash(q), entry(q), 60, 2)));
          await h.advance(5);
        }
        expect(evicted).toEqual([hash('1')]);
        expect(await h.exact.get(tenantA, hash('1'))).toBeNull();
        expect((await h.exact.get(tenantA, hash('3')))?.content).toBe('3');
        expect((await h.exact.get(tenantB, hash('b')))?.content).toBe('B');
      });

      it('purges one tenant', async () => {
        await h.exact.set(tenantA, hash('1'), entry('1'), 60, 100);
        await h.exact.set(tenantA, hash('2'), entry('2'), 60, 100);
        await h.exact.set(tenantB, hash('1'), entry('B'), 60, 100);
        expect(await h.exact.purge(tenantA)).toBe(2);
        expect(await h.exact.get(tenantA, hash('1'))).toBeNull();
        expect((await h.exact.get(tenantB, hash('1')))?.content).toBe('B');
      });

      it('lock: one holder at a time; only the holder can release it; it expires', async () => {
        const key = hash('lock');
        expect(await h.exact.lock(tenantA, key, 't1', 500)).toBe(true);
        expect(await h.exact.lock(tenantA, key, 't2', 500)).toBe(false);
        expect(await h.exact.lock(tenantB, key, 't3', 500)).toBe(true);
        await h.exact.unlock(tenantA, key, 't2');
        expect(await h.exact.isLocked(tenantA, key)).toBe(true);
        await h.exact.unlock(tenantA, key, 't1');
        expect(await h.exact.isLocked(tenantA, key)).toBe(false);
        expect(await h.exact.lock(tenantA, key, 't4', 200)).toBe(true);
        await h.advance(300);
        expect(await h.exact.isLocked(tenantA, key)).toBe(false);
      });

      it('lock is single-flight under concurrency: exactly one of 50 wins', async () => {
        const key = hash('race');
        const results = await Promise.all(Array.from({ length: 50 }, (_, i) => h.exact.lock(tenantA, key, `t${i}`, 5000)));
        expect(results.filter(Boolean)).toHaveLength(1);
      });
    });

    describe('vector store', () => {
      const point = (tenantId: string, q: string, vector: number[], overrides: Partial<CachePoint> = {}): CachePoint => ({
        hash: hash(`${tenantId}:${q}`),
        vector,
        tenantId,
        namespace: 'ns1',
        text: q,
        entry: entry(`answer to ${q}`),
        expiresAt: h.now() + 60_000,
        ...overrides,
      });

      it("finds the closest point, but never another tenant's, even with an identical vector", async () => {
        await h.vectors.upsert(point(tenantB, 'secret question', vec(0)));
        expect(await h.vectors.search(tenantA, 'ns1', vec(0), h.now())).toBeNull();
        await h.vectors.upsert(point(tenantA, 'my question', vec(0, 0.2)));
        const hit = await h.vectors.search(tenantA, 'ns1', vec(0), h.now());
        expect(hit?.entry.content).toBe('answer to my question');
        expect(hit?.text).toBe('my question');
        expect(hit?.score).toBeGreaterThan(0.95);
        expect(hit?.score).toBeLessThan(1);
      });

      it('only searches the same namespace and unexpired points', async () => {
        await h.vectors.upsert(point(tenantA, 'other ns', vec(1), { namespace: 'ns2' }));
        await h.vectors.upsert(point(tenantA, 'expired', vec(2), { expiresAt: h.now() - 1 }));
        expect(await h.vectors.search(tenantA, 'ns1', vec(1), h.now())).toBeNull();
        expect((await h.vectors.search(tenantA, 'ns1', vec(2), h.now()))?.text).not.toBe('expired');
      });

      it('deletes by hash and by tenant', async () => {
        const a = point(tenantA, 'a', vec(3));
        await h.vectors.upsert(a);
        await h.vectors.upsert(point(tenantB, 'b', vec(3)));
        await h.vectors.delete([a.hash]);
        expect(await h.vectors.search(tenantA, 'ns1', vec(3), h.now())).toBeNull();
        await h.vectors.upsert(point(tenantA, 'a2', vec(4)));
        await h.vectors.deleteTenant(tenantA);
        expect(await h.vectors.search(tenantA, 'ns1', vec(4), h.now())).toBeNull();
        expect((await h.vectors.search(tenantB, 'ns1', vec(3), h.now()))?.text).toBe('b');
      });
    });
  });
}
