import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/errors.js';
import { asyncHandler } from '../../src/middleware/asyncHandler.js';
import { buildTestApp } from '../helpers/app.js';

function expectOpenAIError(body: unknown, code: string | null) {
  expect(body).toEqual({
    error: { message: expect.any(String), type: expect.any(String), param: null, code },
  });
}

const routes = Router();
routes.post('/echo', (req, res) => {
  res.json({ received: req.body });
});
routes.get('/boom', () => {
  throw new Error('secret internal detail: db password=hunter2');
});
routes.get(
  '/async-boom',
  asyncHandler(async () => {
    throw new Error('async failure');
  }),
);
routes.get('/teapot', () => {
  throw new ApiError(429, 'Slow down', 'rate_limit_error', 'rate_limit_exceeded', null, { 'Retry-After': '7' });
});

describe('error handling (OpenAI format)', () => {
  const { app } = buildTestApp({ routes: [routes] });

  it('invalid JSON -> 400 JSON error, not HTML', async () => {
    const res = await request(app).post('/echo').set('Content-Type', 'application/json').send('{"messages": [');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expectOpenAIError(res.body, 'invalid_json');
    expect(res.body.error.type).toBe('invalid_request_error');
  });

  it('top-level JSON primitive -> 400', async () => {
    const res = await request(app).post('/echo').set('Content-Type', 'application/json').send('"just a string"');
    expect(res.status).toBe(400);
    expectOpenAIError(res.body, 'invalid_json');
  });

  it('body over the default 2 MB limit -> 413', async () => {
    const big = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024 + 10) }] });
    const res = await request(app).post('/echo').set('Content-Type', 'application/json').send(big);
    expect(res.status).toBe(413);
    expectOpenAIError(res.body, 'request_too_large');
  });

  it('body limit is configurable', async () => {
    const { app: small } = buildTestApp({ env: { BODY_LIMIT: '1kb' }, routes: [routes] });
    const ok = await request(small).post('/echo').send({ a: 'x'.repeat(500) });
    expect(ok.status).toBe(200);
    const tooBig = await request(small).post('/echo').send({ a: 'x'.repeat(2000) });
    expect(tooBig.status).toBe(413);
  });

  it('valid JSON is parsed', async () => {
    const res = await request(app).post('/echo').send({ hello: 'world' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: { hello: 'world' } });
  });

  it('unknown route -> 404 in OpenAI format', async () => {
    const res = await request(app).post('/v1/nope');
    expect(res.status).toBe(404);
    expectOpenAIError(res.body, 'unknown_url');
    expect(res.body.error.message).toBe('Invalid URL (POST /v1/nope)');
  });

  it('unexpected errors -> generic 500 without leaking details', async () => {
    for (const path of ['/boom', '/async-boom']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(500);
      expectOpenAIError(res.body, 'internal_error');
      expect(JSON.stringify(res.body)).not.toMatch(/hunter2|async failure/);
    }
  });

  it('ApiError keeps status, code and headers', async () => {
    const res = await request(app).get('/teapot');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.body).toEqual({
      error: { message: 'Slow down', type: 'rate_limit_error', param: null, code: 'rate_limit_exceeded' },
    });
  });

  it('error responses carry the request id', async () => {
    const res = await request(app).post('/echo').set('x-request-id', 'req-123').set('Content-Type', 'application/json').send('{');
    expect(res.headers['x-request-id']).toBe('req-123');
  });
});
