/**
 * POST /v1/embeddings: validation, OpenAI-compatible passthrough (float, base64, dimensions),
 * Gemini translation, fallbacks, auth and model rules, rate limits and usage events.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { costMicros, microsToUsd } from '../../src/accounting/pricing.js';
import { floatsToBase64 } from '../../src/routes/embeddings.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildGateway, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  gw = await buildGateway({ mockUrl: mock.url });
});

const embed = (body: unknown, key = gw.apiKey) => request(gw.app).post('/v1/embeddings').set('Authorization', `Bearer ${key}`).send(body as object);
const decode = (b64: string): number[] => {
  const buf = Buffer.from(b64, 'base64');
  return Array.from({ length: buf.length / 4 }, (_, i) => buf.readFloatLE(i * 4));
};
const upstreamBodies = () => mock.requests.filter((r) => r.path.endsWith('/embeddings')).map((r) => r.body as Record<string, unknown>);

describe('/v1/embeddings (OpenAI-compatible providers)', () => {
  it('embeds one string: OpenAI response shape, upstream model swapped in, gateway headers', async () => {
    const res = await embed({ model: 'mock-embed', input: 'hello world' });
    expect(res.status).toBe(200);
    expect(res.body.object).toBe('list');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ object: 'embedding', index: 0 });
    expect(res.body.data[0].embedding).toHaveLength(64);
    expect(res.body.usage.prompt_tokens).toBeGreaterThan(0);
    expect(res.headers['x-tokenguard-provider']).toBe('mock');
    expect(res.headers['x-tokenguard-model']).toBe('mock-embed-upstream');
    expect(res.headers['x-ratelimit-remaining-requests']).toBeDefined();
    expect(upstreamBodies()[0]).toMatchObject({ model: 'mock-embed-upstream', input: 'hello world' });
  });

  it('embeds a batch, keeping order', async () => {
    const res = await embed({ model: 'mock-embed', input: ['one', 'two', 'three'] });
    expect(res.status).toBe(200);
    expect(res.body.data.map((d: { index: number }) => d.index)).toEqual([0, 1, 2]);
    const single = await embed({ model: 'mock-embed', input: 'two' });
    expect(res.body.data[1].embedding).toEqual(single.body.data[0].embedding);
  });

  it('passes encoding_format: base64 (the OpenAI SDK default) and dimensions through unchanged', async () => {
    const floats = await embed({ model: 'mock-embed', input: 'same text', dimensions: 16 });
    const b64 = await embed({ model: 'mock-embed', input: 'same text', dimensions: 16, encoding_format: 'base64' });
    expect(b64.status).toBe(200);
    expect(typeof b64.body.data[0].embedding).toBe('string');
    const decoded = decode(b64.body.data[0].embedding as string);
    expect(decoded).toHaveLength(16);
    decoded.forEach((v, i) => expect(v).toBeCloseTo(floats.body.data[0].embedding[i] as number, 5));
    expect(upstreamBodies()[1]).toMatchObject({ encoding_format: 'base64', dimensions: 16 });
  });

  it('falls back to the next route when the first fails', async () => {
    const res = await embed({ model: 'embed-chain', input: 'fallback please' });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-fallback']).toBe('true');
    expect(res.headers['x-tokenguard-model']).toBe('mock-embed-upstream');
  });

  it('a provider with no credentials is a 502, never a crash', async () => {
    const res = await embed({ model: 'gpt-unconfigured', input: 'x' });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_not_configured');
  });
});

describe('/v1/embeddings (Gemini translation)', () => {
  it('translates to batchEmbedContents and back to the OpenAI shape, float and base64', async () => {
    const res = await embed({ model: 'gemini-embed', input: ['alpha', 'beta'] });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(2);
    expect(res.body.data[1]).toMatchObject({ object: 'embedding', index: 1 });
    expect(res.body.usage.prompt_tokens).toBeGreaterThan(0);
    const batch = mock.requests.find((r) => r.path.endsWith(':batchEmbedContents'));
    expect(batch?.body).toMatchObject({ requests: [{ model: 'models/text-embedding-004', content: { parts: [{ text: 'alpha' }] } }, {}] });
    expect(batch?.headers['x-goog-api-key']).toBeDefined();

    const b64 = await embed({ model: 'gemini-embed', input: 'alpha', encoding_format: 'base64', dimensions: 8 });
    expect(b64.status).toBe(200);
    expect(decode(b64.body.data[0].embedding as string)).toHaveLength(8);
  });

  it('token-array input is a clear 400 for Gemini', async () => {
    const res = await embed({ model: 'gemini-embed', input: [1, 2, 3] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('provider_invalid_request');
  });

  it('base64 encoding is little-endian float32', () => {
    expect(floatsToBase64([1, -0.5])).toBe(Buffer.from(new Float32Array([1, -0.5]).buffer).toString('base64'));
  });
});

describe('/v1/embeddings validation, auth and model rules', () => {
  it.each([
    [{ model: 'mock-embed' }, 'missing_required_parameter', 'input'],
    [{ input: 'x' }, 'missing_required_parameter', 'model'],
    [{ model: 'mock-embed', input: '' }, 'invalid_request', 'input'],
    [{ model: 'mock-embed', input: [] }, 'invalid_request', 'input'],
    [{ model: 'mock-embed', input: ['ok', ''] }, 'invalid_request', 'input[1]'],
    [{ model: 'mock-embed', input: [{ text: 'x' }] }, 'invalid_request', 'input'],
    [{ model: 'mock-embed', input: Array.from({ length: 2049 }, () => 'x') }, 'invalid_request', 'input'],
    [{ model: 'mock-embed', input: 'x', encoding_format: 'int8' }, 'invalid_request', 'encoding_format'],
    [{ model: 'mock-embed', input: 'x', dimensions: 0 }, 'invalid_request', 'dimensions'],
  ])('%j → 400 %s', async (body, code, param) => {
    const res = await embed(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code, param });
    expect(upstreamBodies()).toHaveLength(0);
  });

  it('needs an API key; unknown and disallowed models are 404 / 403', async () => {
    expect((await request(gw.app).post('/v1/embeddings').send({ model: 'mock-embed', input: 'x' })).status).toBe(401);
    expect((await embed({ model: 'nope', input: 'x' })).body.error.code).toBe('model_not_found');
    const limited = await gw.newKey({ allowedModels: ['mock-small'] });
    const res = await embed({ model: 'mock-embed', input: 'x' }, limited.plaintext);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('model_not_allowed');
  });
});

describe('/v1/embeddings accounting', () => {
  it('records one usage event with prompt tokens and cost, and counts toward rate limits', async () => {
    await gw.store.addModelPrice({ provider: 'mock', upstreamModel: 'mock-embed-upstream', inputPerMTok: 0.02, outputPerMTok: 0, effectiveFrom: new Date(Date.now() - 1000) });
    const key = await gw.newKey({ rpmLimit: 1 });
    const ok = await embed({ model: 'mock-embed', input: 'count me' }, key.plaintext);
    expect(ok.status).toBe(200);
    const limited = await embed({ model: 'mock-embed', input: 'count me' }, key.plaintext);
    expect(limited.status).toBe(429);
    const events = await gw.usageEvents(2);
    const okEvent = events.find((e) => e.status === 'ok');
    expect(okEvent).toMatchObject({ requested_model: 'mock-embed', provider: 'mock', final_model: 'mock-embed-upstream', completion_tokens: 0, cache_status: 'none', stream: false });
    expect(okEvent?.prompt_tokens).toBe(ok.body.usage.prompt_tokens);
    // Whole micro-dollars, rounded up (Phase 3 pricing).
    expect(okEvent?.cost_usd).toBe(microsToUsd(costMicros({ inputPerMTok: 0.02, outputPerMTok: 0 }, ok.body.usage.prompt_tokens, 0)));
    expect(okEvent?.cost_usd).toBeGreaterThan(0);
    expect(events.find((e) => e.status === 'rejected')?.error_code).toBe('rate_limit_exceeded');
  });

  it('Gemini usage (not reported by Gemini) is an estimate, marked as such', async () => {
    await embed({ model: 'gemini-embed', input: 'estimate me' });
    const [event] = await gw.usageEvents(1);
    expect(event).toMatchObject({ provider: 'gemini', usage_estimated: true });
    expect(event?.prompt_tokens).toBeGreaterThan(0);
  });
});
