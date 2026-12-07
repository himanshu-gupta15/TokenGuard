/** Graceful shutdown with streams still open after SHUTDOWN_TIMEOUT_MS. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { gracefulShutdown } from '../../src/lifecycle.js';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { SseParser } from '../../src/streaming/sseParser.js';
import { captureLogger } from '../helpers/app.js';
import { buildGateway, listen } from '../helpers/gateway.js';

let mock: RunningMock;
beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});

const words = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ');

async function setup() {
  mock.reset();
  const gw = await buildGateway({ mockUrl: mock.url });
  const http = await listen(gw.app);
  const post = (body: object) =>
    fetch(`${http.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gw.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-small', stream: true, messages: [{ role: 'user', content: 'hi' }], ...body }),
    });
  const shutdown = () => gracefulShutdown({ server: http.server, lifecycle: gw.lifecycle, logger: captureLogger().logger, timeoutMs: 200, hooks: [] });
  return { gw, post, shutdown };
}

describe('shutdown with open streams', () => {
  it('a stream that outlasts the shutdown timeout gets an error event and [DONE] before the connection closes', async () => {
    const { gw, post, shutdown } = await setup();
    const res = await post({ mock: { content: words, token_delay_ms: 50 } });
    const reader = res.body!.getReader();
    let raw = '';
    while ((raw.match(/data: /g)?.length ?? 0) < 3) raw += new TextDecoder().decode((await reader.read()).value);

    const result = shutdown();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += new TextDecoder().decode(value);
    }
    expect((await result).forced).toBe(true);

    const data = new SseParser().push(raw).map((e) => e.data);
    expect(data.at(-1)).toBe('[DONE]');
    expect(JSON.parse(data.at(-2)!)).toEqual({
      error: {
        message: 'The server is shutting down; the response is incomplete. Please retry.',
        type: 'service_unavailable_error',
        param: null,
        code: 'server_shutting_down',
      },
    });
    expect(data.length).toBeLessThan(200); // it really was cut short
    await vi.waitFor(() => expect(mock.stats.closedEarly).toBe(1)); // upstream aborted too
    expect(gw.lines().some((l) => l.includes('"status":"server_shutdown"'))).toBe(true);
  });

  it('a stream still waiting for its first token gets a JSON 503', async () => {
    const { post, shutdown } = await setup();
    const pending = post({ mock: { latency_ms: 5000 } });
    await vi.waitFor(() => expect(mock.counts['/v1/chat/completions']).toBe(1));
    const result = shutdown();
    const res = await pending;
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('server_shutting_down');
    expect((await result).forced).toBe(true);
  });

  it('a stream that finishes within the timeout is left alone', async () => {
    const { post, shutdown } = await setup();
    const res = await post({ mock: { content: 'short answer', token_delay_ms: 20 } });
    const result = shutdown();
    const raw = await res.text();
    expect(raw).not.toContain('server_shutting_down');
    expect(raw.endsWith('data: [DONE]\n\n')).toBe(true);
    expect((await result).forced).toBe(false);
  });
});
