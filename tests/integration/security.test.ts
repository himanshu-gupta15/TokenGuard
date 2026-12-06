import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/app.js';

describe('security middleware', () => {
  it('sets helmet headers and hides x-powered-by', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('CORS: no origins configured -> no CORS headers', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('CORS: only allowed origins are echoed', async () => {
    const { app } = buildTestApp({ env: { CORS_ORIGINS: 'https://app.example' } });
    const ok = await request(app).get('/health').set('Origin', 'https://app.example');
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example');
    const bad = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('logging hygiene', () => {
  it('never logs Authorization headers, request bodies or query strings', async () => {
    const routes = Router();
    routes.post('/v1/echo', (req, res) => {
      req.log.info({ headers: req.headers }, 'handler saw headers'); // a careless log line
      res.json({ ok: true });
    });
    const { app, lines } = buildTestApp({ routes: [routes] });
    await request(app)
      .post('/v1/echo?api_key=tg_live_querysecret')
      .set('Authorization', 'Bearer tg_live_supersecretkey123')
      .send({ messages: [{ role: 'user', content: 'my private prompt text' }] });
    const output = lines().join('\n');
    expect(output.length).toBeGreaterThan(0);
    expect(output).not.toContain('tg_live_supersecretkey123');
    expect(output).not.toContain('tg_live_querysecret');
    expect(output).not.toContain('my private prompt text');
    expect(output).toContain('[REDACTED]');
  });
});
