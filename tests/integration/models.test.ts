import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildGateway, TEST_MODELS, type TestGateway } from '../helpers/gateway.js';

let gw: TestGateway;
beforeEach(async () => {
  gw = await buildGateway();
});
const get = (path: string, key = gw.apiKey) => request(gw.app).get(path).set('Authorization', `Bearer ${key}`);

describe('GET /v1/models', () => {
  it('lists enabled models in OpenAI format', async () => {
    const res = await get('/v1/models');
    expect(res.status).toBe(200);
    expect(res.body.object).toBe('list');
    const ids = res.body.data.map((m: { id: string }) => m.id);
    expect(ids).toEqual(TEST_MODELS.filter((m) => m.enabled).map((m) => m.id).sort());
    expect(res.body.data[0]).toEqual({ id: expect.any(String), object: 'model', created: expect.any(Number), owned_by: expect.any(String) });
  });

  it('only lists models this key may use', async () => {
    const limited = await gw.newKey({ allowedModels: ['mock-small', 'gemini-mock'] });
    const res = await get('/v1/models', limited.plaintext);
    expect(res.body.data.map((m: { id: string }) => m.id)).toEqual(['gemini-mock', 'mock-small']);
  });

  it('retrieves one model; hidden, disabled and unknown models are 404', async () => {
    expect((await get('/v1/models/mock-small')).body).toMatchObject({ id: 'mock-small', owned_by: 'mock' });
    const limited = await gw.newKey({ allowedModels: ['mock-small'] });
    expect((await get('/v1/models/mock-large', limited.plaintext)).status).toBe(404);
    expect((await get('/v1/models/mock-disabled')).status).toBe(404);
    expect((await get('/v1/models/nope')).body.error.code).toBe('model_not_found');
  });

  it('requires an API key', async () => {
    expect((await request(gw.app).get('/v1/models')).status).toBe(401);
  });
});

describe('model ids containing "/" (OpenRouter style)', () => {
  const slashId = 'meta-llama/llama-3.3-70b-instruct';
  const deepId = 'openrouter/anthropic/claude-x:beta';

  it('are listed like any other model', async () => {
    const ids = (await get('/v1/models')).body.data.map((m: { id: string }) => m.id);
    expect(ids).toEqual(expect.arrayContaining([slashId, deepId]));
  });

  it('can be retrieved with a raw path or an encoded slash (%2F)', async () => {
    for (const path of [`/v1/models/${slashId}`, `/v1/models/${encodeURIComponent(slashId)}`]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.body).toEqual({ id: slashId, object: 'model', created: expect.any(Number), owned_by: 'mock' });
    }
    for (const path of [`/v1/models/${deepId}`, `/v1/models/${encodeURIComponent(deepId)}`]) {
      expect((await get(path)).body.id, path).toBe(deepId);
    }
  });

  it('unknown or hidden slash ids are 404 with the full id in the message', async () => {
    const res = await get('/v1/models/meta-llama/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'model_not_found', message: "The model 'meta-llama/does-not-exist' does not exist." });
    const limited = await gw.newKey({ allowedModels: [slashId] });
    expect((await get(`/v1/models/${slashId}`, limited.plaintext)).status).toBe(200);
    expect((await get(`/v1/models/${deepId}`, limited.plaintext)).status).toBe(404);
    expect((await get('/v1/models', limited.plaintext)).body.data.map((m: { id: string }) => m.id)).toEqual([slashId]);
  });

  it('a prefix of a slash id is not a match', async () => {
    expect((await get('/v1/models/meta-llama')).status).toBe(404);
    expect((await get('/v1/models/meta-llama/')).status).toBe(404);
  });
});
