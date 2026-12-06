import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { isValidRequestId } from '../../src/middleware/requestId.js';
import { buildTestApp } from '../helpers/app.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('request ids', () => {
  const { app } = buildTestApp();

  it('generates a UUID when none is sent', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(UUID);
  });

  it('generates a different id for each request', async () => {
    const a = await request(app).get('/health');
    const b = await request(app).get('/health');
    expect(a.headers['x-request-id']).not.toBe(b.headers['x-request-id']);
  });

  it('reuses a valid incoming id', async () => {
    const res = await request(app).get('/health').set('x-request-id', 'trace-abc_123.4:5');
    expect(res.headers['x-request-id']).toBe('trace-abc_123.4:5');
  });

  it.each([
    ['too long', 'a'.repeat(129)],
    ['spaces', 'has spaces'],
    ['injection attempt', 'abc\\r\\nSet-Cookie:x'],
    ['json', '{"a":1}'],
  ])('replaces an invalid incoming id (%s)', async (_label, bad) => {
    const res = await request(app).get('/health').set('x-request-id', bad);
    expect(res.headers['x-request-id']).toMatch(UUID);
  });

  it('validator rejects non-strings and empty', () => {
    expect(isValidRequestId(undefined)).toBe(false);
    expect(isValidRequestId('')).toBe(false);
    expect(isValidRequestId(['a', 'b'])).toBe(false);
  });

  it('logs include the request id', async () => {
    const { app: logged, lines } = buildTestApp();
    await request(logged).get('/v1/missing').set('x-request-id', 'log-check-1');
    const line = lines().map((l) => JSON.parse(l) as { requestId?: string }).find((l) => l.requestId === 'log-check-1');
    expect(line).toBeDefined();
  });
});
