/**
 * Streaming end to end: real HTTP server, real mock provider, fetch as the client (so chunks
 * arrive as they are sent and the client can disconnect mid-stream).
 */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { SseParser } from '../../src/streaming/sseParser.js';
import { buildGateway, listen, MOCK_PROVIDER_KEY, type BuildOptions, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;
let server: { url: string; close: () => Promise<void> } | null = null;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
afterEach(async () => {
  await server?.close();
  server = null;
});

async function start(env: NodeJS.ProcessEnv = {}, options: Omit<BuildOptions, 'mockUrl' | 'env'> = {}): Promise<void> {
  mock.reset();
  gw = await buildGateway({ mockUrl: mock.url, env, ...options });
  server = await listen(gw.app);
}

const hi = [{ role: 'user', content: 'Say hi' }];
const chatCount = () => mock.counts['/v1/chat/completions'] ?? 0;

function post(body: object, signal?: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${server!.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gw.apiKey}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ stream: true, messages: hi, ...body }),
    signal,
  });
}

interface Chunk {
  choices?: { index: number; delta: { role?: string; content?: string; tool_calls?: unknown[] }; finish_reason: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number };
  error?: { message: string; type: string; code: string; param: null };
}

/** Reads the whole SSE body: raw text, data payloads, and parsed JSON chunks (not [DONE]). */
async function readSse(res: Response): Promise<{ raw: string; data: string[]; chunks: Chunk[]; text: string }> {
  const raw = await res.text();
  const data = new SseParser().push(raw).map((e) => e.data);
  const chunks = data.filter((d) => d !== '[DONE]').map((d) => JSON.parse(d) as Chunk);
  const text = chunks.map((c) => c.choices?.[0]?.delta.content ?? '').join(''); // error events have no choices
  return { raw, data, chunks, text };
}

const finishedLog = () => {
  const line = gw.lines().find((l) => l.includes('chat completion finished'));
  return line ? (JSON.parse(line) as Record<string, unknown>) : undefined;
};

describe('streaming: happy path', () => {
  it('sends SSE headers, OpenAI chunks and ends with [DONE]; never compressed', async () => {
    await start();
    const res = await post({ model: 'mock-small', mock: { content: 'one two three' } }, undefined, { 'accept-encoding': 'gzip, br' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('connection')).toBe('keep-alive');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('x-tokenguard-provider')).toBe('mock');
    expect(res.headers.get('x-tokenguard-model')).toBe('mock-small-upstream');
    expect(res.headers.get('x-tokenguard-retries')).toBe('0');
    expect(res.headers.get('x-tokenguard-fallback')).toBe('false');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    const { data, chunks, text } = await readSse(res);
    expect(data.at(-1)).toBe('[DONE]');
    expect(text).toBe('one two three');
    expect(chunks[0]?.choices?.[0]?.delta.role).toBe('assistant');
    expect(chunks.at(-1)?.choices?.[0]?.finish_reason).toBe('stop');
  });

  it('errors before the stream starts are normal JSON errors with the right status', async () => {
    await start();
    const res = await post({ model: 'no-such-model' });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('model_not_found');
  });

  it('random SSE split points from upstream: 25 seeds, content always intact', async () => {
    await start();
    const content = 'Grüße aus München 👋🏽 नमस्ते "quoted" \\ back\\slash and a long tail of words to cut';
    for (let seed = 1; seed <= 25; seed++) {
      const res = await post({ model: 'mock-small', mock: { content, split_sse: true, split_seed: seed } });
      const { data, text } = await readSse(res);
      expect(text, `seed ${seed}`).toBe(content);
      expect(data.at(-1)).toBe('[DONE]');
    }
  });

  it('asks the provider for usage even if the client did not, and hides the usage chunk from that client', async () => {
    await start();
    const { chunks } = await readSse(await post({ model: 'mock-small', mock: { content: 'a b c' } }));
    const upstream = mock.requests.at(-1)!.body as { stream_options?: { include_usage?: boolean } };
    expect(upstream.stream_options?.include_usage).toBe(true);
    expect(chunks.some((c) => c.usage)).toBe(false);
    expect(finishedLog()).toMatchObject({ status: 'ok', completionTokens: 3, usageEstimated: false });
  });

  it('forwards the usage chunk when the client asked for it', async () => {
    await start();
    const { chunks } = await readSse(
      await post({ model: 'mock-small', stream_options: { include_usage: true }, mock: { content: 'a b c' } }),
    );
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { completion_tokens: 3 } });
  });

  it('usage missing from the provider: tokens are estimated and marked usage_estimated', async () => {
    await start();
    await readSse(await post({ model: 'mock-small', mock: { content: 'Hello there friend', omit_usage: true } }));
    expect(finishedLog()).toMatchObject({ status: 'ok', usageEstimated: true, completionTokens: 3 });
    expect(finishedLog()?.promptTokens).toBeGreaterThan(0);
  });

  it('never logs the provider key or the prompt', async () => {
    await start();
    await readSse(await post({ model: 'mock-small', messages: [{ role: 'user', content: 'my secret prompt text' }] }));
    const logs = gw.lines().join('\n');
    expect(logs).not.toContain(MOCK_PROVIDER_KEY);
    expect(logs).not.toContain('my secret prompt text');
    expect(logs).not.toContain(gw.apiKey);
  });
});

describe('streaming: client disconnect', () => {
  it('aborts the upstream request and records client_cancelled with only the tokens produced so far', async () => {
    await start();
    const words = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
    const controller = new AbortController();
    const res = await post({ model: 'mock-small', mock: { content: words, token_delay_ms: 60 } }, controller.signal);
    const reader = res.body!.getReader();
    let received = '';
    while ((received.match(/data: /g)?.length ?? 0) < 4) received += new TextDecoder().decode((await reader.read()).value);
    controller.abort();

    // The gateway closed its connection to the provider: the mock saw the request end early.
    await vi.waitFor(() => expect(mock.stats.closedEarly).toBe(1), { timeout: 2000 });
    await vi.waitFor(() => expect(finishedLog()).toBeDefined());
    const log = finishedLog()!;
    expect(log.status).toBe('client_cancelled');
    expect(log.usageEstimated).toBe(true);
    expect(log.completionTokens as number).toBeGreaterThan(0);
    expect(log.completionTokens as number).toBeLessThan(20); // far fewer than the 40 the full answer has
    expect(gw.lines().some((l) => l.includes('client disconnected; upstream request aborted'))).toBe(true);
  });

  it('disconnect while waiting for the first token also aborts upstream', async () => {
    await start();
    const controller = new AbortController();
    const pending = post({ model: 'mock-small', mock: { latency_ms: 5000 } }, controller.signal).catch(() => 'aborted');
    await vi.waitFor(() => expect(chatCount()).toBe(1));
    controller.abort();
    expect(await pending).toBe('aborted');
    await vi.waitFor(() => expect(mock.stats.closedEarly).toBe(1));
    await vi.waitFor(() => expect(finishedLog()?.status).toBe('client_cancelled'));
  });
});

describe('streaming: failures after the first byte', () => {
  it('upstream drops after N chunks: N chunks, then an error event, then [DONE]; no fallback', async () => {
    await start();
    // "chain" has a second route, which must NOT be used once data was sent.
    const res = await post({ model: 'chain', mock: { scenario: 'midstream_fail', fail_after_chunks: 3, content: 'a b c d e f' } });
    expect(res.status).toBe(200);
    const { data, chunks, text } = await readSse(res); // completes: the connection is not left hanging
    expect(text).toBe('a b c');
    const error = chunks.at(-1)?.error;
    expect(error).toMatchObject({ type: 'server_error', code: 'provider_unreachable' });
    expect(error?.message).toContain('failed mid-stream');
    expect(data.at(-1)).toBe('[DONE]');
    expect(chatCount()).toBe(1);
    expect(finishedLog()).toMatchObject({ status: 'upstream_failed_midstream', errorCode: 'provider_unreachable' });
  });

  it('upstream goes silent mid-stream: idle timeout -> error event, upstream aborted', async () => {
    await start({ STREAM_IDLE_TIMEOUT_MS: '300' });
    const started = Date.now();
    const { chunks, data, text } = await readSse(await post({ model: 'mock-small', mock: { scenario: 'stall', fail_after_chunks: 2, content: 'a b c d' } }));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(text).toBe('a b');
    expect(chunks.at(-1)?.error).toMatchObject({ code: 'provider_timeout' });
    expect(data.at(-1)).toBe('[DONE]');
    await vi.waitFor(() => expect(mock.stats.closedEarly).toBe(1));
  });

  it('a malformed chunk mid-stream: chunks so far, then an error event, then [DONE]; no fallback', async () => {
    await start();
    const res = await post({ model: 'chain', mock: { scenario: 'malformed_midstream', fail_after_chunks: 2, content: 'a b c d' } });
    expect(res.status).toBe(200);
    const { data, chunks, text } = await readSse(res);
    expect(text).toBe('a b');
    expect(chunks.at(-1)?.error).toMatchObject({ type: 'server_error', code: 'provider_malformed_response' });
    expect(chunks.at(-1)?.error?.message).toContain('failed mid-stream');
    expect(data.at(-1)).toBe('[DONE]');
    expect(chatCount()).toBe(1);
  });

  it('the total request timeout also ends a long stream cleanly', async () => {
    await start({ REQUEST_TIMEOUT_MS: '500' });
    const words = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
    const { chunks, data } = await readSse(await post({ model: 'mock-small', mock: { content: words, token_delay_ms: 50 } }));
    expect(chunks.at(-1)?.error).toMatchObject({ code: 'request_timeout' });
    expect(data.at(-1)).toBe('[DONE]');
  });

  it('a Gemini stream that drops mid-way also ends with an error event', async () => {
    await start();
    const { chunks, text } = await readSse(await post({ model: 'gemini-mock-midstream-fail' }));
    expect(text).toBe('Hello from');
    expect(chunks.at(-1)?.error?.code).toBe('provider_unreachable');
  });
});

describe('streaming: before the first byte (retry and fallback still possible)', () => {
  it('hang until the TTFT timeout, then fall back to the next route', async () => {
    await start({ STREAM_TTFT_TIMEOUT_MS: '300', RETRY_MAX_RETRIES: '0' });
    const res = await post({ model: 'chain', mock: { scenario: 'stall', fail_after_chunks: 0, target_models: ['mock-a'], content: 'from b' } });
    expect(res.headers.get('x-tokenguard-fallback')).toBe('true');
    expect(res.headers.get('x-tokenguard-model')).toBe('mock-b');
    expect((await readSse(res)).text).toBe('from b');
    expect(mock.stats.closedEarly).toBe(1); // the stalled attempt was aborted
  });

  it('every route hangs: a JSON 502 (nothing was sent yet), not a broken stream', async () => {
    await start({ STREAM_TTFT_TIMEOUT_MS: '200', RETRY_MAX_RETRIES: '0' });
    const res = await post({ model: 'chain', mock: { scenario: 'stall', fail_after_chunks: 0 } });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('all_providers_failed');
    expect(body.error.message).toContain('mock/mock-a (timeout (ttft))');
    expect(body.error.message).toContain('mock/mock-b (timeout (ttft))');
  });

  it('heartbeats keep the connection alive while waiting; fallback still works after them', async () => {
    await start({ STREAM_HEARTBEAT_MS: '100', STREAM_TTFT_TIMEOUT_MS: '450', RETRY_MAX_RETRIES: '0' });
    const res = await post({ model: 'chain', mock: { scenario: 'stall', fail_after_chunks: 0, target_models: ['mock-a'], content: 'late answer' } });
    expect(res.status).toBe(200);
    const { raw, text, data } = await readSse(res);
    expect(raw.startsWith(': ping\n\n')).toBe(true);
    expect(text).toBe('late answer');
    expect(data.at(-1)).toBe('[DONE]');
  });

  it('heartbeat mid-stream when upstream is slow between chunks', async () => {
    await start({ STREAM_HEARTBEAT_MS: '80' });
    const { raw, text } = await readSse(await post({ model: 'mock-small', mock: { content: 'slow words', token_delay_ms: 250 } }));
    expect(text).toBe('slow words');
    expect(raw).toMatch(/data: .*\n\n: ping\n\n/);
  });

  it('malformed first event falls back to the next route', async () => {
    await start();
    const res = await post({ model: 'chain', mock: { scenario: 'malformed', target_models: ['mock-a'], content: 'ok from b' } });
    expect(res.headers.get('x-tokenguard-fallback')).toBe('true');
    expect((await readSse(res)).text).toBe('ok from b');
  });

  it('429 with Retry-After: waits that long, retries, then streams', async () => {
    await start();
    const started = Date.now();
    const res = await post({ model: 'mock-small', mock: { scenario: 'error', status: 429, retry_after: 0.4, times: 1, key: 'rl-1', content: 'after wait' } });
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(390);
    expect(res.headers.get('x-tokenguard-retries')).toBe('1');
    expect((await readSse(res)).text).toBe('after wait');
    expect(chatCount()).toBe(2);
  });

  it('429 with a Retry-After above the cap is not waited for', async () => {
    await start({ RETRY_AFTER_MAX_MS: '1000' });
    const started = Date.now();
    const res = await post({ model: 'mock-small', mock: { scenario: 'error', status: 429, retry_after: 30 } });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('provider_rate_limited');
    expect(chatCount()).toBe(1);
  });

  it('429 on the primary falls back to another provider (OpenAI-compatible -> Gemini, translated)', async () => {
    await start({ RETRY_MAX_RETRIES: '0' });
    const res = await post({ model: 'chain-to-gemini', mock: { scenario: 'error', status: 429 } });
    expect(res.headers.get('x-tokenguard-provider')).toBe('gemini');
    expect(res.headers.get('x-tokenguard-fallback')).toBe('true');
    const { text, chunks } = await readSse(res);
    expect(text).toBe('Hello from the mock Gemini provider.');
    expect(chunks.at(-1)?.choices?.[0]?.finish_reason).toBe('stop');
  });
});

describe('streaming: circuit breaker', () => {
  it('opens after repeated failures (skipping the provider), then half-opens and recovers', async () => {
    let now = Date.now();
    await start(
      { CIRCUIT_FAILURE_THRESHOLD: '2', CIRCUIT_COOLDOWN_MS: '10000', CIRCUIT_SUCCESS_THRESHOLD: '1', RETRY_MAX_RETRIES: '0' },
      { now: () => now },
    );
    for (let i = 0; i < 2; i++) {
      const res = await post({ model: 'mock-small', mock: { scenario: 'error', status: 503 } });
      expect(res.status).toBe(502);
      await res.text();
    }
    expect(gw.gateway.breaker.state('mock:global')).toBe('open');

    // Open: the provider is skipped immediately; it is not called at all.
    const before = chatCount();
    const skipped = await post({ model: 'mock-small' });
    expect(skipped.status).toBe(503);
    expect(skipped.headers.get('retry-after')).toBe('10');
    expect(((await skipped.json()) as { error: { code: string } }).error.code).toBe('providers_unavailable');
    expect(chatCount()).toBe(before);

    // After the cooldown one probe goes through; it succeeds and the circuit closes.
    now += 10_001;
    expect(gw.gateway.breaker.state('mock:global')).toBe('half_open');
    const probe = await post({ model: 'mock-small', mock: { content: 'recovered' } });
    expect(probe.status).toBe(200);
    expect((await readSse(probe)).text).toBe('recovered');
    expect(gw.gateway.breaker.state('mock:global')).toBe('closed');
    expect((await post({ model: 'mock-small' })).status).toBe(200);
  });

  it('an open circuit on the primary sends traffic straight to the fallback provider', async () => {
    await start({ CIRCUIT_FAILURE_THRESHOLD: '1', CIRCUIT_COOLDOWN_MS: '60000', RETRY_MAX_RETRIES: '0' });
    await (await post({ model: 'mock-small', mock: { scenario: 'error', status: 500 } })).text();
    const res = await post({ model: 'chain-to-gemini' });
    expect(res.headers.get('x-tokenguard-provider')).toBe('gemini');
    await res.text();
    expect(chatCount()).toBe(1); // only the failure; the mock route was skipped
  });

  it('mid-stream failures count against the provider too', async () => {
    await start({ CIRCUIT_FAILURE_THRESHOLD: '2', RETRY_MAX_RETRIES: '0' });
    for (let i = 0; i < 2; i++) {
      await readSse(await post({ model: 'mock-small', mock: { scenario: 'midstream_fail', fail_after_chunks: 1 } }));
    }
    expect(gw.gateway.breaker.state('mock:global')).toBe('open');
  });
});

describe('streaming: Gemini', () => {
  it('translates Gemini SSE into OpenAI chunks with finish_reason and usage', async () => {
    await start();
    const res = await post({ model: 'gemini-mock', stream_options: { include_usage: true } });
    expect(res.headers.get('x-tokenguard-provider')).toBe('gemini');
    const { chunks, text, data } = await readSse(res);
    expect(text).toBe('Hello from the mock Gemini provider.');
    expect(chunks[0]?.choices?.[0]?.delta.role).toBe('assistant');
    expect(chunks.find((c) => c.choices?.[0]?.finish_reason)?.choices?.[0]?.finish_reason).toBe('stop');
    expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
    expect(data.at(-1)).toBe('[DONE]');
    expect(mock.requests.at(-1)!.path).toBe('/v1beta/models/gemini-mock:streamGenerateContent');
  });

  it('tool calls stream as tool_calls deltas with finish_reason tool_calls', async () => {
    await start();
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }];
    const { chunks } = await readSse(await post({ model: 'gemini-mock', tools, tool_choice: 'required' }));
    expect(chunks[0]?.choices?.[0]?.delta.tool_calls).toMatchObject([{ index: 0, type: 'function', function: { name: 'get_weather' } }]);
    expect(chunks.at(-1)?.choices?.[0]?.finish_reason).toBe('tool_calls');
  });

  it('a blocked prompt ends with finish_reason content_filter', async () => {
    await start();
    const { chunks, data } = await readSse(await post({ model: 'gemini-mock-blocked' }));
    expect(chunks.at(-1)?.choices?.[0]?.finish_reason).toBe('content_filter');
    expect(data.at(-1)).toBe('[DONE]');
  });
});

describe('streaming: backpressure with a slow client', () => {
  it('stops reading from the provider while the client is not reading, then delivers everything', async () => {
    await start({ BODY_LIMIT: '30mb', STREAM_IDLE_TIMEOUT_MS: '300', STREAM_HEARTBEAT_MS: '100000' });
    // ~12 MB of answer: far more than the socket buffers between mock, gateway and client.
    const word = 'x'.repeat(4000);
    const content = Array.from({ length: 3000 }, (_, i) => `${i}${word}`).join(' ');
    const body = JSON.stringify({ model: 'mock-small', stream: true, messages: hi, mock: { content } });

    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest(`${server!.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${gw.apiKey}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      });
      req.on('response', resolve).on('error', reject).end(body);
    });
    res.pause(); // the slow client: read nothing for a while

    // The gateway stops pulling from the provider, so the provider has to wait for drain and
    // cannot finish. (A gateway that ignored backpressure would buffer all 12 MB itself.)
    await vi.waitFor(() => expect(mock.stats.drainWaits).toBeGreaterThan(0), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 1000)); // well past the 300 ms idle timeout
    expect(mock.stats.streamsCompleted).toBe(0);

    // The client catches up: everything arrives, and the pause was not mistaken for an idle provider.
    let raw = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      raw += chunk;
    });
    res.resume();
    await new Promise((resolve) => res.on('end', resolve));
    const events = new SseParser().push(raw).map((e) => e.data);
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((d) => JSON.parse(d) as Chunk);
    expect(chunks.some((c) => c.error)).toBe(false);
    expect(chunks.map((c) => c.choices?.[0]?.delta.content ?? '').join('')).toBe(content);
    expect(mock.stats.streamsCompleted).toBe(1);
  }, 30_000);
});
