/**
 * Error reporting end to end, against a local fake Sentry (never the real one): only unexpected
 * errors are sent, and what is sent carries no secrets, prompts or personal data.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import * as Sentry from '@sentry/node';
import { Router } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/errors.js';
import { initSentry } from '../../src/observability/sentry.js';
import { buildTestApp, captureLogger } from '../helpers/app.js';

let ingest: Server;
const envelopes: string[] = [];
let dsn = '';

beforeAll(async () => {
  ingest = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      envelopes.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString('utf8'));
      res.writeHead(200).end('{}');
    });
  });
  await new Promise<void>((r) => ingest.listen(0, '127.0.0.1', r));
  dsn = `http://publickey@127.0.0.1:${(ingest.address() as AddressInfo).port}/1`;
});
afterAll(async () => {
  await Sentry.close(2000);
  await new Promise((r) => ingest.close(r));
});

describe('Sentry reporting', () => {
  it('is off without a DSN', () => {
    expect(initSentry({ dsn: undefined, environment: 'test', release: undefined }, captureLogger().logger)).toBeNull();
  });

  it('sends unexpected errors only, scrubbed', async () => {
    const sentry = initSentry({ dsn, environment: 'test', release: 'abc123' }, captureLogger().logger);
    if (!sentry) throw new Error('expected Sentry to start');
    const routes = Router();
    routes.post('/v1/boom/:id', () => {
      throw new Error('upstream refused tg_live_SECRETKEY123 for asha@example.com');
    });
    routes.get('/v1/client-error', () => {
      throw new ApiError(400, 'bad input', 'invalid_request_error', 'bad');
    });
    routes.get('/v1/outage', () => {
      throw new ApiError(503, 'redis down', 'service_unavailable_error', 'unavailable');
    });
    const { app } = buildTestApp({ routes: [routes], reportError: sentry.report });

    const boom = await request(app)
      .post('/v1/boom/0b7f3c2a-1b2c-4d5e-8f90-123456789abc?api_key=tg_live_QUERYSECRET')
      .set('Authorization', 'Bearer tg_live_HEADERSECRET')
      .set('Cookie', '__Host-tg_session=COOKIESECRET')
      .send({ messages: [{ role: 'user', content: 'PROMPTSECRET' }] });
    expect(boom.status).toBe(500);
    expect(boom.body.error.message).not.toContain('SECRETKEY');
    expect((await request(app).get('/v1/client-error')).status).toBe(400);
    expect((await request(app).get('/v1/outage')).status).toBe(503);
    await sentry.flush();

    const sent = envelopes.join('\n');
    const events = sent.split('\n').filter((l) => l.includes('"exception"'));
    expect(events).toHaveLength(1);
    expect(sent).toContain('upstream refused [api_key] for [email]');
    expect(sent).toContain('"route":"/v1/boom/:id"');
    expect(sent).toContain('"release":"abc123"');
    for (const secret of ['SECRETKEY123', 'asha@example.com', 'QUERYSECRET', 'HEADERSECRET', 'COOKIESECRET', 'PROMPTSECRET', '0b7f3c2a-1b2c']) {
      expect(sent, secret).not.toContain(secret);
    }
  });

  it('a reporter that throws does not break the response', async () => {
    const routes = Router();
    routes.get('/v1/boom', () => {
      throw new Error('x');
    });
    const { app } = buildTestApp({
      routes: [routes],
      reportError: () => {
        throw new Error('reporter down');
      },
    });
    const res = await request(app).get('/v1/boom');
    expect(res.status).toBe(500);
    expect(res.body.error.type).toBe('server_error');
  });
});
