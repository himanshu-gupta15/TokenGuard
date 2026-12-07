/**
 * Vector store for the semantic cache, behind an interface so pgvector can replace Qdrant.
 *
 * Tenant isolation: search() always filters on tenant_id AND namespace, and the filter is built
 * here, not by callers, so no code path can search across tenants.
 *
 * Qdrant: one collection per embedding size (`<QDRANT_COLLECTION>_<dims>`), so switching the
 * embedding model never mixes vectors of different models. Created on first use, with payload
 * indexes on tenant_id, namespace and expires_at.
 */
import type { CacheEntry } from './exactCache.js';

export interface CachePoint {
  /** The exact-cache hash of the request (already includes the tenant). */
  hash: string;
  vector: number[];
  tenantId: string;
  namespace: string;
  /** The embedded text, compared by the number/entity guard. */
  text: string;
  entry: CacheEntry;
  expiresAt: number;
}

export interface SearchHit {
  hash: string;
  score: number;
  text: string;
  entry: CacheEntry;
}

export interface VectorStore {
  /** Best match among the tenant's unexpired points in this namespace, or null. */
  search(tenantId: string, namespace: string, vector: number[], now: number): Promise<SearchHit | null>;
  upsert(point: CachePoint): Promise<void>;
  delete(hashes: string[]): Promise<void>;
  deleteTenant(tenantId: string): Promise<void>;
}

/** Qdrant point ids must be UUIDs or integers: the first 128 bits of the hash, as a UUID. */
export function pointId(hash: string): string {
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
};

export interface QdrantOptions {
  url: string;
  apiKey?: string;
  collection: string;
  timeoutMs: number;
}

interface QdrantPayload {
  tenant_id: string;
  namespace: string;
  text: string;
  hash: string;
  entry: CacheEntry;
  expires_at: number;
}

export class QdrantVectorStore implements VectorStore {
  private readonly ready = new Map<number, Promise<void>>();

  constructor(private readonly options: QdrantOptions) {}

  private name(dims: number): string {
    return `${this.options.collection}_${dims}`;
  }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey) headers['api-key'] = this.options.apiKey;
    const res = await fetch(new URL(path, this.options.url), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new QdrantError(res.status, `qdrant ${method} ${path.split('?')[0]} returned ${res.status}`);
    return text ? (JSON.parse(text) as unknown) : null;
  }

  private ensure(dims: number): Promise<void> {
    let ready = this.ready.get(dims);
    if (!ready) {
      ready = this.create(dims).catch((err: unknown) => {
        this.ready.delete(dims);
        throw err;
      });
      this.ready.set(dims, ready);
    }
    return ready;
  }

  private async create(dims: number): Promise<void> {
    const name = this.name(dims);
    try {
      await this.call('GET', `/collections/${name}`);
      return;
    } catch (err) {
      if (!(err instanceof QdrantError) || err.status !== 404) throw err;
    }
    try {
      await this.call('PUT', `/collections/${name}`, { vectors: { size: dims, distance: 'Cosine' } });
    } catch (err) {
      // Another instance may have created it first; anything else is a real error.
      await this.call('GET', `/collections/${name}`).catch(() => {
        throw err;
      });
    }
    for (const [field, schema] of [
      ['tenant_id', 'keyword'],
      ['namespace', 'keyword'],
      ['expires_at', 'integer'],
    ] as const) {
      await this.call('PUT', `/collections/${name}/index?wait=true`, { field_name: field, field_schema: schema });
    }
  }

  /** Our collections that exist (any embedding size). */
  private async collections(): Promise<string[]> {
    const body = (await this.call('GET', '/collections')) as { result?: { collections?: { name: string }[] } };
    const prefix = `${this.options.collection}_`;
    return (body.result?.collections ?? []).map((c) => c.name).filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)));
  }

  async search(tenantId: string, namespace: string, vector: number[], now: number): Promise<SearchHit | null> {
    await this.ensure(vector.length);
    const body = (await this.call('POST', `/collections/${this.name(vector.length)}/points/search`, {
      vector,
      limit: 1,
      with_payload: true,
      filter: {
        must: [
          { key: 'tenant_id', match: { value: tenantId } },
          { key: 'namespace', match: { value: namespace } },
          { key: 'expires_at', range: { gt: now } },
        ],
      },
    })) as { result?: { score: number; payload?: QdrantPayload }[] };
    const best = body.result?.[0];
    const payload = best?.payload;
    // Defense in depth: never return another tenant's point, whatever the store answered.
    if (!best || !payload || payload.tenant_id !== tenantId || payload.namespace !== namespace) return null;
    return { hash: payload.hash, score: best.score, text: payload.text, entry: payload.entry };
  }

  async upsert(point: CachePoint): Promise<void> {
    await this.ensure(point.vector.length);
    const payload: QdrantPayload = {
      tenant_id: point.tenantId,
      namespace: point.namespace,
      text: point.text,
      hash: point.hash,
      entry: point.entry,
      expires_at: point.expiresAt,
    };
    await this.call('PUT', `/collections/${this.name(point.vector.length)}/points?wait=true`, {
      points: [{ id: pointId(point.hash), vector: point.vector, payload }],
    });
  }

  async delete(hashes: string[]): Promise<void> {
    if (hashes.length === 0) return;
    for (const name of await this.collections()) {
      await this.call('POST', `/collections/${name}/points/delete?wait=true`, { points: hashes.map(pointId) });
    }
  }

  async deleteTenant(tenantId: string): Promise<void> {
    for (const name of await this.collections()) {
      await this.call('POST', `/collections/${name}/points/delete?wait=true`, { filter: { must: [{ key: 'tenant_id', match: { value: tenantId } }] } });
    }
  }
}

export class QdrantError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'QdrantError';
  }
}

/** Brute-force cosine search in memory (fast tests). `failing` simulates Qdrant being down. */
export class MemoryVectorStore implements VectorStore {
  readonly points = new Map<string, CachePoint>();
  failing = false;
  /** Simulates a Qdrant that accepts requests but never answers. */
  hanging = false;
  searches = 0;

  private async check(): Promise<void> {
    if (this.hanging) await new Promise<never>(() => {});
    if (this.failing) throw new Error('connect ECONNREFUSED (memory vector store failing)');
  }

  async search(tenantId: string, namespace: string, vector: number[], now: number): Promise<SearchHit | null> {
    this.searches++;
    await this.check();
    let best: SearchHit | null = null;
    for (const p of this.points.values()) {
      if (p.tenantId !== tenantId || p.namespace !== namespace || p.expiresAt <= now || p.vector.length !== vector.length) continue;
      const score = cosine(vector, p.vector);
      if (!best || score > best.score) best = { hash: p.hash, score, text: p.text, entry: p.entry };
    }
    return best;
  }

  async upsert(point: CachePoint): Promise<void> {
    await this.check();
    this.points.set(point.hash, point);
  }

  async delete(hashes: string[]): Promise<void> {
    await this.check();
    for (const h of hashes) this.points.delete(h);
  }

  async deleteTenant(tenantId: string): Promise<void> {
    await this.check();
    for (const [h, p] of this.points) if (p.tenantId === tenantId) this.points.delete(h);
  }
}
