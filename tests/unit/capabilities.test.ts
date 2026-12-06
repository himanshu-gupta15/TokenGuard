import { describe, expect, it } from 'vitest';
import { countTextTokens, estimatePromptTokens } from '../../src/accounting/tokens.js';
import type { ModelRoute } from '../../src/db/store.js';
import { checkRoute, noRouteCanServe, requestNeeds } from '../../src/routing/capabilities.js';
import { parseChatRequest } from '../../src/validation/chatRequest.js';

const route = (overrides: Partial<ModelRoute> = {}): ModelRoute => ({
  provider: 'mock',
  upstreamModel: 'm',
  contextWindow: 8192,
  maxOutputTokens: 1024,
  supportsTools: true,
  supportsVision: true,
  supportsJsonMode: true,
  ...overrides,
});
const needsOf = (body: object) => requestNeeds(parseChatRequest({ model: 'x', messages: [{ role: 'user', content: 'hi' }], ...body }));
const tool = { type: 'function', function: { name: 'f', parameters: { type: 'object' } } };
const image = { role: 'user', content: [{ type: 'text', text: 'what?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] };

describe('token estimates', () => {
  it('counts text with the o200k tokenizer', () => {
    expect(countTextTokens('')).toBe(0);
    expect(countTextTokens('Hello world')).toBe(2);
  });

  it('prompt estimate includes per-message overhead, tool calls, tool definitions and images', () => {
    const plain = estimatePromptTokens(parseChatRequest({ model: 'x', messages: [{ role: 'user', content: 'Hello world' }] }));
    expect(plain).toBe(2 + 3 + 3);
    const withTools = estimatePromptTokens(parseChatRequest({ model: 'x', messages: [{ role: 'user', content: 'Hello world' }], tools: [tool] }));
    expect(withTools).toBeGreaterThan(plain);
    const withImage = estimatePromptTokens(parseChatRequest({ model: 'x', messages: [image] }));
    expect(withImage).toBeGreaterThanOrEqual(85);
  });
});

describe('route capability checks', () => {
  it('a route that has everything passes', () => {
    expect(checkRoute(route(), needsOf({ tools: [tool], response_format: { type: 'json_object' }, messages: [image] }))).toBeNull();
  });

  it('rejects routes without tools, vision or JSON mode when the request needs them', () => {
    expect(checkRoute(route({ supportsTools: false }), needsOf({ tools: [tool] }))).toMatchObject({ reason: 'tools', param: 'tools' });
    expect(checkRoute(route({ supportsVision: false }), needsOf({ messages: [image] }))).toMatchObject({ reason: 'vision', param: 'messages' });
    expect(checkRoute(route({ supportsJsonMode: false }), needsOf({ response_format: { type: 'json_schema', json_schema: { name: 's' } } }))).toMatchObject({
      reason: 'json_mode',
      param: 'response_format',
    });
    // Not needed -> not checked.
    expect(checkRoute(route({ supportsTools: false, supportsVision: false, supportsJsonMode: false }), needsOf({}))).toBeNull();
    expect(checkRoute(route({ supportsJsonMode: false }), needsOf({ response_format: { type: 'text' } }))).toBeNull();
  });

  it('rejects a route whose context window is smaller than prompt + requested output', () => {
    const long = 'word '.repeat(5000);
    const needs = needsOf({ messages: [{ role: 'user', content: long }] });
    expect(needs.promptTokens).toBeGreaterThan(4000);
    expect(checkRoute(route({ contextWindow: 4096 }), needs)).toMatchObject({ reason: 'context_window', limit: 4096 });
    expect(checkRoute(route({ contextWindow: 128_000 }), needs)).toBeNull();
    // The requested output counts too.
    const fits = needsOf({ max_tokens: 1000 });
    expect(checkRoute(route({ contextWindow: 900, maxOutputTokens: null }), fits)).toMatchObject({ reason: 'context_window' });
  });

  it('rejects max_tokens / max_completion_tokens above the route output limit, naming the param used', () => {
    expect(checkRoute(route({ maxOutputTokens: 100 }), needsOf({ max_tokens: 200 }))).toMatchObject({ reason: 'max_output', param: 'max_tokens' });
    expect(checkRoute(route({ maxOutputTokens: 100 }), needsOf({ max_completion_tokens: 200 }))).toMatchObject({ param: 'max_completion_tokens' });
    expect(checkRoute(route({ maxOutputTokens: null }), needsOf({ max_tokens: 200 }))).toBeNull();
  });

  it('builds a clear 400 when no route fits', () => {
    const context = noRouteCanServe('m', [{ route: route({ contextWindow: 10 }), rejection: { reason: 'context_window', param: 'messages', needed: 50, limit: 10 } }]);
    expect(context).toMatchObject({ status: 400, code: 'context_length_exceeded', param: 'messages' });
    const mixed = noRouteCanServe('m', [
      { route: route({ upstreamModel: 'a' }), rejection: { reason: 'tools', param: 'tools' } },
      { route: route({ upstreamModel: 'b' }), rejection: { reason: 'context_window', param: 'messages', needed: 50, limit: 10 } },
    ]);
    expect(mixed).toMatchObject({ status: 400, code: 'model_capability_unsupported', param: 'tools' });
    expect(mixed.message).toContain('mock/a does not support tools');
    expect(mixed.message).toContain('mock/b has a 10-token context window');
  });
});
