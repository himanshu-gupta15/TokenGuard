import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { toProviderError } from '../../src/providers/http.js';
import { GatewayTimeout } from '../../src/reliability/timeouts.js';
import { buildGateway } from '../helpers/gateway.js';

const live = new AbortController().signal;

describe('provider error classification', () => {
  it('undici connect timeout -> timeout (connect)', () => {
    const err = toProviderError('groq', Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }), live, 'x');
    expect(err).toMatchObject({ kind: 'timeout', timeoutPhase: 'connect' });
  });

  it('our own timeouts are timeouts with their phase; any other abort is a client abort', () => {
    for (const phase of ['ttft', 'idle', 'attempt', 'request'] as const) {
      const c = new AbortController();
      c.abort(new GatewayTimeout(phase));
      expect(toProviderError('mock', new Error('aborted'), c.signal, 'x')).toMatchObject({ kind: 'timeout', timeoutPhase: phase });
    }
    const client = new AbortController();
    client.abort();
    expect(toProviderError('mock', new Error('aborted'), client.signal, 'x').kind).toBe('aborted');
  });

  it('socket errors are network errors and name the code, not the URL or key', () => {
    const err = toProviderError('mock', Object.assign(new Error('other side closed http://x?key=sk-123'), { code: 'UND_ERR_SOCKET' }), live, 'connection dropped');
    expect(err).toMatchObject({ kind: 'network', message: 'connection dropped (UND_ERR_SOCKET)' });
  });
});

describe('connect timeout end to end', () => {
  it('an unreachable provider address fails fast with provider_timeout', async (ctx) => {
    // 10.255.255.1 is non-routable: SYN packets are dropped, so only the connect timeout ends the wait.
    const gw = await buildGateway({
      env: { MOCK_PROVIDER_URL: 'http://10.255.255.1:81/v1', PROVIDER_CONNECT_TIMEOUT_MS: '300', RETRY_MAX_RETRIES: '0', PROVIDER_TIMEOUT_MS: '10000' },
    });
    const started = Date.now();
    const res = await request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${gw.apiKey}`).send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    // Some networks reject the address immediately (no route) instead of dropping packets.
    if (res.body.error?.code === 'provider_unreachable') ctx.skip();
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_timeout');
    expect(res.body.error.message).toContain('did not respond in time');
    expect(Date.now() - started).toBeLessThan(5000); // far below the 10 s attempt timeout
    expect(gw.lines().join('\n')).toContain('"reason":"timeout (connect)"');
  }, 10_000);
});
