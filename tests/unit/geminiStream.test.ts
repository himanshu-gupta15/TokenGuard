import { describe, expect, it } from 'vitest';
import { GeminiStreamTranslator } from '../../src/providers/gemini.js';
import type { ChatChunk } from '../../src/providers/types.js';

const text = (t: string, extra: object = {}) => ({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text: t }] }, ...extra }] });
const deltas = (chunks: ChatChunk[]) => chunks.flatMap((c) => c.choices.map((ch) => ch.delta));

describe('Gemini stream -> OpenAI chunks', () => {
  it('first chunk carries the role, text becomes content deltas, finishReason a final chunk', () => {
    const t = new GeminiStreamTranslator('gemini-2.5-flash');
    const out = [...t.push(text('Hello'))!, ...t.push(text(' world'))!, ...t.push(text('', { finishReason: 'STOP' }))!];
    expect(out.every((c) => c.object === 'chat.completion.chunk' && c.id === out[0]!.id)).toBe(true);
    expect(deltas(out)).toEqual([{ role: 'assistant', content: 'Hello' }, { content: ' world' }, {}]);
    expect(out.at(-1)!.choices[0]!.finish_reason).toBe('stop');
    expect(t.finished).toBe(true);
  });

  it('maps finish reasons: MAX_TOKENS -> length, SAFETY -> content_filter, tool calls -> tool_calls', () => {
    const length = new GeminiStreamTranslator('g');
    expect(length.push(text('x', { finishReason: 'MAX_TOKENS' }))!.at(-1)!.choices[0]!.finish_reason).toBe('length');
    const safety = new GeminiStreamTranslator('g');
    expect(safety.push(text('x', { finishReason: 'SAFETY' }))!.at(-1)!.choices[0]!.finish_reason).toBe('content_filter');

    const tools = new GeminiStreamTranslator('g');
    const out = tools.push({
      candidates: [{ index: 0, content: { parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] }, finishReason: 'STOP' }],
    })!;
    const call = (out[0]!.choices[0]!.delta as { tool_calls: { index: number; id: string; type: string; function: { name: string; arguments: string } }[] }).tool_calls[0]!;
    expect(call).toMatchObject({ index: 0, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } });
    expect(call.id).toMatch(/^call_/);
    expect(out.at(-1)!.choices[0]!.finish_reason).toBe('tool_calls');
  });

  it('a blocked prompt becomes a content_filter finish', () => {
    const t = new GeminiStreamTranslator('g');
    const out = t.push({ promptFeedback: { blockReason: 'SAFETY' } })!;
    expect(out[0]!.choices[0]).toMatchObject({ finish_reason: 'content_filter', delta: { role: 'assistant' } });
    expect(t.finished).toBe(true);
  });

  it('usage comes from usageMetadata (thought tokens count as completion)', () => {
    const t = new GeminiStreamTranslator('g');
    t.push(text('x'));
    t.push({ ...text('', { finishReason: 'STOP' }), usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7, thoughtsTokenCount: 3, totalTokenCount: 15 } });
    expect(t.usageChunk()).toMatchObject({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 } });
  });

  it('skips thought parts; reports malformed events as null; not finished without finishReason', () => {
    const t = new GeminiStreamTranslator('g');
    const out = t.push({ candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: 'answer' }] } }] })!;
    expect(deltas(out)).toEqual([{ role: 'assistant', content: 'answer' }]);
    expect(t.push({ candidates: 'nope' })).toBeNull();
    expect(t.finished).toBe(false);
    expect(t.usageChunk()).toBeNull();
  });
});
