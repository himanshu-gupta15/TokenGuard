/** Super-admin API for the web app: models (route order), prices, platform usage. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildAccountsGateway, type AccountsGateway, type Browser } from '../helpers/accounts.js';

let mock: RunningMock;
let gw: AccountsGateway;
let root: Browser;
let user: Browser;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  gw = await buildAccountsGateway({ mockUrl: mock.url });
  root = await gw.login('root', { superAdmin: true });
  user = await gw.login('user');
});

const route = (upstream: string) => ({ provider: 'mock', upstream_model: upstream, context_window: 8192 });

describe('super admin catalog', () => {
  it('every super route is a 404 for normal users', async () => {
    for (const res of [
      await user.get('/api/super/models'),
      await user.put('/api/super/models/x', { routes: [route('a')] }),
      await user.get('/api/super/prices'),
      await user.post('/api/super/prices', { provider: 'mock', upstream_model: 'a', input_per_mtok: 1, output_per_mtok: 1 }),
      await user.get('/api/super/stats'),
    ]) {
      expect(res.status).toBe(404);
    }
    expect(gw.store.models.has('x')).toBe(false);
  });

  it('reorders a fallback chain and takes effect at once', async () => {
    const put = await root.put('/api/super/models/team/chain-x', { enabled: true, routes: [route('mock-a'), route('mock-b')] });
    expect(put.status).toBe(200);
    expect(put.body.routes.map((r: { upstream_model: string }) => r.upstream_model)).toEqual(['mock-a', 'mock-b']);
    const reordered = await root.put('/api/super/models/team/chain-x', { enabled: true, routes: [route('mock-b'), route('mock-a')] });
    expect(reordered.body.routes.map((r: { upstream_model: string }) => r.upstream_model)).toEqual(['mock-b', 'mock-a']);
    const list = await root.get('/api/super/models');
    expect(list.body.data.find((m: { id: string }) => m.id === 'team/chain-x').routes[0].upstream_model).toBe('mock-b');
    // The gateway now serves the new primary.
    const res = await (await import('supertest')).default(gw.app).post('/v1/chat/completions').set('authorization', `Bearer ${gw.apiKey}`).send({ model: 'team/chain-x', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.headers['x-tokenguard-model']).toBe('mock-b');
    expect((await root.put('/api/super/models/auto', { routes: [route('a')] })).status).toBe(400);
    expect((await root.put('/api/super/models/x', { routes: [] })).status).toBe(400);
    expect(gw.accounts.auditLog.filter((e) => e.action === 'model.upsert').map((e) => [e.actorType, e.targetId])).toEqual([
      ['user', 'team/chain-x'],
      ['user', 'team/chain-x'],
    ]);
  });

  it('adds prices (append-only, never back-dated) and lists their history', async () => {
    const later = new Date(Date.now() + 3600_000).toISOString();
    expect((await root.post('/api/super/prices', { provider: 'mock', upstream_model: 'priced', input_per_mtok: 1, output_per_mtok: 2 })).status).toBe(201);
    expect((await root.post('/api/super/prices', { provider: 'mock', upstream_model: 'priced', input_per_mtok: 3, output_per_mtok: 4, effective_from: later })).status).toBe(201);
    const past = await root.post('/api/super/prices', { provider: 'mock', upstream_model: 'priced', input_per_mtok: 1, output_per_mtok: 1, effective_from: '2020-01-01T00:00:00Z' });
    expect(past.status).toBe(400);
    const dup = await root.post('/api/super/prices', { provider: 'mock', upstream_model: 'priced', input_per_mtok: 9, output_per_mtok: 9, effective_from: later });
    expect(dup.status).toBe(409);
    const history = await root.get('/api/super/prices?provider=mock&upstream_model=priced');
    expect(history.body.data.map((p: { input_per_mtok: number }) => p.input_per_mtok)).toEqual([1, 3]);
    expect(gw.accounts.auditLog.filter((e) => e.action === 'price.add')).toHaveLength(2);
  });

  it('platform usage covers every org; one org with tenant_id', async () => {
    const owner = await gw.login('owner');
    const orgId = (await owner.post('/api/app/orgs', { name: 'Busy' })).body.id;
    const key = await owner.post(`/api/app/orgs/${orgId}/keys`, { name: 'k' });
    const supertest = (await import('supertest')).default;
    await supertest(gw.app).post('/v1/chat/completions').set('authorization', `Bearer ${key.body.key}`).send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    await supertest(gw.app).post('/v1/chat/completions').set('authorization', `Bearer ${gw.apiKey}`).send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    await gw.usageEvents(2);
    expect((await root.get('/api/super/stats')).body.totals.requests).toBe(2);
    expect((await root.get(`/api/super/stats?tenant_id=${orgId}`)).body.totals.requests).toBe(1);
    expect((await root.get('/api/super/stats?tenant_id=00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });
});
