/**
 * Phase 4 end to end (memory backends, mock provider + mock embeddings): exact and semantic
 * hits, tenant isolation, the number/entity guard, bypass rules, stream replay, single-flight,
 * fail-open behavior, TTL / max entries / purge, and cache accounting.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MemoryExactCache } from '../../src/cache/exactCache.js';
import type { MemoryVectorStore } from '../../src/cache/vectorStore.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { ADMIN_TOKEN, buildGateway, type BuildOptions, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});

const SEMANTIC = { EMBEDDING_PROVIDER: 'mock' };
const build = async (options: BuildOptions = {}) => {
  gw = await buildGateway({ mockUrl: mock.url, ...options, env: { ...SEMANTIC, ...options.env } });
  return gw;
};
beforeEach(async () => {
  mock.reset();
  await build();
});

const ask = (content: string, extra: Record<string, unknown> = {}, key = gw.apiKey, headers: Record<string, string> = {}) =>
  request(gw.app)
    .post('/v1/chat/completions')
    .set('Authorization', `Bearer ${key}`)
    .set(headers)
    .send({ model: 'mock-small', messages: [{ role: 'user', content }], ...extra });
const providerCalls = () => mock.requests.filter((r) => r.path.endsWith('/chat/completions')).length;
const exact = () => gw.cacheBackends.exact as MemoryExactCache;
const vectors = () => gw.cacheBackends.vectors as MemoryVectorStore;
/** Storing happens just after the response; wait until the entry is there. */
const stored = async (count = 1) => {
  await gw.usageEvents(1);
  const deadline = Date.now() + 2000;
  while (vectors().points.size < count && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
};

async function otherTenantKey(): Promise<string> {
  const tenant = await gw.store.createTenant('tenant-b');
  return (await gw.newKey({ tenantId: tenant.id })).plaintext;
}

describe('exact cache', () => {
  it('miss, then an identical request is a hit-exact served without calling the provider', async () => {
    const first = await ask('What is the boiling point of water?', { mock: { content: 'It is 100 degrees Celsius.' } });
    expect(first.headers['x-tokenguard-cache']).toBe('miss');
    await stored();
    const second = await ask('What is the boiling point of water?', { mock: { content: 'It is 100 degrees Celsius.' } });
    expect(second.status).toBe(200);
    expect(second.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(second.headers['x-tokenguard-provider']).toBe('cache');
    expect(second.body.choices[0].message.content).toBe('It is 100 degrees Celsius.');
    expect(second.body.object).toBe('chat.completion');
    expect(providerCalls()).toBe(1);
  });

  it('a cached answer requested as a stream is replayed as proper SSE chunks', async () => {
    await ask('Name three primary colors', { mock: { content: 'Red, yellow and blue are the three primary colors.' } });
    await stored();
    const res = await ask('Name three primary colors', { stream: true, stream_options: { include_usage: true }, mock: { content: 'Red, yellow and blue are the three primary colors.' } });
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['x-tokenguard-cache']).toBe('hit-exact');
    const events = res.text.split('\n\n').filter(Boolean).map((e) => e.replace(/^data: /, ''));
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e) as { object: string; choices: { delta?: { content?: string }; finish_reason?: string }[]; usage?: { total_tokens: number } });
    expect(chunks.every((c) => c.object === 'chat.completion.chunk')).toBe(true);
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe('Red, yellow and blue are the three primary colors.');
    expect(chunks.some((c) => c.choices[0]?.finish_reason === 'stop')).toBe(true);
    expect(chunks.at(-1)?.usage?.total_tokens).toBeGreaterThan(0);
    expect(providerCalls()).toBe(1);
  });

  it('a streamed answer is cached too, and served to a non-streaming request', async () => {
    await ask('Spell cat backwards', { stream: true, mock: { content: 'tac' } });
    await stored();
    const res = await ask('Spell cat backwards', { mock: { content: 'tac' } });
    expect(res.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(res.body.choices[0].message.content).toBe('tac');
  });

  it("tenant isolation: tenant B never gets tenant A's cached answer (exact or semantic)", async () => {
    await ask('What is our internal launch codename?', { mock: { content: 'Tenant A secret: BLUEBIRD' } });
    await stored();
    const keyB = await otherTenantKey();
    // Identical request (same params) from tenant B: must be a miss, answered by the provider.
    const sameText = await ask('What is our internal launch codename?', { mock: { content: 'Tenant A secret: BLUEBIRD' } }, keyB);
    expect(sameText.headers['x-tokenguard-cache']).toBe('miss');
    expect(providerCalls()).toBe(2);
    await stored(2);
    // A reworded version (semantic) from a third tenant: still never tenant A's entry.
    const keyC = await otherTenantKey();
    const paraphrase = await ask('what is our internal launch codename', { mock: { content: 'Tenant A secret: BLUEBIRD' } }, keyC);
    expect(paraphrase.headers['x-tokenguard-cache']).toBe('miss');
    expect(providerCalls()).toBe(3);
    // Tenant A itself does get the semantic hit for the same rewording.
    const own = await ask('what is our internal launch codename', { mock: { content: 'Tenant A secret: BLUEBIRD' } });
    expect(own.headers['x-tokenguard-cache']).toBe('hit-semantic');
  });

  it('a different system prompt or different params is a different cache space', async () => {
    const withSystem = (system: string, extra: Record<string, unknown> = {}) =>
      request(gw.app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${gw.apiKey}`)
        .send({ model: 'mock-small', messages: [{ role: 'system', content: system }, { role: 'user', content: 'Greet me' }], ...extra });
    await withSystem('You are a pirate.');
    await stored();
    expect((await withSystem('You are a lawyer.')).headers['x-tokenguard-cache']).toBe('miss');
    expect((await withSystem('You are a pirate.', { max_tokens: 20 })).headers['x-tokenguard-cache']).toBe('miss');
    expect((await withSystem('You are a pirate.')).headers['x-tokenguard-cache']).toBe('hit-exact');
  });
});

describe('semantic cache', () => {
  it('a reworded question with the same meaning is a hit-semantic with its similarity', async () => {
    await ask('What is the capital of France?', { mock: { content: 'Paris.' } });
    await stored();
    const res = await ask('what is the capital of France', { mock: { content: 'Paris.' } });
    expect(res.headers['x-tokenguard-cache']).toBe('hit-semantic');
    expect(Number(res.headers['x-tokenguard-cache-similarity'])).toBeGreaterThanOrEqual(0.95);
    expect(res.body.choices[0].message.content).toBe('Paris.');
    expect(providerCalls()).toBe(1);
  });

  describe('number / entity guard (similar embeddings, different facts → miss)', () => {
    // A low threshold, so the embedding alone would call these a hit; the guard must not.
    beforeEach(async () => {
      await gw.store.updateTenantSettings(gw.tenantId, { cacheSimilarityThreshold: 0.5 });
      await gw.cache.invalidateTenant(gw.tenantId);
    });

    it.each([
      ['numbers', 'What is 15% of 200?', 'What is 15% of 300?'],
      ['negation', 'Is it safe to mix bleach and vinegar?', 'Is it not safe to mix bleach and vinegar?'],
      ['names', 'Who is the CEO of Microsoft?', 'Who is the CEO of Google?'],
      ['dates', 'Is the museum open on Monday?', 'Is the museum open on Sunday?'],
    ])('%s: "%s" vs "%s"', async (_kind, first, second) => {
      // Same params on both (params are part of the namespace), so only the guard can say no.
      await ask(first);
      await stored();
      const res = await ask(second);
      expect(res.headers['x-tokenguard-cache']).toBe('miss');
      expect(providerCalls()).toBe(2);
      expect(gw.lines().some((l) => l.includes('rejected by the number/entity guard'))).toBe(true);
    });

    it('the same facts reworded still hit at that threshold', async () => {
      await ask('What is 15% of 200?', { mock: { content: '30' } });
      await stored();
      const res = await ask('Calculate 15% of 200 please', { mock: { content: '30' } });
      expect(res.headers['x-tokenguard-cache']).toBe('hit-semantic');
      expect(res.body.choices[0].message.content).toBe('30');
    });
  });

  it('multi-turn: the same follow-up after a different conversation is not a hit', async () => {
    await gw.store.updateTenantSettings(gw.tenantId, { cacheSimilarityThreshold: 0.6 });
    await gw.cache.invalidateTenant(gw.tenantId);
    const convo = (topic: string, content: string) =>
      request(gw.app)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${gw.apiKey}`)
        .send({
          model: 'mock-small',
          messages: [
            { role: 'user', content: `Tell me about the ${topic} language` },
            { role: 'assistant', content: `${topic} is a programming language.` },
            { role: 'user', content: 'How do I install it?' },
          ],
          mock: { content },
        });
    await convo('Python', 'pip and python.org');
    await stored();
    const res = await convo('Rust', 'rustup');
    expect(res.headers['x-tokenguard-cache']).toBe('miss');
    expect(res.body.choices[0].message.content).toBe('rustup');
  });

  it('the per-tenant threshold is applied (PATCH /admin/tenants/{id})', async () => {
    await ask('How tall is the Eiffel Tower?', { mock: { content: '330 m' } });
    await stored();
    const patched = await request(gw.app)
      .patch(`/admin/tenants/${gw.tenantId}`)
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({ cache_similarity_threshold: 1 });
    expect(patched.body.cache_similarity_threshold).toBe(1);
    // Only an identical bag of words reaches 1.0 with the mock embedder; this one does not.
    const res = await ask('How tall is the Eiffel Tower exactly?', { mock: { content: 'fresh' } });
    expect(res.headers['x-tokenguard-cache']).toBe('miss');
  });
});

describe('bypass and what is not stored', () => {
  it.each([
    [{ temperature: 0.9 }, {}],
    [{ n: 2 }, {}],
    [{ seed: 1 }, {}],
    [{ logprobs: true }, {}],
    [{ tools: [{ type: 'function', function: { name: 'lookup' } }] }, {}],
    [{}, { 'x-tokenguard-cache': 'skip' }],
    [{}, { 'Cache-Control': 'no-cache' }],
  ])('bypass for %j %j: provider called every time, header says bypass', async (extra, headers) => {
    const a = await ask('Bypass me', extra, gw.apiKey, headers);
    await gw.usageEvents(1);
    const b = await ask('Bypass me', extra, gw.apiKey, headers);
    expect(a.headers['x-tokenguard-cache']).toBe('bypass');
    expect(b.headers['x-tokenguard-cache']).toBe('bypass');
    expect(providerCalls()).toBe(2);
  });

  it('images bypass the cache', async () => {
    const body = { model: 'mock-small', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] };
    const res = await request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${gw.apiKey}`).send(body);
    expect(res.headers['x-tokenguard-cache']).toBe('bypass');
  });

  it.each([
    ['finish_reason length', { finish_reason: 'length' }],
    ['empty answer', { content: '' }],
  ])('does not store an answer with %s', async (_name, mockOptions) => {
    await ask('Do not keep this', { mock: mockOptions });
    await gw.usageEvents(1);
    await new Promise((r) => setTimeout(r, 20));
    expect((await ask('Do not keep this', { mock: mockOptions })).headers['x-tokenguard-cache']).toBe('miss');
    expect(providerCalls()).toBe(2);
  });

  it('does not store errors', async () => {
    expect((await ask('Fails', { mock: { scenario: 'error', status: 400 } })).status).toBe(400);
    await new Promise((r) => setTimeout(r, 20));
    expect((await ask('Fails', { mock: { scenario: 'error', status: 400 } })).headers['x-tokenguard-cache']).toBe('miss');
  });
});

describe('single-flight (cache stampede)', () => {
  it('50 identical concurrent requests: one provider call, everyone gets the answer', async () => {
    const key = await gw.newKey({ rpmLimit: 1000 });
    const results = await Promise.all(Array.from({ length: 50 }, () => ask('Stampede question', { mock: { content: 'one answer', latency_ms: 150 } }, key.plaintext)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.every((r) => r.body.choices[0].message.content === 'one answer')).toBe(true);
    expect(providerCalls()).toBe(1);
    const statuses = results.map((r) => r.headers['x-tokenguard-cache']);
    expect(statuses.filter((s) => s === 'miss')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'hit-exact')).toHaveLength(49);
  });

  it('if the lock holder fails, the waiters fall through to normal calls', async () => {
    const key = await gw.newKey({ rpmLimit: 1000 });
    // The first call fails (400 stops at once); the others succeed when they call themselves.
    const mockOptions = { scenario: 'error', status: 400, times: 1, key: 'holder-fails', latency_ms: 100, content: 'later answer' };
    const results = await Promise.all(Array.from({ length: 5 }, () => ask('Holder fails', { mock: mockOptions }, key.plaintext)));
    expect(results.filter((r) => r.status === 400)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
    expect(providerCalls()).toBeGreaterThan(1);
  });
});

describe('fail open: the cache never fails a request', () => {
  it('Redis (exact cache) down → served normally, warning logged', async () => {
    exact().failing = true;
    const res = await ask('Redis is down');
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-cache']).toBe('miss');
    expect(gw.lines().some((l) => l.includes('cache unavailable; serving without it') && l.includes('redis'))).toBe(true);
  });

  it('Qdrant down → served normally (and exact caching still works)', async () => {
    vectors().failing = true;
    expect((await ask('Qdrant is down')).status).toBe(200);
    await gw.usageEvents(1);
    await new Promise((r) => setTimeout(r, 20));
    expect((await ask('Qdrant is down')).headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(gw.lines().some((l) => l.includes('cache unavailable') && l.includes('qdrant'))).toBe(true);
  });

  it('embedding API failing → served normally', async () => {
    await build({ env: { EMBEDDING_MODEL: 'mock-embed-error' } });
    const res = await ask('Embeddings fail');
    expect(res.status).toBe(200);
    expect(gw.lines().some((l) => l.includes('cache unavailable') && l.includes('embeddings'))).toBe(true);
  });

  it('embedding API hanging → times out quickly and serves normally', async () => {
    await build({ env: { EMBEDDING_MODEL: 'mock-embed-hang', EMBEDDING_TIMEOUT_MS: '150' } });
    const started = Date.now();
    const res = await ask('Embeddings hang');
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('Redis and Qdrant hanging (connected but never answering) → served within CACHE_OP_TIMEOUT_MS', async () => {
    await build({ env: { CACHE_OP_TIMEOUT_MS: '100' } });
    exact().hanging = true;
    vectors().hanging = true;
    const started = Date.now();
    const res = await ask('Backends hang');
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-cache']).toBe('miss');
    expect(Date.now() - started).toBeLessThan(1500);
    expect(gw.lines().some((l) => l.includes('timed out after 100ms'))).toBe(true);
    const streamed = await ask('Backends hang', { stream: true });
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('[DONE]');
  });

  it('everything down at once → still served', async () => {
    exact().failing = true;
    vectors().failing = true;
    await build({ env: { EMBEDDING_MODEL: 'mock-embed-error' }, cache: { exact: exact(), vectors: vectors() } });
    expect((await ask('All down', { stream: true })).status).toBe(200);
  });
});

describe('TTL, max entries, purge', () => {
  it('entries expire after CACHE_TTL_SECONDS', async () => {
    let clock = Date.now();
    await build({ now: () => clock, env: { CACHE_TTL_SECONDS: '60' } });
    await ask('Expiring question');
    await stored();
    expect((await ask('Expiring question')).headers['x-tokenguard-cache']).toBe('hit-exact');
    clock += 61_000;
    expect((await ask('Expiring question')).headers['x-tokenguard-cache']).toBe('miss');
  });

  it('keeps at most CACHE_MAX_ENTRIES_PER_TENANT entries (oldest evicted, also from the vector store)', async () => {
    await build({ env: { CACHE_MAX_ENTRIES_PER_TENANT: '2' } });
    for (const [i, q] of ['alpha question one', 'beta question two', 'gamma question three'].entries()) {
      await ask(q);
      await stored(Math.min(i + 1, 2));
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(vectors().points.size).toBe(2);
    expect((await ask('alpha question one')).headers['x-tokenguard-cache']).toBe('miss');
    expect((await ask('gamma question three')).headers['x-tokenguard-cache']).toBe('hit-exact');
  });

  it("DELETE /admin/tenants/{id}/cache purges one tenant's cache only", async () => {
    const keyB = await otherTenantKey();
    await ask('Purge me');
    await ask('Purge me', {}, keyB);
    await stored(2);
    const res = await request(gw.app).delete(`/admin/tenants/${gw.tenantId}/cache`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ purged: true, exact_entries: 1 });
    expect((await ask('Purge me')).headers['x-tokenguard-cache']).toBe('miss');
    expect((await ask('Purge me', {}, keyB)).headers['x-tokenguard-cache']).toBe('hit-exact');
    expect((await request(gw.app).delete('/admin/tenants/00000000-0000-4000-8000-000000000000/cache').set('Authorization', `Bearer ${ADMIN_TOKEN}`)).status).toBe(404);
  });

  it('purge with the cache backend down is a 503, not a silent success', async () => {
    exact().failing = true;
    const res = await request(gw.app).delete(`/admin/tenants/${gw.tenantId}/cache`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('cache_unavailable');
  });
});

describe('cache accounting', () => {
  it('a hit costs $0 and 0 tokens, records cost_saved_usd, and still counts as a request', async () => {
    await gw.store.addModelPrice({ provider: 'mock', upstreamModel: 'mock-small-upstream', inputPerMTok: 2, outputPerMTok: 8, effectiveFrom: new Date(Date.now() - 60_000) });
    const key = await gw.newKey({ rpmLimit: 5, monthlyBudgetUsd: 10 });
    const first = await ask('Accounting question', {}, key.plaintext);
    await stored();
    const hit = await ask('Accounting question', {}, key.plaintext);
    expect(hit.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(hit.headers['x-ratelimit-remaining-requests']).toBe('3');
    expect(first.headers['x-tokenguard-cache']).toBe('miss');
    const events = await gw.usageEvents(2);
    const [missEvent, hitEvent] = events;
    expect(missEvent).toMatchObject({ cache_status: 'miss', cost_saved_usd: 0 });
    expect(missEvent!.cost_usd).toBeGreaterThan(0);
    expect(hitEvent).toMatchObject({ cache_status: 'hit-exact', cost_usd: 0, prompt_tokens: 0, completion_tokens: 0, provider: 'cache', status: 'ok' });
    expect(hitEvent!.cost_saved_usd).toBeCloseTo(missEvent!.cost_usd, 6);
    // The budget was charged once (the miss), not for the hit.
    const month = new Date().toISOString().slice(0, 7);
    expect(await gw.accounting.budgets.get(month, { kind: 'key', id: key.id })).toBe(Math.round(missEvent!.cost_usd * 1e6));
  });

  it('semantic hits record their similarity in the usage event', async () => {
    await ask('What is the capital of Italy?', { mock: { content: 'Rome.' } });
    await stored();
    await ask('what is the capital of Italy', { mock: { content: 'Rome.' } });
    const events = await gw.usageEvents(2);
    expect(events[1]).toMatchObject({ cache_status: 'hit-semantic' });
    expect(events[1]!.similarity).toBeGreaterThanOrEqual(0.95);
  });
});
