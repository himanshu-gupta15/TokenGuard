import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { buildTestApp, downCheck, hangingCheck, upCheck } from '../helpers/app.js';

describe('GET /', () => {
  it('describes the gateway instead of returning 404', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'TokenGuard', status: 'ok', endpoints: { health: '/health' } });
  });
});

describe('GET /health (liveness)', () => {
  it('is 200 even when every dependency is down', async () => {
    const { app } = buildTestApp({ checks: [downCheck('redis'), downCheck('postgres', true)] });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('stays 200 while draining', async () => {
    const { app, lifecycle } = buildTestApp();
    lifecycle.startDraining();
    expect((await request(app).get('/health')).status).toBe(200);
  });
});

describe('GET /ready (readiness)', () => {
  it('is ready when all components are up', async () => {
    const { app } = buildTestApp({ checks: [upCheck('redis'), upCheck('postgres', true), upCheck('qdrant')] });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(Object.keys(res.body.components)).toEqual(['redis', 'postgres', 'qdrant']);
    expect(res.body.components.redis).toMatchObject({ status: 'up', critical: false });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('reports degraded (200) when a non-critical component is down', async () => {
    const { app } = buildTestApp({ checks: [downCheck('redis'), upCheck('postgres', true), downCheck('qdrant')] });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('degraded');
    expect(res.body.components.redis).toMatchObject({ status: 'down', error: 'unavailable' });
    expect(res.body.components.qdrant.status).toBe('down');
    expect(res.body.components.postgres.status).toBe('up');
  });

  it('is 503 not_ready when a critical component is down', async () => {
    const { app } = buildTestApp({ checks: [upCheck('redis'), downCheck('postgres', true)] });
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not_ready');
  });

  it('does not leak error details in the response', async () => {
    const { app, lines } = buildTestApp({ checks: [downCheck('postgres', true)] });
    const res = await request(app).get('/ready');
    expect(JSON.stringify(res.body)).not.toContain('connection refused');
    expect(lines().some((l) => l.includes('readiness check failed'))).toBe(true);
  });

  it('times out a hanging check instead of hanging the probe', async () => {
    const { app } = buildTestApp({
      env: { READY_CHECK_TIMEOUT_MS: '100' },
      checks: [hangingCheck('qdrant'), upCheck('postgres', true)],
    });
    const started = Date.now();
    const res = await request(app).get('/ready');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.status).toBe(200);
    expect(res.body.components.qdrant).toMatchObject({ status: 'down', error: 'timeout' });
  });

  it('is 503 draining during shutdown', async () => {
    const { app, lifecycle } = buildTestApp();
    lifecycle.startDraining();
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('draining');
  });

  it('other routes get 503 + Connection: close while draining', async () => {
    const { app, lifecycle } = buildTestApp();
    lifecycle.startDraining();
    const res = await request(app).post('/v1/chat/completions').send({});
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('server_shutting_down');
    expect(res.headers['connection']).toBe('close');
  });
});
