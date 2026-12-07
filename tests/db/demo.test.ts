/**
 * Public demo against Postgres and Redis: the demo org is stored once with its settings, and the
 * per-IP limits hold under concurrency (the Redis limiter is atomic).
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RedisRateLimiter } from '../../src/accounting/rateLimiter.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import { memoryAccounting } from '../../src/gateway.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildGateway, type TestGateway } from '../helpers/gateway.js';
import { prisma, redis, resetDatabases } from './helpers.js';

const ORIGIN = 'https://app.tokenguard.test';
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
  gw = await buildGateway({
    mockUrl: mock.url,
    store: new PrismaStore(prisma),
    accounting: { ...memoryAccounting(), rateLimiter: new RedisRateLimiter(redis) },
    env: { DEMO_MODE: 'true', WEB_ORIGINS: ORIGIN, TRUST_PROXY: '1', DEMO_MODELS: 'mock-small', DEMO_RPM_PER_IP: '3', DEMO_DAILY_PER_IP: '100', DEMO_MONTHLY_BUDGET_USD: '2.5' },
  });
});

const ask = (ip: string, content = 'hi') =>
  request(gw.app).post('/api/demo/chat').set('origin', ORIGIN).set('x-forwarded-for', ip).send({ model: 'mock-small', messages: [{ role: 'user', content }] });

describe('demo (Postgres + Redis)', () => {
  it('concurrent first requests create one demo org, stored with its budget and redaction on', async () => {
    const results = await Promise.all(['198.51.100.1', '198.51.100.2', '198.51.100.3'].map((ip) => ask(ip)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const orgs = (await gw.store.listTenants()).filter((t) => t.name === 'Public demo');
    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({ monthlyBudgetUsd: 2.5, piiEnabled: true, status: 'active' });
  });

  it('20 concurrent requests from one IP at 3 per minute: exactly 3 get through', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => ask('203.0.113.50', `q${i}`)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(17);
    expect(mock.requests).toHaveLength(3);
    // Limiter keys hold a hash, never the IP.
    expect((await redis.keys('*')).join('\n')).not.toContain('203.0.113.50');
  });

  it('the kill switch works through Postgres', async () => {
    expect((await ask('192.0.2.1')).status).toBe(200);
    const org = await gw.store.findTenantByName('Public demo');
    await gw.store.setTenantStatus(org!.id, 'disabled');
    expect((await ask('192.0.2.1', 'again')).status).toBe(503);
  });
});
