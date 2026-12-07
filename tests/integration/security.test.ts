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

describe('client address (TRUST_PROXY)', () => {
  const ipOf = async (trust: string, xff: string) => {
    const routes = Router();
    routes.get('/whoami', (req, res) => {
      res.json({ ip: req.ip });
    });
    const { app } = buildTestApp({ env: { TRUST_PROXY: trust }, routes: [routes] });
    return (await request(app).get('/whoami').set('X-Forwarded-For', xff)).body.ip as string;
  };

  it('ignores X-Forwarded-For by default', async () => {
    expect(await ipOf('false', '6.6.6.6')).not.toBe('6.6.6.6');
  });

  it('with one trusted hop, takes the address the load balancer added, not what the client wrote', async () => {
    expect(await ipOf('1', '6.6.6.6, 203.0.113.7')).toBe('203.0.113.7');
  });

  it('with trusted subnets, skips only those proxies', async () => {
    expect(await ipOf('loopback, 10.0.0.0/8', '6.6.6.6, 203.0.113.7, 10.1.2.3')).toBe('203.0.113.7');
  });

  it('"true" believes the client (refused in production)', async () => {
    expect(await ipOf('true', '6.6.6.6, 203.0.113.7')).toBe('6.6.6.6');
  });
});

describe('client address from the web proxy (WEB_PROXY_SECRET)', () => {
  const SECRET = 's'.repeat(40);
  const whoami = (env: NodeJS.ProcessEnv) => {
    const routes = Router();
    routes.get('/whoami', (req, res) => {
      res.json({ ip: req.ip, headers: Object.keys(req.headers) });
    });
    return buildTestApp({ env, routes: [routes] }).app;
  };
  const ask = (app: ReturnType<typeof whoami>, headers: Record<string, string>) => {
    let r = request(app).get('/whoami');
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    return r.then((res) => res.body as { ip: string; headers: string[] });
  };

  it('uses the forwarded browser address when the secret matches', async () => {
    const app = whoami({ WEB_PROXY_SECRET: SECRET, TRUST_PROXY: '1' });
    const res = await ask(app, { 'x-tokenguard-proxy-secret': SECRET, 'x-tokenguard-client-ip': '203.0.113.9', 'x-forwarded-for': '198.51.100.1' });
    expect(res.ip).toBe('203.0.113.9');
    // Neither header reaches the routes.
    expect(res.headers).not.toContain('x-tokenguard-proxy-secret');
    expect(res.headers).not.toContain('x-tokenguard-client-ip');
    expect((await ask(app, { 'x-tokenguard-proxy-secret': SECRET, 'x-tokenguard-client-ip': '2001:db8::1' })).ip).toBe('2001:db8::1');
  });

  it('ignores the claimed address with a wrong, missing or unconfigured secret, or a malformed address', async () => {
    const app = whoami({ WEB_PROXY_SECRET: SECRET, TRUST_PROXY: '1' });
    const lb = { 'x-forwarded-for': '198.51.100.1' };
    expect((await ask(app, { ...lb, 'x-tokenguard-proxy-secret': 'x'.repeat(40), 'x-tokenguard-client-ip': '6.6.6.6' })).ip).toBe('198.51.100.1');
    expect((await ask(app, { ...lb, 'x-tokenguard-proxy-secret': `${SECRET}x`, 'x-tokenguard-client-ip': '6.6.6.6' })).ip).toBe('198.51.100.1');
    expect((await ask(app, { ...lb, 'x-tokenguard-client-ip': '6.6.6.6' })).ip).toBe('198.51.100.1');
    expect((await ask(app, { ...lb, 'x-tokenguard-proxy-secret': SECRET, 'x-tokenguard-client-ip': 'not-an-ip' })).ip).toBe('198.51.100.1');
    expect((await ask(app, { ...lb, 'x-tokenguard-proxy-secret': SECRET, 'x-tokenguard-client-ip': '1.2.3.4, 5.6.7.8' })).ip).toBe('198.51.100.1');
    const unconfigured = whoami({ TRUST_PROXY: '1' });
    const res = await ask(unconfigured, { ...lb, 'x-tokenguard-proxy-secret': SECRET, 'x-tokenguard-client-ip': '6.6.6.6' });
    expect(res.ip).toBe('198.51.100.1');
    expect(res.headers).not.toContain('x-tokenguard-proxy-secret');
  });

  it('the secret must be at least 32 characters', () => {
    expect(() => buildTestApp({ env: { WEB_PROXY_SECRET: 'short' } })).toThrow(/WEB_PROXY_SECRET/);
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
