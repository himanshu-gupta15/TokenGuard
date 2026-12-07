/** Non-streaming retries, fallbacks, capability checks and timeouts, end to end. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildGateway, GEMINI_PROVIDER_KEY, MOCK_PROVIDER_KEY, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});

async function start(env: NodeJS.ProcessEnv = {}): Promise<void> {
  mock.reset();
  gw = await buildGateway({ mockUrl: mock.url, env });
}

const hi = [{ role: 'user', content: 'Say hi' }];
const chat = (body: object) =>
  request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${gw.apiKey}`).send({ messages: hi, ...body });
const upstreamModels = () => mock.requests.filter((r) => r.path === '/v1/chat/completions').map((r) => (r.body as { model: string }).model);
const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } };
const image = { role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] };

describe('retries', () => {
  it('5xx is retried on the same provider until it succeeds', async () => {
    await start();
    const res = await chat({ model: 'mock-small', mock: { scenario: 'error', status: 503, times: 2, key: 'r1', content: 'third time' } });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('third time');
    expect(res.headers['x-tokenguard-retries']).toBe('2');
    expect(res.headers['x-tokenguard-fallback']).toBe('false');
    expect(upstreamModels()).toEqual(['mock-small-upstream', 'mock-small-upstream', 'mock-small-upstream']);
  });

  it('a timeout (hanging provider) is retried', async () => {
    await start({ PROVIDER_TIMEOUT_MS: '200' });
    const res = await chat({ model: 'mock-small', mock: { scenario: 'hang', times: 1, key: 'h1' } });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-retries']).toBe('1');
  });

  it('network errors are retried', async () => {
    // Nothing listens on port 9 (discard): every attempt is a connection error.
    const closed = await buildGateway({ env: { MOCK_PROVIDER_URL: 'http://127.0.0.1:9/v1', RETRY_MAX_RETRIES: '1' } });
    const res = await request(closed.app).post('/v1/chat/completions').set('Authorization', `Bearer ${closed.apiKey}`).send({ model: 'mock-small', messages: hi });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_unreachable');
    expect(closed.lines().filter((l) => l.includes('retrying provider'))).toHaveLength(1);
  });

  it.each([400, 401, 403, 404])('HTTP %i is never retried', async (status) => {
    await start();
    const res = await chat({ model: 'mock-small', mock: { scenario: 'error', status } });
    expect(upstreamModels()).toHaveLength(1);
    expect(res.status).toBe(status === 400 ? 400 : 502);
  });

  it('retries stop at RETRY_MAX_RETRIES', async () => {
    await start({ RETRY_MAX_RETRIES: '3' });
    const res = await chat({ model: 'mock-small', mock: { scenario: 'error', status: 500 } });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_error');
    expect(upstreamModels()).toHaveLength(4);
  });

  it('time spent retrying stays within the total request timeout', async () => {
    await start({ PROVIDER_TIMEOUT_MS: '300', REQUEST_TIMEOUT_MS: '500', RETRY_MAX_RETRIES: '5' });
    const started = Date.now();
    const res = await chat({ model: 'chain', mock: { scenario: 'hang' } });
    expect(Date.now() - started).toBeLessThan(900);
    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('request_timeout');
  });
});

describe('fallback chains', () => {
  it('falls back to the next route when the primary keeps failing', async () => {
    await start();
    const res = await chat({ model: 'chain', mock: { scenario: 'error', status: 502, target_models: ['mock-a'], content: 'from b' } });
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe('from b');
    expect(res.headers['x-tokenguard-provider']).toBe('mock');
    expect(res.headers['x-tokenguard-model']).toBe('mock-b');
    expect(res.headers['x-tokenguard-fallback']).toBe('true');
    expect(res.headers['x-tokenguard-retries']).toBe('2');
    expect(upstreamModels()).toEqual(['mock-a', 'mock-a', 'mock-a', 'mock-b']);
  });

  it('401 from the primary is not retried but falls back', async () => {
    await start();
    const res = await chat({ model: 'chain', mock: { scenario: 'error', status: 401, target_models: ['mock-a'] } });
    expect(res.status).toBe(200);
    expect(upstreamModels()).toEqual(['mock-a', 'mock-b']);
  });

  it('a 200 with a malformed body is a failure and falls back', async () => {
    await start();
    const res = await chat({ model: 'chain', mock: { scenario: 'malformed', target_models: ['mock-a'] } });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-fallback']).toBe('true');
    expect(upstreamModels()).toEqual(['mock-a', 'mock-b']);
  });

  it('a provider 400 is the client\'s problem: no fallback', async () => {
    await start();
    const res = await chat({ model: 'chain', mock: { scenario: 'error', status: 400 } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('provider_invalid_request');
    expect(upstreamModels()).toEqual(['mock-a']);
  });

  it('falls back across providers: OpenAI-compatible -> Gemini (request translated)', async () => {
    await start({ RETRY_MAX_RETRIES: '0' });
    const res = await chat({ model: 'chain-to-gemini', mock: { scenario: 'error', status: 503 } });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-provider']).toBe('gemini');
    expect(res.headers['x-tokenguard-model']).toBe('gemini-mock');
    expect(res.headers['x-tokenguard-dropped-params']).toBe('mock'); // the mock knob is not a Gemini param
    expect(res.body.choices[0].message.content).toBe('Hello from the mock Gemini provider.');
  });

  it('a route whose provider has no credentials is skipped', async () => {
    await start();
    const res = await chat({ model: 'chain-unconfigured-first' });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-model']).toBe('mock-b');
    expect(res.headers['x-tokenguard-fallback']).toBe('true');
  });

  it('all providers fail -> 502 naming every provider tried, with no secrets', async () => {
    await start({ RETRY_MAX_RETRIES: '1' });
    const res = await chat({ model: 'chain', mock: { scenario: 'error', status: 500 } });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({ type: 'server_error', code: 'all_providers_failed', param: null });
    expect(res.body.error.message).toBe(
      "All providers failed for model 'chain'. Tried: mock/mock-a (HTTP 500 after 2 attempts), mock/mock-b (HTTP 500 after 2 attempts).",
    );
    const everything = JSON.stringify(res.body) + gw.lines().join('\n');
    for (const secret of [MOCK_PROVIDER_KEY, GEMINI_PROVIDER_KEY, gw.apiKey]) expect(everything).not.toContain(secret);
  });

  it('mixed failures across providers are all listed (including skipped ones)', async () => {
    await start({ RETRY_MAX_RETRIES: '0' });
    const res = await chat({ model: 'chain-unconfigured-first', mock: { scenario: 'error', status: 503 } });
    expect(res.status).toBe(502);
    expect(res.body.error.message).toContain('openai/gpt-4o-mini (skipped: provider_not_configured)');
    expect(res.body.error.message).toContain('mock/mock-b (HTTP 503)');
  });

  it('logs each route outcome once per request (no prompt, no keys)', async () => {
    await start({ RETRY_MAX_RETRIES: '0' });
    await chat({ model: 'chain', mock: { scenario: 'error', status: 503, target_models: ['mock-a'] } });
    const line = gw.lines().find((l) => l.includes('chat completion finished'))!;
    expect(JSON.parse(line)).toMatchObject({
      status: 'ok',
      provider: 'mock',
      upstreamModel: 'mock-b',
      fallback: true,
      routes: [
        { provider: 'mock', upstreamModel: 'mock-a', outcome: 'failed', reason: 'HTTP 503', attempts: 1 },
        { provider: 'mock', upstreamModel: 'mock-b', outcome: 'ok', attempts: 1 },
      ],
    });
  });
});

describe('capability and context checks (before any provider is called)', () => {
  it('tools: skips the route without tool support', async () => {
    await start();
    const res = await chat({ model: 'chain-caps', tools: [tool] });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-model']).toBe('mock-tools');
    expect(res.headers['x-tokenguard-fallback']).toBe('true');
    expect(upstreamModels()).toEqual(['mock-tools']);
  });

  it('vision: skips routes without image support', async () => {
    await start();
    const res = await chat({ model: 'chain-caps', messages: [image] });
    expect(res.headers['x-tokenguard-model']).toBe('mock-big');
    expect(upstreamModels()).toEqual(['mock-big']);
  });

  it('JSON mode: skips routes without it', async () => {
    await start();
    const res = await chat({ model: 'chain-caps', response_format: { type: 'json_object' } });
    expect(res.headers['x-tokenguard-model']).toBe('mock-big');
  });

  it('a prompt larger than a fallback\'s context window skips it', async () => {
    await start();
    const long = 'lorem '.repeat(9000); // ~9k tokens: too big for the 8k routes
    const res = await chat({ model: 'chain-caps', messages: [{ role: 'user', content: long }] });
    expect(res.status).toBe(200);
    expect(upstreamModels()).toEqual(['mock-big']);
  });

  it('a failing route with a smaller context window is not used as fallback', async () => {
    await start({ RETRY_MAX_RETRIES: '0' });
    const long = 'lorem '.repeat(9000);
    // Only mock-big fits; when it fails there is nothing left to try.
    const res = await chat({ model: 'chain-caps', messages: [{ role: 'user', content: long }], mock: { scenario: 'error', status: 503 } });
    expect(res.status).toBe(502);
    expect(upstreamModels()).toEqual(['mock-big']);
  });

  it('no route can serve the request -> clear 400, and no provider is called', async () => {
    await start();
    const tools = await chat({ model: 'tiny', tools: [tool] });
    expect(tools.status).toBe(400);
    expect(tools.body.error).toMatchObject({ type: 'invalid_request_error', code: 'model_capability_unsupported', param: 'tools' });
    expect(tools.body.error.message).toBe("No available model can serve this request for 'tiny': mock/mock-tiny does not support tools.");

    const vision = await chat({ model: 'tiny', messages: [image] });
    expect(vision.body.error).toMatchObject({ code: 'model_capability_unsupported', param: 'messages' });

    const json = await chat({ model: 'tiny', response_format: { type: 'json_schema', json_schema: { name: 'x', schema: {} } } });
    expect(json.body.error).toMatchObject({ code: 'model_capability_unsupported', param: 'response_format' });

    const context = await chat({ model: 'tiny', messages: [{ role: 'user', content: 'word '.repeat(100) }] });
    expect(context.status).toBe(400);
    expect(context.body.error).toMatchObject({ code: 'context_length_exceeded', param: 'messages' });

    const output = await chat({ model: 'tiny', max_tokens: 50 });
    expect(output.body.error).toMatchObject({ code: 'model_capability_unsupported', param: 'max_tokens' });

    expect(upstreamModels()).toEqual([]);
  });

  it('streaming requests get the same 400 as JSON (nothing streamed yet)', async () => {
    await start();
    const res = await chat({ model: 'tiny', tools: [tool], stream: true });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/application\/json/);
  });
});

describe('circuit breaker per provider credential', () => {
  it("a tenant's own key being rate limited opens only that tenant's circuit", async () => {
    await start({ CIRCUIT_FAILURE_THRESHOLD: '2', RETRY_MAX_RETRIES: '0' });
    // Tenant B brings its own mock key; the default tenant uses the gateway-wide one.
    const tenantB = await gw.store.createTenant('tenant-b');
    await gw.sealCredential('mock', 'sk-tenant-b-own-key', tenantB.id);
    const keyB = (await gw.newKey({ tenantId: tenantB.id })).plaintext;
    const asB = (body: object) =>
      request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${keyB}`).send({ messages: hi, ...body });

    for (let i = 0; i < 2; i++) {
      expect((await asB({ model: 'mock-small', mock: { scenario: 'error', status: 429 } })).status).toBe(502);
    }
    expect(mock.requests.at(-1)!.headers.authorization).toBe('Bearer sk-tenant-b-own-key');
    expect(gw.gateway.breaker.state(`mock:tenant:${tenantB.id}`)).toBe('open');
    expect(gw.gateway.breaker.state('mock:global')).toBe('closed');

    // Tenant B is now skipped without a call...
    const before = upstreamModels().length;
    const skipped = await asB({ model: 'mock-small' });
    expect(skipped.status).toBe(503);
    expect(skipped.body.error.code).toBe('providers_unavailable');
    expect(upstreamModels()).toHaveLength(before);

    // ...while everyone on the gateway-wide key is unaffected.
    const other = await chat({ model: 'mock-small' });
    expect(other.status).toBe(200);
    expect(mock.requests.at(-1)!.headers.authorization).toBe(`Bearer ${MOCK_PROVIDER_KEY}`);
  });

  it('failures on the gateway-wide key open its circuit for every tenant using it', async () => {
    await start({ CIRCUIT_FAILURE_THRESHOLD: '2', RETRY_MAX_RETRIES: '0' });
    for (let i = 0; i < 2; i++) await chat({ model: 'mock-small', mock: { scenario: 'error', status: 503 } });
    const otherTenant = await gw.store.createTenant('other');
    const otherKey = (await gw.newKey({ tenantId: otherTenant.id })).plaintext;
    const res = await request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${otherKey}`).send({ model: 'mock-small', messages: hi });
    expect(res.status).toBe(503);
  });
});
