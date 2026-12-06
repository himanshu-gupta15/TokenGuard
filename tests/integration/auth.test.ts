import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { generateApiKey } from '../../src/crypto/apiKeys.js';
import { ADMIN_TOKEN, buildGateway, type TestGateway } from '../helpers/gateway.js';

let gw: TestGateway;
beforeEach(async () => {
  gw = await buildGateway();
});

const models = (authorization?: string) => {
  const req = request(gw.app).get('/v1/models');
  return authorization === undefined ? req : req.set('Authorization', authorization);
};

describe('API key authentication over HTTP', () => {
  it.each([
    ['missing header', undefined, 'missing_api_key'],
    ['wrong scheme', `Basic ${'x'.repeat(10)}`, 'invalid_auth_scheme'],
    ['no scheme', 'tg_live_abc', 'invalid_auth_scheme'],
    ['malformed key', 'Bearer tg_live_tooshort', 'invalid_api_key'],
    ['OpenAI key sent by mistake', 'Bearer sk-proj-abcdefghijklmnopqrstuvwxyz123456', 'invalid_api_key'],
    ['unknown key', `Bearer ${generateApiKey().plaintext}`, 'invalid_api_key'],
  ])('%s -> 401 %s', async (_label, header, code) => {
    const res = await models(header);
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ type: 'authentication_error', code });
  });

  it('revoked, expired and disabled-tenant keys get different, non-leaky 401s', async () => {
    const revoked = await gw.newKey();
    await gw.store.revokeApiKey(revoked.id);
    const expired = await gw.newKey({ expiresAt: new Date(Date.now() - 1000) });
    const otherTenant = await gw.store.createTenant('off');
    const disabled = await gw.newKey({ tenantId: otherTenant.id });
    await gw.store.setTenantStatus(otherTenant.id, 'disabled');

    const bodies = await Promise.all(
      [revoked, expired, disabled].map(async (k) => (await models(`Bearer ${k.plaintext}`)).body.error),
    );
    expect(bodies.map((b) => b.code)).toEqual(['api_key_revoked', 'api_key_expired', 'account_disabled']);
    for (const b of bodies) {
      expect(b.message).not.toMatch(/tenant|[0-9a-f]{8}-|tg_live_/i); // no ids, names or key material
    }
  });

  it('Postgres down: cached key works, uncached key gets 503', async () => {
    const uncached = await gw.newKey();
    expect((await models(`Bearer ${gw.apiKey}`)).status).toBe(200); // caches the key and the model list
    gw.store.failing = true;
    expect((await models(`Bearer ${gw.apiKey}`)).status).toBe(200);
    const res = await models(`Bearer ${uncached.plaintext}`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('auth_unavailable');
    expect(res.headers['retry-after']).toBe('1');
  });

  it('Redis down: requests still authenticate through Postgres', async () => {
    gw.cache.failing = true;
    expect((await models(`Bearer ${gw.apiKey}`)).status).toBe(200);
  });

  it('API keys never appear in logs', async () => {
    await models(`Bearer ${gw.apiKey}`);
    await models(`Bearer ${generateApiKey().plaintext}`);
    expect(gw.lines().join('\n')).not.toContain(gw.apiKey);
  });
});

describe('admin authentication', () => {
  it('rejects gateway API keys on /admin routes', async () => {
    const res = await request(gw.app).get('/admin/models').set('Authorization', `Bearer ${gw.apiKey}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('invalid_admin_token');
  });

  it('rejects a missing or wrong admin token, accepts the right one', async () => {
    expect((await request(gw.app).get('/admin/models')).status).toBe(401);
    expect((await request(gw.app).get('/admin/models').set('Authorization', `Bearer ${ADMIN_TOKEN}x`)).status).toBe(401);
    expect((await request(gw.app).get('/admin/models').set('Authorization', `Bearer ${ADMIN_TOKEN}`)).status).toBe(200);
  });

  it('the admin token does not work as an API key', async () => {
    expect((await models(`Bearer ${ADMIN_TOKEN}`)).status).toBe(401);
  });
});
