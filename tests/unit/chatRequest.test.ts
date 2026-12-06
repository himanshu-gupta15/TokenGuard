import { describe, expect, it } from 'vitest';
import type { ApiError } from '../../src/errors.js';
import { formatParam, parseChatRequest, requiredCapabilities } from '../../src/validation/chatRequest.js';

function rejection(body: unknown): { status: number; param: string | null; code: string | null; message: string } {
  try {
    parseChatRequest(body);
  } catch (err) {
    const e = err as ApiError;
    return { status: e.status, param: e.param, code: e.code, message: e.message };
  }
  throw new Error('expected rejection');
}

const user = (content: unknown) => ({ role: 'user', content });

describe('chat request validation', () => {
  it('accepts string content and array-of-parts content (text + image_url)', () => {
    expect(() => parseChatRequest({ model: 'm', messages: [user('hi')] })).not.toThrow();
    const req = parseChatRequest({
      model: 'm',
      messages: [
        user([
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'https://x.test/cat.png', detail: 'low' } },
        ]),
      ],
    });
    expect(requiredCapabilities(req).vision).toBe(true);
  });

  it('keeps unknown params and unknown fields for pass-through', () => {
    const req = parseChatRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'hi', custom_field: 1 }],
      my_vendor_param: { a: 1 },
      reasoning_effort: 'low',
    }) as Record<string, unknown>;
    expect(req.my_vendor_param).toEqual({ a: 1 });
    expect(req.reasoning_effort).toBe('low');
    expect((req.messages as Record<string, unknown>[])[0]?.custom_field).toBe(1);
  });

  it('accepts the pass-through params n, tools, tool_choice, response_format, stop, seed, logprobs', () => {
    const req = parseChatRequest({
      model: 'm',
      messages: [user('hi')],
      n: 2,
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
      response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } },
      stop: ['END'],
      seed: 7,
      logprobs: true,
      top_logprobs: 2,
    });
    expect(requiredCapabilities(req)).toEqual({ tools: true, vision: false, jsonMode: true });
  });

  it('missing messages -> 400 param messages', () => {
    expect(rejection({ model: 'm' })).toMatchObject({ status: 400, param: 'messages', code: 'missing_required_parameter' });
  });

  it('empty messages -> 400 param messages', () => {
    expect(rejection({ model: 'm', messages: [] })).toMatchObject({ status: 400, param: 'messages' });
  });

  it('messages not an array -> 400', () => {
    expect(rejection({ model: 'm', messages: 'hi' })).toMatchObject({ status: 400, param: 'messages' });
  });

  it('wrong role -> 400 param messages[i].role', () => {
    expect(rejection({ model: 'm', messages: [user('a'), { role: 'robot', content: 'x' }] })).toMatchObject({
      status: 400,
      param: 'messages[1].role',
    });
    expect(rejection({ model: 'm', messages: [{ content: 'x' }] }).param).toBe('messages[0].role');
    expect(rejection({ model: 'm', messages: ['hi'] }).param).toBe('messages[0]');
  });

  it('wrong content type -> 400 param messages[i].content', () => {
    expect(rejection({ model: 'm', messages: [user(42)] })).toMatchObject({ status: 400, param: 'messages[0].content' });
    expect(rejection({ model: 'm', messages: [user({ text: 'x' })] }).param).toBe('messages[0].content');
    expect(rejection({ model: 'm', messages: [user([])] }).param).toBe('messages[0].content');
  });

  it('bad content part -> 400 pointing at the part', () => {
    const r = rejection({ model: 'm', messages: [user([{ type: 'video', url: 'x' }])] });
    expect(r.status).toBe(400);
    expect(r.param).toMatch(/^messages\[0\]\.content/);
    expect(rejection({ model: 'm', messages: [user([{ type: 'image_url', image_url: {} }])] }).param).toBe(
      'messages[0].content',
    );
  });

  it('missing content -> 400; assistant needs content or tool_calls; tool needs tool_call_id', () => {
    expect(rejection({ model: 'm', messages: [{ role: 'user' }] }).param).toBe('messages[0].content');
    expect(rejection({ model: 'm', messages: [{ role: 'assistant', content: null }] }).param).toBe('messages[0].content');
    expect(() =>
      parseChatRequest({
        model: 'm',
        messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }],
      }),
    ).not.toThrow();
    expect(rejection({ model: 'm', messages: [{ role: 'tool', content: 'r' }] }).param).toBe('messages[0].tool_call_id');
  });

  it('missing or invalid model and bad params -> 400 with param', () => {
    expect(rejection({ messages: [user('x')] })).toMatchObject({ param: 'model', code: 'missing_required_parameter' });
    expect(rejection({ model: 3, messages: [user('x')] }).param).toBe('model');
    expect(rejection({ model: 'm', messages: [user('x')], n: 0 }).param).toBe('n');
    expect(rejection({ model: 'm', messages: [user('x')], temperature: 5 }).param).toBe('temperature');
    expect(rejection({ model: 'm', messages: [user('x')], tools: [{ type: 'function' }] }).param).toBe('tools[0].function');
  });

  it('body must be an object', () => {
    expect(rejection(['x']).status).toBe(400);
    expect(rejection(undefined).status).toBe(400);
  });

  it('formats param paths like OpenAI', () => {
    expect(formatParam(['messages', 0, 'content', 1, 'image_url'])).toBe('messages[0].content[1].image_url');
  });
});
