import { describe, expect, it } from 'vitest';
import type { ApiError } from '../../src/errors.js';
import { fromGeminiResponse, mapFinishReason, toGeminiRequest } from '../../src/providers/gemini.js';
import { parseChatRequest } from '../../src/validation/chatRequest.js';

const translate = (body: object) => toGeminiRequest(parseChatRequest({ model: 'gemini-2.5-flash', ...body }));
const err = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected error');
};

describe('OpenAI -> Gemini request', () => {
  it('maps system/developer to systemInstruction and roles to user/model, merging same-side turns', () => {
    const { body } = translate({
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'developer', content: 'Use English.' },
        { role: 'user', content: 'Hi' },
        { role: 'user', content: 'Are you there?' },
        { role: 'assistant', content: 'Yes.' },
        { role: 'user', content: 'Good.' },
      ],
    });
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Be brief.\n\nUse English.' }] });
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Hi' }, { text: 'Are you there?' }] },
      { role: 'model', parts: [{ text: 'Yes.' }] },
      { role: 'user', parts: [{ text: 'Good.' }] },
    ]);
  });

  it('maps text + data-URL image parts to inlineData', () => {
    const { body } = translate({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is this?' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
          ],
        },
      ],
    });
    expect(body.contents[0]?.parts).toEqual([{ text: 'What is this?' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }]);
  });

  it('rejects http image URLs with a 400 naming the part', () => {
    const e = err(() =>
      translate({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }] }),
    );
    expect(e.status).toBe(400);
    expect(e.param).toBe('messages[0].content[0].image_url.url');
  });

  it('maps generation params, n, stop and JSON mode', () => {
    const { body } = translate({
      messages: [{ role: 'user', content: 'x' }],
      temperature: 0.2,
      top_p: 0.9,
      max_tokens: 100,
      stop: 'END',
      n: 3,
      seed: 42,
      response_format: { type: 'json_schema', json_schema: { name: 's', schema: { type: 'object' } } },
    });
    expect(body.generationConfig).toEqual({
      temperature: 0.2,
      topP: 0.9,
      maxOutputTokens: 100,
      stopSequences: ['END'],
      candidateCount: 3,
      seed: 42,
      responseMimeType: 'application/json',
      responseJsonSchema: { type: 'object' },
    });
    expect(translate({ messages: [{ role: 'user', content: 'x' }], max_completion_tokens: 5, max_tokens: 9 }).body.generationConfig).toEqual({
      maxOutputTokens: 5,
    });
  });

  it('maps tools, tool_choice, tool calls and tool results', () => {
    const { body } = translate({
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object' } } }],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
      messages: [
        { role: 'user', content: 'Weather in Paris?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temp_c":21}' },
        { role: 'tool', tool_call_id: 'call_1', content: 'plain text result' },
      ],
    });
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: 'get_weather', description: 'Weather', parametersJsonSchema: { type: 'object' } }] }]);
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['get_weather'] } });
    expect(body.contents[1]).toEqual({ role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] });
    expect(body.contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'get_weather', response: { temp_c: 21 } } },
        { functionResponse: { name: 'get_weather', response: { result: 'plain text result' } } },
      ],
    });
    for (const [choice, mode] of [['none', 'NONE'], ['auto', 'AUTO'], ['required', 'ANY']] as const) {
      expect(translate({ messages: [{ role: 'user', content: 'x' }], tool_choice: choice }).body.toolConfig).toEqual({
        functionCallingConfig: { mode },
      });
    }
  });

  it('rejects tool results without a matching call and non-object tool arguments', () => {
    expect(err(() => translate({ messages: [{ role: 'user', content: 'x' }, { role: 'tool', tool_call_id: 'nope', content: 'r' }] })).param).toBe(
      'messages[1].tool_call_id',
    );
    const bad = err(() =>
      translate({
        messages: [{ role: 'assistant', tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '[1]' } }] }],
      }),
    );
    expect(bad.param).toBe('messages[0].tool_calls[0].function.arguments');
  });

  it('needs at least one non-system message', () => {
    expect(err(() => translate({ messages: [{ role: 'system', content: 'x' }] })).param).toBe('messages');
  });

  it('reports params it cannot translate, sorted, names only', () => {
    const { droppedParams } = translate({
      messages: [{ role: 'user', content: 'x' }],
      logprobs: true,
      user: 'u-1',
      my_vendor_param: 1,
      temperature: 0,
    });
    expect(droppedParams).toEqual(['logprobs', 'my_vendor_param', 'user']);
  });
});

describe('Gemini -> OpenAI response', () => {
  it('maps text, usage (including thinking tokens) and finish_reason', () => {
    const out = fromGeminiResponse(
      {
        candidates: [
          { content: { parts: [{ text: 'thinking...', thought: true }, { text: 'Hello ' }, { text: 'world' }] }, finishReason: 'STOP' },
          { index: 1, content: { parts: [{ text: 'Cut off' }] }, finishReason: 'MAX_TOKENS' },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6, thoughtsTokenCount: 2, totalTokenCount: 12 },
        modelVersion: 'gemini-2.5-flash-001',
      },
      'gemini-2.5-flash',
    )!;
    expect(out.object).toBe('chat.completion');
    expect(out.model).toBe('gemini-2.5-flash-001');
    expect(out.choices[0]).toMatchObject({ index: 0, message: { role: 'assistant', content: 'Hello world' }, finish_reason: 'stop' });
    expect(out.choices[1]).toMatchObject({ index: 1, finish_reason: 'length' });
    expect(out.usage).toEqual({ prompt_tokens: 4, completion_tokens: 8, total_tokens: 12 });
  });

  it('maps function calls to tool_calls with finish_reason tool_calls', () => {
    const out = fromGeminiResponse(
      { candidates: [{ content: { parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] }, finishReason: 'STOP' }] },
      'g',
    )!;
    const choice = out.choices[0]!;
    expect(choice.finish_reason).toBe('tool_calls');
    expect(choice.message.content).toBeNull();
    expect(choice.message.tool_calls).toEqual([
      { id: expect.stringMatching(/^call_/), type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
    ]);
  });

  it('maps safety blocks to content_filter', () => {
    expect(mapFinishReason('SAFETY', false)).toBe('content_filter');
    expect(mapFinishReason('RECITATION', false)).toBe('content_filter');
    expect(mapFinishReason('OTHER', false)).toBe('stop');
    const blocked = fromGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' } }, 'g')!;
    expect(blocked.choices[0]).toMatchObject({ finish_reason: 'content_filter', message: { content: null } });
  });

  it('returns null for malformed bodies', () => {
    expect(fromGeminiResponse({}, 'g')).toBeNull();
    expect(fromGeminiResponse({ candidates: [] }, 'g')).toBeNull();
    expect(fromGeminiResponse({ candidates: 'nope' }, 'g')).toBeNull();
    expect(fromGeminiResponse(null, 'g')).toBeNull();
  });
});
