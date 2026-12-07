import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
beforeEach(async () => {
  mock.reset();
  gw = await buildGateway({ mockUrl: mock.url });
});

const chat = (body: object, key = gw.apiKey) =>
  request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${key}`).send(body);
const hi = [{ role: 'user', content: 'Say hi' }];
const lastUpstream = () => mock.requests.at(-1)!;

describe('POST /v1/chat/completions (non-streaming)', () => {
  it('proxies to the provider and returns an OpenAI chat.completion', async () => {
    const res = await chat({ model: 'mock-small', messages: hi, mock: { content: 'Hi there' } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'Hi there' } }] });
    expect(res.headers['x-tokenguard-provider']).toBe('mock');
    // The upstream model actually used (with fallbacks it can differ from the requested id).
    expect(res.headers['x-tokenguard-model']).toBe('mock-small-upstream');
    expect(res.headers['x-tokenguard-retries']).toBe('0');
    expect(res.headers['x-tokenguard-fallback']).toBe('false');
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('sends the upstream model name and the decrypted provider key, not the client key', async () => {
    await chat({ model: 'mock-small', messages: hi });
    const upstream = lastUpstream();
    expect((upstream.body as { model: string }).model).toBe('mock-small-upstream');
    expect(upstream.headers.authorization).toBe(`Bearer ${MOCK_PROVIDER_KEY}`);
    expect(JSON.stringify(upstream)).not.toContain(gw.apiKey);
  });

  it('accepts content as a string and as an array of parts (text + image_url)', async () => {
    const parts = [
      { type: 'text', text: 'What is in this image?' },
      { type: 'image_url', image_url: { url: 'https://example.test/cat.png' } },
    ];
    const res = await chat({ model: 'mock-small', messages: [{ role: 'user', content: parts }] });
    expect(res.status).toBe(200);
    expect((lastUpstream().body as { messages: unknown[] }).messages[0]).toEqual({ role: 'user', content: parts });
  });

  it('passes n, tools, tool_choice, response_format, stop, seed, logprobs and unknown params through unchanged', async () => {
    const params = {
      n: 2,
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
      stop: ['END', 'STOP'],
      seed: 1234,
      logprobs: true,
      top_logprobs: 3,
      temperature: 0,
      my_vendor_param: { nested: [1, 2] },
      reasoning_effort: 'low',
    };
    const res = await chat({ model: 'mock-small', messages: hi, ...params });
    expect(res.status).toBe(200);
    expect(res.body.choices).toHaveLength(2);
    expect(lastUpstream().body).toMatchObject(params);
  });

  it('unknown model -> 404 model_not_found; disabled models count as unknown', async () => {
    for (const model of ['no-such-model', 'mock-disabled']) {
      const res = await chat({ model, messages: hi });
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'model_not_found', param: 'model', type: 'invalid_request_error' });
    }
    expect(mock.counts['/v1/chat/completions']).toBeUndefined();
  });

  it('model not allowed for this key -> 403', async () => {
    const limited = await gw.newKey({ allowedModels: ['mock-large'] });
    const res = await chat({ model: 'mock-small', messages: hi }, limited.plaintext);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'model_not_allowed', type: 'permission_error' });
    expect((await chat({ model: 'mock-large', messages: hi }, limited.plaintext)).status).toBe(200);
  });

  it('validation errors are 400 with a clear param', async () => {
    expect((await chat({ model: 'mock-small' })).body.error.param).toBe('messages');
    expect((await chat({ model: 'mock-small', messages: [] })).body.error.param).toBe('messages');
    expect((await chat({ model: 'mock-small', messages: [{ role: 'bot', content: 'x' }] })).body.error.param).toBe('messages[0].role');
    expect((await chat({ model: 'mock-small', messages: [{ role: 'user', content: 5 }] })).body.error.param).toBe('messages[0].content');
  });

  it('model: auto without routing tiers configured is a 400', async () => {
    const res = await chat({ model: 'auto', messages: hi });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('auto_routing_not_configured');
  });

  it('invalid JSON -> 400 in OpenAI format', async () => {
    const res = await request(gw.app)
      .post('/v1/chat/completions')
      .set('Authorization', `Bearer ${gw.apiKey}`)
      .set('Content-Type', 'application/json')
      .send('{"model":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_json');
  });
});

describe('provider failures', () => {
  it('provider 400 -> 400 with the provider message', async () => {
    const res = await chat({ model: 'mock-small', messages: hi, mock: { scenario: 'error', status: 400 } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('provider_invalid_request');
    expect(res.body.error.message).toContain('Mock provider error 400');
  });

  it.each([
    [429, 'provider_rate_limited'],
    [500, 'provider_error'],
    [503, 'provider_error'],
  ])('provider %i -> 502 %s', async (status, code) => {
    // Retries are covered in reliability.test.ts; Retry-After 0 keeps these fast.
    const res = await chat({ model: 'mock-small', messages: hi, mock: { scenario: 'error', status, retry_after: 0 } });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe(code);
  });

  it('200 with a malformed body -> 502', async () => {
    const res = await chat({ model: 'mock-small', messages: hi, mock: { scenario: 'malformed' } });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_malformed_response');
  });

  it('a hanging provider times out -> 502 provider_timeout', async () => {
    gw = await buildGateway({ mockUrl: mock.url, env: { PROVIDER_TIMEOUT_MS: '300', RETRY_MAX_RETRIES: '0' } });
    const started = Date.now();
    const res = await chat({ model: 'mock-small', messages: hi, mock: { scenario: 'hang' } });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('unreachable provider -> 502 provider_unreachable', async () => {
    const offline = await buildGateway({ env: { MOCK_PROVIDER_URL: 'http://127.0.0.1:1/v1' } });
    const res = await request(offline.app).post('/v1/chat/completions').set('Authorization', `Bearer ${offline.apiKey}`).send({ model: 'mock-small', messages: hi });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_unreachable');
  });

  it('no credential for the provider -> 502 provider_not_configured', async () => {
    const res = await chat({ model: 'gpt-unconfigured', messages: hi });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('provider_not_configured');
  });

  it('provider errors never leak the provider key to the client or the logs', async () => {
    await chat({ model: 'mock-small', messages: hi, mock: { scenario: 'error', status: 500 } });
    expect(gw.lines().join('\n')).not.toContain(MOCK_PROVIDER_KEY);
  });

  it('client disconnect aborts the upstream request', async () => {
    const { listen } = await import('../helpers/gateway.js');
    const server = await listen(gw.app);
    try {
      const controller = new AbortController();
      const pending = fetch(`${server.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${gw.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock-small', messages: hi, mock: { latency_ms: 5000 } }),
        signal: controller.signal,
      }).catch(() => 'aborted');
      await new Promise((r) => setTimeout(r, 150));
      controller.abort();
      expect(await pending).toBe('aborted');
      await new Promise((r) => setTimeout(r, 100));
      await vi.waitFor(() => expect(mock.stats.closedEarly).toBe(1));
      const finished = gw.lines().find((l) => l.includes('chat completion finished'));
      expect(finished).toContain('"status":"client_cancelled"');
    } finally {
      await server.close();
    }
  });
});

describe('provider credentials', () => {
  it("a tenant's own credential overrides the gateway-wide one", async () => {
    await gw.sealCredential('mock', 'sk-tenant-own-key', gw.tenantId);
    await chat({ model: 'mock-small', messages: hi });
    expect(lastUpstream().headers.authorization).toBe('Bearer sk-tenant-own-key');

    const otherTenant = await gw.store.createTenant('other');
    const otherKey = await gw.newKey({ tenantId: otherTenant.id });
    await chat({ model: 'mock-small', messages: hi }, otherKey.plaintext);
    expect(lastUpstream().headers.authorization).toBe(`Bearer ${MOCK_PROVIDER_KEY}`);
  });
});

describe('Gemini', () => {
  it('translates request and response, and reports dropped params in a header', async () => {
    const res = await chat({
      model: 'gemini-mock',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: [{ type: 'text', text: 'Hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      ],
      n: 2,
      temperature: 0.1,
      logprobs: true,
      my_vendor_param: 1,
    });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-provider']).toBe('gemini');
    expect(res.headers['x-tokenguard-dropped-params']).toBe('logprobs,my_vendor_param');
    expect(res.body).toMatchObject({
      object: 'chat.completion',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'Hello from the mock Gemini provider.' }, finish_reason: 'stop' },
        { index: 1 },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    });

    const upstream = lastUpstream();
    expect(upstream.path).toBe('/v1beta/models/gemini-mock:generateContent');
    expect(upstream.headers['x-goog-api-key']).toBe(GEMINI_PROVIDER_KEY);
    expect(upstream.body).toMatchObject({
      systemInstruction: { parts: [{ text: 'Be brief.' }] },
      contents: [{ role: 'user', parts: [{ text: 'Hi' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }],
      generationConfig: { candidateCount: 2, temperature: 0.1 },
    });
    expect(JSON.stringify(upstream.body)).not.toContain('my_vendor_param');
  });

  it('no dropped-params header when nothing is dropped', async () => {
    const res = await chat({ model: 'gemini-mock', messages: hi, temperature: 0 });
    expect(res.headers['x-tokenguard-dropped-params']).toBeUndefined();
  });

  it('tool calls come back in OpenAI format', async () => {
    const res = await chat({
      model: 'gemini-mock',
      messages: [{ role: 'user', content: 'Weather in Paris?' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
      tool_choice: 'required',
    });
    expect(res.body.choices[0]).toMatchObject({
      finish_reason: 'tool_calls',
      message: { content: null, tool_calls: [{ type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
    });
  });

  it('http image URLs are rejected before calling Gemini', async () => {
    const res = await chat({
      model: 'gemini-mock',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.param).toBe('messages[0].content[0].image_url.url');
    expect(mock.counts['/v1beta/models/gemini-mock:generateContent']).toBeUndefined();
  });

  it('maps Gemini failures like other providers', async () => {
    expect((await chat({ model: 'gemini-mock-malformed', messages: hi })).body.error.code).toBe('provider_malformed_response');
    expect((await chat({ model: 'gemini-mock-error-429', messages: hi })).body.error.code).toBe('provider_rate_limited');
    const bad = await chat({ model: 'gemini-mock-error-400', messages: hi });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain('Mock Gemini error 400');
    const blocked = await chat({ model: 'gemini-mock-blocked', messages: hi });
    expect(blocked.status).toBe(200);
    expect(blocked.body.choices[0].finish_reason).toBe('content_filter');
  });
});
