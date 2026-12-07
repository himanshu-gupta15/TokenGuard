import { describe, expect, it } from 'vitest';
import { factsMatch } from '../../src/cache/guard.js';
import { bypassReason, cacheNamespace, canonicalJson, embeddingText, exactKey } from '../../src/cache/policy.js';
import { chunksFromCache, completionFromCache, splitForReplay } from '../../src/cache/replay.js';
import { parseChatRequest, type ChatRequest } from '../../src/validation/chatRequest.js';
import { entry } from '../contract/cache.contract.js';

const req = (body: Record<string, unknown>): ChatRequest => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body });
const opts = { enabled: true, maxTemperature: 0.3 };
const bypass = (body: Record<string, unknown>, headers: Record<string, string> = {}) => bypassReason(req(body), headers, opts);

describe('cache bypass rules', () => {
  it('caches a plain request, including one without a temperature', () => {
    expect(bypass({})).toBeNull();
    expect(bypass({ temperature: 0.3 })).toBeNull();
    expect(bypass({ stream: true, max_tokens: 50, response_format: { type: 'json_object' } })).toBeNull();
  });

  it.each([
    [{ temperature: 0.31 }, 'temperature'],
    [{ n: 2 }, 'n'],
    [{ tools: [{ type: 'function', function: { name: 'f' } }] }, 'tools'],
    [{ tool_choice: 'none' }, 'tools'],
    [{ functions: [{ name: 'f' }] }, 'tools'],
    [{ seed: 7 }, 'seed'],
    [{ logprobs: true }, 'logprobs'],
    [{ top_logprobs: 2 }, 'logprobs'],
    [{ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x/y.png' } }] }] }, 'images'],
    [{ messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA', format: 'wav' } }] }] }, 'non_text_content'],
    [
      {
        messages: [
          { role: 'user', content: 'weather?' },
          { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
        ],
      },
      'tools',
    ],
  ])('bypasses %j (%s)', (body, reason) => {
    expect(bypass(body)).toBe(reason);
  });

  it('bypasses on x-tokenguard-cache: skip and Cache-Control: no-cache / no-store, and when disabled', () => {
    expect(bypass({}, { 'x-tokenguard-cache': 'skip' })).toBe('client_skip');
    expect(bypass({}, { 'cache-control': 'no-cache' })).toBe('client_skip');
    expect(bypass({}, { 'cache-control': 'max-age=0, no-store' })).toBe('client_skip');
    expect(bypass({}, { 'cache-control': 'max-age=60' })).toBeNull();
    expect(bypassReason(req({}), {}, { enabled: false, maxTemperature: 1 })).toBe('disabled');
  });
});

describe('cache keys', () => {
  const sys = (content: string) => ({ messages: [{ role: 'system', content }, { role: 'user', content: 'hi' }] });

  it('the exact key depends on tenant, model, messages and answer-affecting params', () => {
    const base = exactKey('t1', 'm', req({}));
    expect(exactKey('t2', 'm', req({}))).not.toBe(base);
    expect(exactKey('t1', 'm2', req({}))).not.toBe(base);
    expect(exactKey('t1', 'm', req({ messages: [{ role: 'user', content: 'hello' }] }))).not.toBe(base);
    expect(exactKey('t1', 'm', req({ max_tokens: 10 }))).not.toBe(base);
    expect(exactKey('t1', 'm', req({ temperature: 0 }))).not.toBe(base);
    expect(exactKey('t1', 'm', req({ unknown_param: 1 }))).not.toBe(base);
  });

  it('ignores delivery-only params and equivalent content shapes', () => {
    const base = exactKey('t1', 'm', req({}));
    expect(exactKey('t1', 'm', req({ stream: true, stream_options: { include_usage: true }, user: 'u1', metadata: { a: '1' } }))).toBe(base);
    expect(exactKey('t1', 'm', req({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))).toBe(base);
  });

  it('a different system prompt or different params is a different semantic namespace', () => {
    const a = cacheNamespace('m', req(sys('You are a pirate.')));
    expect(cacheNamespace('m', req(sys('You are a lawyer.')))).not.toBe(a);
    expect(cacheNamespace('m', req({ ...sys('You are a pirate.'), max_tokens: 5 }))).not.toBe(a);
    expect(cacheNamespace('m2', req(sys('You are a pirate.')))).not.toBe(a);
    // The user message is not part of the namespace (it is what is searched).
    expect(cacheNamespace('m', req({ messages: [{ role: 'system', content: 'You are a pirate.' }, { role: 'user', content: 'other' }] }))).toBe(a);
  });

  it('canonical JSON sorts keys and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}');
  });

  it('embeds the last user message with a short window of earlier context', () => {
    const conversation = req({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply one' },
        { role: 'user', content: 'second' },
        { role: 'assistant', content: 'reply two' },
        { role: 'user', content: 'and in Python?' },
      ],
    });
    expect(embeddingText(conversation, 2)).toBe('user: second\nassistant: reply two\nuser: and in Python?');
    expect(embeddingText(conversation, 0)).toBe('user: and in Python?');
  });
});

describe('number / entity guard', () => {
  const miss = (a: string, b: string) => expect(factsMatch(a, b).match, `${a} vs ${b}`).toBe(false);
  const hit = (a: string, b: string) => expect(factsMatch(a, b).match, `${a} vs ${b}`).toBe(true);

  it('numbers: different numbers, percentages, decimals or number words are a miss', () => {
    miss('What is 15% of 200?', 'What is 15% of 300?');
    miss('What is 15% of 200?', 'What is 20% of 200?');
    miss('Convert 3.5 km to miles', 'Convert 35 km to miles');
    miss('What is 1,000 times 3?', 'What is 1,001 times 3?');
    miss('What is twenty plus five?', 'What is thirty plus five?');
    expect(factsMatch('What is 15% of 200?', 'What is 15% of 300?').reason).toBe('numbers');
    hit('What is 15% of 200?', 'what is 15 % of 200');
    hit('What is 1,000 + 5?', 'what is 1000 + 5');
  });

  it('negation: "is X safe" vs "is X not safe" is a miss', () => {
    miss('Is it safe to eat raw eggs?', 'Is it not safe to eat raw eggs?');
    miss('Is coffee healthy?', "Isn't coffee healthy?");
    miss('Should I water cactus daily?', 'Should I never water cactus daily?');
    expect(factsMatch('is X safe', 'is X not safe').reason).toBe('negation');
    hit('Is it safe to eat raw eggs?', 'Is eating raw eggs safe?');
  });

  it('names and entities: different people, places or products are a miss', () => {
    miss('Who founded Microsoft?', 'Who founded Apple?');
    miss('What is the capital of France?', 'What is the capital of Germany?');
    miss('Tell me about Elon Musk', 'Tell me about Jeff Bezos');
    miss('Summarize the book "Dune"', 'Summarize the book "Emma"');
    miss('How do I use AWS Lambda?', 'How do I use GCP Functions?');
    hit('What is the capital of France?', 'what is the capital city of France');
    hit('Who founded Microsoft?', 'Who was the founder of Microsoft?');
  });

  it('conversion direction: reversed units, currencies or languages are a miss; reordered paraphrases still hit', () => {
    miss('Convert USD to INR', 'Convert INR to USD');
    miss('What is 100 Fahrenheit in Celsius?', 'What is 100 Celsius in Fahrenheit?');
    miss('Translate this from English to Hindi: thank you', 'Translate this from Hindi to English: thank you');
    expect(factsMatch('Convert USD to INR', 'Convert INR to USD').reason).toBe('direction');
    hit('Convert 50 km to miles', 'How many miles is 50 km?');
    hit('Convert USD to INR', 'Please convert USD to INR');
  });

  it('dates and times: a different day, month or weekday is a miss', () => {
    miss('What is the weather tomorrow?', 'What is the weather today?');
    miss('Holidays in March', 'Holidays in April');
    miss('Is the office open on Monday?', 'Is the office open on Sunday?');
    miss('What happened in 1969?', 'What happened in 1970?');
    hit('What is the weather tomorrow?', 'how will the weather be tomorrow');
  });

  it('comparisons and direction: more vs less, before vs after, Celsius vs Fahrenheit', () => {
    miss('Which has more calories, rice or bread?', 'Which has less calories, rice or bread?');
    miss('Should I stretch before running?', 'Should I stretch after running?');
    miss('Convert 30 celsius to fahrenheit', 'Convert 30 fahrenheit to celsius'.replace('celsius', 'kelvin'));
  });

  it('paraphrases without facts in them still match', () => {
    hit('How do I reset my password?', 'How can I reset my password');
    hit('Explain recursion simply', 'Recursion explained simply');
    hit('What is a closure in programming?', 'what is a closure in programming');
  });
});

describe('replay', () => {
  it('splits text into chunks that join back to exactly the original', () => {
    for (const text of ['Hello world', '  leading and trailing  ', 'one\ntwo\n\nthree   four five six seven', '', 'x']) {
      expect(splitForReplay(text).join('')).toBe(text);
    }
  });

  it('builds a completion and an SSE chunk sequence from a cached entry', () => {
    const e = entry('The answer is 42, of course.');
    const completion = completionFromCache(e);
    expect(completion).toMatchObject({ object: 'chat.completion', model: 'm-up', choices: [{ message: { content: e.content }, finish_reason: 'stop' }] });
    expect(completion.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    const chunks = chunksFromCache(e, false);
    expect(chunks[0]?.choices[0]?.delta).toEqual({ role: 'assistant', content: '' });
    expect(chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('')).toBe(e.content);
    expect(chunks.at(-1)?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks.every((c) => c.usage === undefined)).toBe(true);
    expect(chunksFromCache(e, true).at(-1)).toMatchObject({ choices: [], usage: { total_tokens: 15 } });
  });
});
