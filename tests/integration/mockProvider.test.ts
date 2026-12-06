import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { embed, mulberry32, startMockProvider, type RunningMock } from '../../src/providers/mock/server.js';

let mock: RunningMock;
beforeAll(async () => {
  mock = await startMockProvider();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => mock.reset());

const messages = [{ role: 'user', content: 'Say hello' }];

function chat(body: object, signal?: AbortSignal): Promise<Response> {
  return fetch(`${mock.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    body: JSON.stringify({ model: 'mock-small', messages, ...body }),
    signal,
  });
}

/** Reads the raw byte chunks of a streaming response (until end or error). */
async function readRaw(res: Response): Promise<{ chunks: Buffer[]; error?: unknown }> {
  const chunks: Buffer[] = [];
  const reader = res.body!.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { chunks };
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    return { chunks, error };
  }
}

/** Test-only SSE split: full payload -> data strings. (The real parser comes in Phase 2.) */
function sseData(payload: string): string[] {
  return payload
    .split('\n\n')
    .filter(Boolean)
    .map((event) => event.replace(/^data: /, ''));
}

describe('mock provider: normal responses', () => {
  it('non-stream: OpenAI chat.completion shape with usage', async () => {
    const res = await chat({ mock: { content: 'Hi there friend' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      object: string;
      choices: { message: { content: string }; finish_reason: string }[];
      usage: { completion_tokens: number };
    };
    expect(body.object).toBe('chat.completion');
    expect(body.choices[0]?.message.content).toBe('Hi there friend');
    expect(body.choices[0]?.finish_reason).toBe('stop');
    expect(body.usage.completion_tokens).toBe(3);
  });

  it('n > 1 returns n choices; omit_usage drops usage', async () => {
    const body = (await (await chat({ n: 3, mock: { omit_usage: true } })).json()) as {
      choices: unknown[];
      usage?: unknown;
    };
    expect(body.choices).toHaveLength(3);
    expect(body.usage).toBeUndefined();
  });

  it('stream: role chunk, content chunks, finish chunk, usage chunk, [DONE]', async () => {
    const res = await chat({ stream: true, stream_options: { include_usage: true }, mock: { content: 'a b c' } });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const { chunks } = await readRaw(res);
    const events = sseData(Buffer.concat(chunks).toString('utf8'));
    expect(events.at(-1)).toBe('[DONE]');
    const parsed = events.slice(0, -1).map((e) => JSON.parse(e) as { choices: { delta: { content?: string }; finish_reason: string | null }[]; usage?: { completion_tokens: number } });
    const text = parsed.map((p) => p.choices[0]?.delta.content ?? '').join('');
    expect(text).toBe('a b c');
    expect(parsed.find((p) => p.choices[0]?.finish_reason)?.choices[0]?.finish_reason).toBe('stop');
    expect(parsed.at(-1)?.usage?.completion_tokens).toBe(3);
  });

  it('stream without include_usage sends no usage chunk', async () => {
    const { chunks } = await readRaw(await chat({ stream: true }));
    expect(Buffer.concat(chunks).toString()).not.toContain('"usage"');
  });

  it('latency_ms delays the first byte; token_delay_ms paces chunks', async () => {
    const started = Date.now();
    const res = await chat({ stream: true, mock: { latency_ms: 150, token_delay_ms: 30, content: 'one two three four' } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    await readRaw(res);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140 + 4 * 25);
  });
});

describe('mock provider: failures', () => {
  it.each([500, 503, 400])('returns HTTP %i with an OpenAI error body', async (status) => {
    const res = await chat({ mock: { scenario: 'error', status } });
    expect(res.status).toBe(status);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(`mock_${status}`);
  });

  it('429 with Retry-After', async () => {
    const res = await chat({ mock: { scenario: 'error', status: 429, retry_after: 3 } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('3');
  });

  it('429 without Retry-After', async () => {
    const res = await chat({ mock: { scenario: 'error', status: 429 } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it('malformed: 200 with a body that is not valid JSON', async () => {
    const res = await chat({ mock: { scenario: 'malformed' } });
    expect(res.status).toBe(200);
    await expect(res.json()).rejects.toThrow();
  });

  it('malformed stream: an event that is not JSON', async () => {
    const { chunks } = await readRaw(await chat({ stream: true, mock: { scenario: 'malformed' } }));
    const events = sseData(Buffer.concat(chunks).toString());
    expect(() => JSON.parse(events[0]!)).toThrow();
  });

  it('midstream_fail: drops the connection after N content chunks, without [DONE]', async () => {
    const res = await chat({ stream: true, mock: { scenario: 'midstream_fail', fail_after_chunks: 2, content: 'a b c d e' } });
    const { chunks, error } = await readRaw(res);
    expect(error).toBeDefined();
    const payload = Buffer.concat(chunks).toString();
    expect(payload).not.toContain('[DONE]');
    const contents = sseData(payload).map((e) => (JSON.parse(e) as { choices: { delta: { content?: string } }[] }).choices[0]?.delta.content);
    expect(contents.filter((c) => c)).toEqual(['a', ' b']);
  });

  it('hang: never answers until the client aborts', async () => {
    const started = Date.now();
    await expect(chat({ mock: { scenario: 'hang' } }, AbortSignal.timeout(200))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('rejects a request without messages', async () => {
    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('mock provider: split SSE', () => {
  const content = 'Héllo wörld 👋 with ünïcode and several more words to split';

  it('re-cut stream carries the same bytes as the unsplit stream', async () => {
    const plain = await readRaw(await chat({ stream: true, mock: { content } }));
    for (const seed of [1, 2, 3, 99]) {
      const split = await readRaw(await chat({ stream: true, mock: { content, split_sse: true, split_seed: seed } }));
      const strip = (s: string) => s.replace(/"(id|created)":("[^"]*"|\d+)/g, '');
      expect(strip(Buffer.concat(split.chunks).toString('utf8'))).toBe(strip(Buffer.concat(plain.chunks).toString('utf8')));
    }
  });

  it('actually splits events mid-way', async () => {
    const { chunks } = await readRaw(await chat({ stream: true, mock: { content, split_sse: true, split_seed: 7, token_delay_ms: 5 } }));
    // At least one raw write must end somewhere other than an event boundary.
    expect(chunks.some((c) => !c.toString('latin1').endsWith('\n\n'))).toBe(true);
  });

  it('PRNG is deterministic per seed', () => {
    const a = mulberry32(5);
    const b = mulberry32(5);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });
});

describe('mock provider: other endpoints', () => {
  it('GET /v1/models lists models', async () => {
    const body = (await (await fetch(`${mock.url}/v1/models`)).json()) as { data: { id: string }[] };
    expect(body.data.map((m) => m.id)).toContain('mock-small');
  });

  it('embeddings are deterministic, unit length, and similar for similar text', async () => {
    const res = await fetch(`${mock.url}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-embed', input: ['the cat sat', 'the cat sat down'], dimensions: 32 }),
    });
    const body = (await res.json()) as { data: { embedding: number[] }[] };
    const [a, b] = body.data.map((d) => d.embedding);
    expect(a).toHaveLength(32);
    expect(Math.hypot(...a!)).toBeCloseTo(1);
    expect(a).toEqual(embed('the cat sat', 32));
    const cos = a!.reduce((s, v, i) => s + v * b![i]!, 0);
    expect(cos).toBeGreaterThan(0.7);
  });

  it('records requests and counts per path for assertions', async () => {
    await chat({ tools: [{ type: 'function', function: { name: 'f' } }], seed: 1 });
    await chat({});
    expect(mock.counts['/v1/chat/completions']).toBe(2);
    expect(mock.requests[0]?.body).toMatchObject({ seed: 1, tools: [{ type: 'function' }] });
    expect(mock.requests[0]?.headers.authorization).toBe('Bearer test');
  });
});
