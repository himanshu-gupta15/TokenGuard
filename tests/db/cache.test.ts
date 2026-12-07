/**
 * Phase 4 against real Redis and Qdrant: the cache backends contract, then the gateway end to end
 * (exact + semantic hits, tenant isolation, single-flight, purge, fail-open on a dead Qdrant).
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RedisExactCache } from '../../src/cache/exactCache.js';
import { QdrantVectorStore } from '../../src/cache/vectorStore.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { defineCacheContract } from '../contract/cache.contract.js';
import { ADMIN_TOKEN, buildGateway, type TestGateway } from '../helpers/gateway.js';
import { TEST_QDRANT_COLLECTION } from './env.js';
import { qdrantUrl, redis, resetDatabases } from './helpers.js';

const qdrant = (url = qdrantUrl) => new QdrantVectorStore({ url, collection: TEST_QDRANT_COLLECTION, timeoutMs: 2000 });

defineCacheContract('redis + qdrant', async () => {
  await resetDatabases();
  return {
    exact: new RedisExactCache(redis),
    vectors: qdrant(),
    advance: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  };
});

describe('gateway with the Redis + Qdrant cache', () => {
  let mock: RunningMock;
  let gw: TestGateway;
  beforeAll(async () => {
    mock = await startMockProvider();
  });
  afterAll(async () => {
    await mock.close();
  });
  beforeEach(async () => {
    await resetDatabases();
    mock.reset();
    gw = await buildGateway({ mockUrl: mock.url, env: { EMBEDDING_PROVIDER: 'mock' }, cache: { exact: new RedisExactCache(redis), vectors: qdrant() } });
  });

  const ask = (content: string, key = gw.apiKey, mockOptions: Record<string, unknown> = { content: 'cached answer' }) =>
    request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${key}`)
      .send({ model: 'mock-small', messages: [{ role: 'user', content }], mock: mockOptions });
  const providerCalls = () => mock.requests.filter((r) => r.path.endsWith('/chat/completions')).length;
  /** Points stored in the test collection (mock embeddings have 64 dims). */
  const qdrantPoints = async (): Promise<number> => {
    const res = await fetch(new URL(`/collections/${TEST_QDRANT_COLLECTION}_64/points/count`, qdrantUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ exact: true }),
    });
    if (!res.ok) return 0;
    return ((await res.json()) as { result: { count: number } }).result.count;
  };
  /** Storing happens just after the response: wait for the entry in Redis (and Qdrant, if expected). */
  const stored = async (points = 1, tenantId = gw.tenantId) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if ((await redis.zcard(`tg:cache:{${tenantId}}:idx`)) > 0 && (points === 0 || (await qdrantPoints()) >= points)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('cache entry was never stored');
  };

  it('exact hit, then a semantic hit for a paraphrase, then a guard miss for a different number', async () => {
    expect((await ask('What is the capital of France?')).headers['x-tokenguard-cache']).toBe('miss');
    await stored();
    const again = await ask('What is the capital of France?');
    expect(again.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(again.body.choices[0].message.content).toBe('cached answer');
    const paraphrase = await ask('what is the capital of France');
    expect(paraphrase.headers['x-tokenguard-cache']).toBe('hit-semantic');
    expect(Number(paraphrase.headers['x-tokenguard-cache-similarity'])).toBeGreaterThanOrEqual(0.95);
    expect(providerCalls()).toBe(1);

    await ask('What is 15% of 200?');
    await stored(2);
    expect((await ask('What is 15% of 300?')).headers['x-tokenguard-cache']).toBe('miss');
  });

  it("tenant isolation: tenant B never gets tenant A's answer, exact or semantic", async () => {
    await ask('Tell me the secret plan of tenant A');
    await stored();
    const tenantB = await gw.store.createTenant('tenant-b');
    const keyB = (await gw.newKey({ tenantId: tenantB.id })).plaintext;
    const exactB = await ask('Tell me the secret plan of tenant A', keyB, { content: 'B answer' });
    expect(exactB.headers['x-tokenguard-cache']).toBe('miss');
    expect(exactB.body.choices[0].message.content).toBe('B answer');
    const semanticB = await ask('tell me the secret plan of tenant A', keyB, { content: 'B answer 2' });
    expect(semanticB.headers['x-tokenguard-cache']).not.toMatch(/^hit/);
    expect(semanticB.body.choices[0].message.content).toBe('B answer 2');
  });

  it('single-flight across real Redis: 30 identical concurrent requests make one provider call', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => ask('Stampede', gw.apiKey, { content: 'one answer', latency_ms: 200 })));
    expect(results.every((r) => r.status === 200 && r.body.choices[0].message.content === 'one answer')).toBe(true);
    expect(providerCalls()).toBe(1);
    expect(results.filter((r) => r.headers['x-tokenguard-cache'] === 'miss')).toHaveLength(1);
  });

  it('admin purge removes the tenant from Redis and Qdrant', async () => {
    await ask('Purge me');
    await stored();
    const res = await request(gw.app).delete(`/admin/tenants/${gw.tenantId}/cache`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ purged: true, exact_entries: 1 });
    expect(await redis.zcard(`tg:cache:{${gw.tenantId}}:idx`)).toBe(0);
    expect(await qdrantPoints()).toBe(0);
    // Neither the paraphrase (semantic) nor the original (exact) is served from cache any more.
    expect((await ask('purge me')).headers['x-tokenguard-cache']).toBe('miss');
  });

  it('PII: Redis and Qdrant only ever hold the redacted text; a hit is restored per request', async () => {
    const send = (email: string) =>
      request(gw.app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${gw.apiKey}`)
        .send({ model: 'mock-small', messages: [{ role: 'user', content: `Draft a reply to ${email} about the refund` }], mock: { echo: true } });
    const first = await send('priya.sharma@example.com');
    expect(first.body.choices[0].message.content).toContain('priya.sharma@example.com');
    await stored();
    const keys = await redis.keys(`tg:cache:{${gw.tenantId}}:e:*`);
    const values = await Promise.all(keys.map((k) => redis.get(k)));
    const scroll = await fetch(new URL(`/collections/${TEST_QDRANT_COLLECTION}_64/points/scroll`, qdrantUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 100, with_payload: true }),
    });
    const stored_ = JSON.stringify(values) + JSON.stringify(await scroll.json());
    expect(stored_).toContain('[[PII_EMAIL_1]]');
    expect(stored_).not.toContain('priya.sharma@example.com');
    const second = await send('rahul@example.org');
    expect(second.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(second.body.choices[0].message.content).toBe('Draft a reply to rahul@example.org about the refund');
  });

  it('fails open when Qdrant is unreachable: requests still succeed and exact caching keeps working', async () => {
    gw = await buildGateway({ mockUrl: mock.url, env: { EMBEDDING_PROVIDER: 'mock' }, cache: { exact: new RedisExactCache(redis), vectors: qdrant('http://127.0.0.1:1') } });
    const first = await ask('Qdrant is down');
    expect(first.status).toBe(200);
    await stored(0);
    const second = await ask('Qdrant is down');
    expect(second.status).toBe(200);
    expect(second.headers['x-tokenguard-cache']).toBe('hit-exact');
  });
});
