/**
 * Phase 6 end to end: model "auto" picks a tier, moves up for context / capabilities, moves on
 * when a tier's providers are circuit-open or failing, and reports the decision in headers,
 * logs and usage events.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';
import { buildGateway, type BuildOptions, type TestGateway } from '../helpers/gateway.js';

let mock: RunningMock;
let gw: TestGateway;

const TIERS = { ROUTING_CHEAP_MODELS: 'tier-cheap', ROUTING_STANDARD_MODELS: 'tier-standard', ROUTING_STRONG_MODELS: 'tier-strong', CACHE_ENABLED: 'false' };
const build = async (options: BuildOptions = {}) => {
  gw = await buildGateway({ mockUrl: mock.url, ...options, env: { ...TIERS, ...options.env } });
  return gw;
};

beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  await build();
});

const auto = (content: unknown, extra: Record<string, unknown> = {}, key = gw.apiKey) =>
  request(gw.app)
    .post('/v1/chat/completions')
    .set('Authorization', `Bearer ${key}`)
    .send({ model: 'auto', messages: [{ role: 'user', content }], ...extra });
const upstreamModels = () => mock.requests.filter((r) => r.path.endsWith('/chat/completions')).map((r) => (r.body as { model: string }).model);
const geminiCalls = () => mock.requests.filter((r) => r.path.includes(':generateContent') || r.path.includes(':streamGenerateContent')).length;

describe('model: auto', () => {
  it('a simple prompt goes to the cheap tier', async () => {
    const res = await auto('What is the capital of France?');
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-route-tier']).toBe('cheap');
    expect(res.headers['x-tokenguard-route-reason']).toContain('simple task');
    expect(res.headers['x-tokenguard-provider']).toBe('gemini');
    expect(geminiCalls()).toBe(1);
  });

  it('standard and strong prompts go to their tiers', async () => {
    const standard = await auto('Write an email to my landlord about the broken heater');
    expect(standard.headers['x-tokenguard-route-tier']).toBe('standard');
    expect(standard.headers['x-tokenguard-model']).toBe('mock-standard-upstream');
    const strong = await auto('Prove that there are infinitely many primes, step by step');
    expect(strong.headers['x-tokenguard-route-tier']).toBe('strong');
    expect(strong.headers['x-tokenguard-model']).toBe('mock-strong-upstream');
    expect(upstreamModels()).toEqual(['mock-standard-upstream', 'mock-strong-upstream']);
  });

  it('logs the decision (tier, reason, chosen model) without prompt text, and records route_tier', async () => {
    await auto('Prove that the square root of 2 is irrational');
    const line = gw.lines().find((l) => l.includes('routing decision'));
    expect(line).toBeDefined();
    expect(line).toContain('"tier":"strong"');
    expect(line).toContain('"model":"tier-strong"');
    expect(line).not.toContain('square root');
    const [event] = await gw.usageEvents(1);
    expect(event).toMatchObject({ requested_model: 'auto', route_tier: 'strong', final_model: 'mock-strong-upstream' });
  });

  it('routes upward when the prompt does not fit the cheap model', async () => {
    const res = await auto(`Summarize this in one line: ${'the shipment arrived late and the customer was unhappy. '.repeat(30)}`);
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-route-tier']).toBe('standard');
    expect(res.headers['x-tokenguard-route-reason']).toContain('cheap: context window');
    expect(geminiCalls()).toBe(0);
  });

  it('routes to a tier that supports every capability (tools, vision)', async () => {
    const tools = await auto('What is the weather in Pune?', { tools: [{ type: 'function', function: { name: 'weather', parameters: { type: 'object' } } }] });
    expect(tools.headers['x-tokenguard-route-tier']).toBe('standard');
    const vision = await auto([{ type: 'text', text: 'What is in this picture?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }]);
    expect(vision.status).toBe(200);
    expect(vision.headers['x-tokenguard-route-tier']).toBe('strong');
    expect(vision.headers['x-tokenguard-route-reason']).toContain('standard: no vision');
  });

  it("the chosen tier's providers all circuit-open → the next tier answers", async () => {
    for (let i = 0; i < 10; i++) gw.gateway.breaker.failure({ key: 'gemini:global', probe: false });
    expect(gw.gateway.breaker.state('gemini:global')).toBe('open');
    const res = await auto('What is the capital of Japan?');
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-route-tier']).toBe('standard');
    expect(res.headers['x-tokenguard-route-reason']).toContain('served by standard: cheap unavailable');
    expect(geminiCalls()).toBe(0);
    const [event] = await gw.usageEvents(1);
    expect(event?.route_tier).toBe('standard');
  });

  // Standard and strong share the mock credential, so they share a circuit; a high threshold
  // keeps it closed here so these tests see plain failures, not circuit-open skips.
  it('a failing tier falls through to the next one, also when streaming', async () => {
    await build({ env: { CIRCUIT_FAILURE_THRESHOLD: '100' } });
    const failStandard = { scenario: 'error', status: 503, target_models: ['mock-standard-upstream'] };
    const res = await auto('Explain how vaccines work', { mock: failStandard });
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-route-tier']).toBe('strong');
    expect(res.headers['x-tokenguard-fallback']).toBe('true');
    const streamed = await auto('Explain how vaccines work', { stream: true, mock: failStandard });
    expect(streamed.status).toBe(200);
    expect(streamed.headers['x-tokenguard-route-tier']).toBe('strong');
    expect(streamed.text).toContain('[DONE]');
  });

  it('fails only when no tier works', async () => {
    await build({ env: { CIRCUIT_FAILURE_THRESHOLD: '100' } });
    const res = await auto('Explain how vaccines work', { mock: { scenario: 'error', status: 503 } });
    // Strong and standard (mock) fail; cheap (Gemini) is the last resort and answers.
    expect(res.status).toBe(200);
    expect(res.headers['x-tokenguard-route-tier']).toBe('cheap');
    for (let i = 0; i < 100; i++) gw.gateway.breaker.failure({ key: 'gemini:global', probe: false });
    const none = await auto('Explain how vaccines work', { mock: { scenario: 'error', status: 503 } });
    expect(none.status).toBe(502);
    expect(none.headers['x-tokenguard-route-tier']).toBe('standard');
  });

  it("the key must allow 'auto'; tiers are limited to the key's models", async () => {
    const noAuto = await gw.newKey({ allowedModels: ['tier-cheap'] });
    expect((await auto('hi', {}, noAuto.plaintext)).body.error.code).toBe('model_not_allowed');
    const strongOnly = await gw.newKey({ allowedModels: ['auto', 'tier-strong'] });
    const res = await auto('What is the capital of Japan?', {}, strongOnly.plaintext);
    expect(res.headers['x-tokenguard-route-tier']).toBe('strong');
    const nothing = await gw.newKey({ allowedModels: ['auto'] });
    expect((await auto('hi', {}, nothing.plaintext)).status).toBe(403);
  });

  it('not configured → 400; /v1/models lists auto only when configured', async () => {
    const listed = await request(gw.app).get('/v1/models').set('Authorization', `Bearer ${gw.apiKey}`);
    expect(listed.body.data[0].id).toBe('auto');
    expect((await request(gw.app).get('/v1/models/auto').set('Authorization', `Bearer ${gw.apiKey}`)).status).toBe(200);
    await build({ env: { ROUTING_CHEAP_MODELS: '', ROUTING_STANDARD_MODELS: '', ROUTING_STRONG_MODELS: '' } });
    expect((await auto('hi')).body.error.code).toBe('auto_routing_not_configured');
    const unlisted = await request(gw.app).get('/v1/models').set('Authorization', `Bearer ${gw.apiKey}`);
    expect(unlisted.body.data.some((m: { id: string }) => m.id === 'auto')).toBe(false);
    expect((await request(gw.app).get('/v1/models/auto').set('Authorization', `Bearer ${gw.apiKey}`)).status).toBe(404);
  });

  it('works with the cache: the second identical auto request is a hit with the route headers', async () => {
    await build({ env: { CACHE_ENABLED: 'true' } });
    await auto('Write an email to my landlord about the broken heater', { mock: { content: 'Dear landlord' } });
    await gw.usageEvents(1);
    await new Promise((r) => setTimeout(r, 20));
    const hit = await auto('Write an email to my landlord about the broken heater', { mock: { content: 'Dear landlord' } });
    expect(hit.headers['x-tokenguard-cache']).toBe('hit-exact');
    expect(hit.headers['x-tokenguard-route-tier']).toBe('standard');
    expect(upstreamModels()).toHaveLength(1);
  });

  it('explicit models are not routed and have no route headers', async () => {
    const res = await request(gw.app).post('/v1/chat/completions').set('Authorization', `Bearer ${gw.apiKey}`).send({ model: 'mock-small', messages: [{ role: 'user', content: 'hi' }] });
    expect(res.headers['x-tokenguard-route-tier']).toBeUndefined();
    const [event] = await gw.usageEvents(1);
    expect(event?.route_tier).toBe('');
  });
});
