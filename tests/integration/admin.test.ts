import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { ADMIN_TOKEN, buildGateway, type TestGateway } from '../helpers/gateway.js';

let gw: TestGateway;
beforeEach(async () => {
  gw = await buildGateway();
});

const admin = () => ({
  get: (path: string) => request(gw.app).get(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`),
  post: (path: string, body: object = {}) => request(gw.app).post(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send(body),
  patch: (path: string, body: object) => request(gw.app).patch(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send(body),
  put: (path: string, body: object) => request(gw.app).put(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send(body),
  delete: (path: string) => request(gw.app).delete(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`),
});
const useKey = (key: string) => request(gw.app).get('/v1/models').set('Authorization', `Bearer ${key}`);

async function createTenantWithKey(name = 'acme') {
  const tenant = (await admin().post('/admin/tenants', { name })).body as { id: string };
  const key = (await admin().post(`/admin/tenants/${tenant.id}/keys`, { name: 'k1' })).body as { id: string; key: string };
  return { tenant, key };
}

describe('admin: tenants and keys', () => {
  it('creates a tenant and a key; the plaintext key is returned exactly once', async () => {
    const tenant = await admin().post('/admin/tenants', { name: 'acme' });
    expect(tenant.status).toBe(201);
    expect(tenant.body).toMatchObject({ name: 'acme', status: 'active' });

    const created = await admin().post(`/admin/tenants/${tenant.body.id}/keys`, { name: 'prod', allowed_models: ['mock-small'] });
    expect(created.status).toBe(201);
    expect(created.body.key).toMatch(/^tg_live_/);
    expect(created.body.prefix).toBe(created.body.key.slice(0, 16));
    expect(created.body).not.toHaveProperty('key_hash');

    const list = await admin().get(`/admin/tenants/${tenant.body.id}/keys`);
    expect(list.body.data).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(created.body.key);
    expect(list.body.data[0]).not.toHaveProperty('key');
    expect((await useKey(created.body.key)).status).toBe(200);
  });

  it('validates input and 404s missing things', async () => {
    expect((await admin().post('/admin/tenants', {})).body.error.param).toBe('name');
    expect((await admin().post('/admin/tenants/00000000-0000-4000-8000-000000000000/keys', { name: 'x' })).status).toBe(404);
    expect((await admin().post('/admin/keys/nope/revoke')).status).toBe(404);
    expect((await admin().patch('/admin/tenants/nope', { status: 'disabled' })).status).toBe(404);
    const { tenant } = await createTenantWithKey();
    expect((await admin().post(`/admin/tenants/${tenant.id}/keys`, { name: 'x', expires_at: '2000-01-01T00:00:00Z' })).body.error.param).toBe(
      'expires_at',
    );
  });

  it('revoking a cached key takes effect on the very next request', async () => {
    const { key } = await createTenantWithKey();
    expect((await useKey(key.key)).status).toBe(200); // cached now
    expect((await admin().post(`/admin/keys/${key.id}/revoke`)).body.revoked_at).toBeTruthy();
    const res = await useKey(key.key);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('api_key_revoked');
  });

  it('disabling a tenant blocks all 3 of its cached keys immediately; re-enabling restores them', async () => {
    const { tenant } = await createTenantWithKey();
    const keys = [];
    for (let i = 0; i < 3; i++) keys.push(((await admin().post(`/admin/tenants/${tenant.id}/keys`, { name: `k${i}` })).body as { key: string }).key);
    for (const k of keys) expect((await useKey(k)).status).toBe(200); // all cached

    expect((await admin().patch(`/admin/tenants/${tenant.id}`, { status: 'disabled' })).body.status).toBe('disabled');
    for (const k of keys) expect((await useKey(k)).body.error.code).toBe('account_disabled');
    expect((await useKey(gw.apiKey)).status).toBe(200); // other tenants unaffected

    await admin().patch(`/admin/tenants/${tenant.id}`, { status: 'active' });
    for (const k of keys) expect((await useKey(k)).status).toBe(200);
  });

  it('if the cache cannot be cleared, the admin gets 503 (change saved, retry is safe)', async () => {
    const { key } = await createTenantWithKey();
    gw.cache.failing = true;
    const res = await admin().post(`/admin/keys/${key.id}/revoke`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('cache_invalidation_failed');
    gw.cache.failing = false;
    expect((await admin().post(`/admin/keys/${key.id}/revoke`)).status).toBe(200);
    expect((await useKey(key.key)).status).toBe(401);
  });
});

describe('admin: provider credentials and models', () => {
  it('stores provider keys encrypted and never returns them', async () => {
    const res = await admin().put('/admin/provider-credentials/openai', { api_key: 'sk-proj-very-secret-123' }); // gitleaks:allow (fake test key)
    expect(res.status).toBe(204);
    const row = gw.store.credentials.find((c) => c.provider === 'openai')!;
    expect(row.tenantId).toBeNull();
    expect(row.keyVersion).toBe(1);
    expect(Buffer.concat([row.ciphertext, row.iv, row.authTag]).toString('latin1')).not.toContain('sk-proj-very-secret-123');
    expect(gw.lines().join('\n')).not.toContain('sk-proj-very-secret-123');
  });

  it('per-tenant credentials need an existing tenant; unknown providers are rejected', async () => {
    expect((await admin().put('/admin/provider-credentials/openai', { api_key: 'x', tenant_id: gw.tenantId })).status).toBe(204);
    expect((await admin().put('/admin/provider-credentials/openai', { api_key: 'x', tenant_id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    expect((await admin().put('/admin/provider-credentials/anthropic', { api_key: 'x' })).status).toBe(400);
    expect((await admin().delete(`/admin/provider-credentials/openai?tenant_id=${gw.tenantId}`)).status).toBe(204);
    expect((await admin().delete(`/admin/provider-credentials/openai?tenant_id=${gw.tenantId}`)).status).toBe(404);
  });

  it('upserts models and the change is visible right away', async () => {
    const one = { provider: 'mock', upstream_model: 'up', context_window: 4096 };
    const res = await admin().put('/admin/models/new-model', { routes: [one] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: 'new-model',
      enabled: true,
      routes: [{ ...one, max_output_tokens: null, supports_tools: false, supports_vision: false, supports_json_mode: false }],
    });
    const list = await useKey(gw.apiKey);
    expect(list.body.data.map((m: { id: string }) => m.id)).toContain('new-model');
    expect((await admin().put('/admin/models/auto', { routes: [one] })).status).toBe(400);
    expect((await admin().put('/admin/models/x', { routes: [{ ...one, provider: 'nope' }] })).body.error.param).toBe('routes[0].provider');
    expect((await admin().put('/admin/models/x', { routes: [] })).body.error.param).toBe('routes');
    expect((await admin().put('/admin/models/x', { routes: Array.from({ length: 9 }, () => one) })).body.error.param).toBe('routes');
  });

  it('a model can have an ordered fallback chain; ids may contain slashes', async () => {
    const routes = [
      { provider: 'groq', upstream_model: 'llama-3.3-70b-versatile', context_window: 131072, supports_tools: true },
      { provider: 'openrouter', upstream_model: 'meta-llama/llama-3.3-70b-instruct', context_window: 131072 },
      { provider: 'gemini', upstream_model: 'gemini-2.5-flash', context_window: 1048576, supports_vision: true },
    ];
    const res = await admin().put('/admin/models/openrouter/meta-llama/llama-3.3-70b', { routes });
    expect(res.status).toBe(200);
    expect(res.body.id).toBe('openrouter/meta-llama/llama-3.3-70b');
    expect(res.body.routes.map((r: { provider: string }) => r.provider)).toEqual(['groq', 'openrouter', 'gemini']);
    const listed = (await admin().get('/admin/models')).body.data.find((m: { id: string }) => m.id === 'openrouter/meta-llama/llama-3.3-70b');
    expect(listed.routes[1].upstream_model).toBe('meta-llama/llama-3.3-70b-instruct');
  });
});
