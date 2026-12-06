import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../src/providers/mock/server.js';
import { SseParser, type SseEvent } from '../../src/streaming/sseParser.js';

const enc = new TextEncoder();

function parseAll(chunks: (string | Uint8Array)[]): SseEvent[] {
  const parser = new SseParser();
  const events: SseEvent[] = [];
  for (const c of chunks) events.push(...parser.push(typeof c === 'string' ? enc.encode(c) : c));
  events.push(...parser.end());
  return events;
}

/** Cuts bytes at random positions (including inside multi-byte characters and "\r\n"). */
function randomSplits(bytes: Uint8Array, rand: () => number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let i = 0;
  while (i < bytes.length) {
    const size = Math.max(0, Math.floor(rand() * 12)); // includes empty chunks
    parts.push(bytes.subarray(i, i + size));
    i += size;
  }
  return parts;
}

const chunk = (n: number, text: string) =>
  JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text }, finish_reason: null }], n });

describe('SseParser', () => {
  it('parses a single complete event', () => {
    expect(parseAll(['data: {"a":1}\n\n'])).toEqual([{ data: '{"a":1}' }]);
  });

  it('several events in one chunk, and one event across many chunks', () => {
    expect(parseAll(['data: 1\n\ndata: 2\n\ndata: 3\n\n'])).toEqual([{ data: '1' }, { data: '2' }, { data: '3' }]);
    expect(parseAll(['da', 'ta', ': hel', 'lo\n', '\n'])).toEqual([{ data: 'hello' }]);
  });

  it('handles \\n, \\r\\n and \\r line endings, including \\r\\n split across chunks', () => {
    expect(parseAll(['data: a\r\n\r\ndata: b\r\rdata: c\n\n'])).toEqual([{ data: 'a' }, { data: 'b' }, { data: 'c' }]);
    expect(parseAll(['data: a\r', '\n\r', '\n'])).toEqual([{ data: 'a' }]);
  });

  it('joins multi-line data, ignores comments (heartbeats) and unknown fields, keeps event/id', () => {
    const events = parseAll([': ping\n\nevent: delta\nid: 7\nretry: 100\nfoo: bar\ndata: line1\ndata: line2\n\n']);
    expect(events).toEqual([{ event: 'delta', id: '7', data: 'line1\nline2' }]);
  });

  it('strips only one leading space; a field without a colon has an empty value', () => {
    expect(parseAll(['data:  two spaces\n\ndata\n\n'])).toEqual([{ data: ' two spaces' }, { data: '' }]);
  });

  it('does not emit an event made only of comments or blank lines', () => {
    expect(parseAll([': keep-alive\n\n\n\n: OPENROUTER PROCESSING\n\n'])).toEqual([]);
  });

  it('strips a UTF-8 BOM at the start', () => {
    expect(parseAll([new Uint8Array([0xef, 0xbb, 0xbf]), 'data: x\n\n'])).toEqual([{ data: 'x' }]);
  });

  it('reassembles multi-byte UTF-8 characters split across chunks', () => {
    const bytes = enc.encode('data: héllo 👋 नमस्ते\n\n');
    const parts = Array.from(bytes, (b) => new Uint8Array([b])); // one byte per chunk
    expect(parseAll(parts)).toEqual([{ data: 'héllo 👋 नमस्ते' }]);
  });

  it('delivers a final event without the closing blank line, but drops a cut-off last line', () => {
    expect(parseAll(['data: last\n'])).toEqual([{ data: 'last' }]);
    expect(parseAll(['data: 1\n\ndata: {"trunc'])).toEqual([{ data: '1' }]);
  });

  it('random split points: 300 seeds give exactly the same events as an unsplit stream', () => {
    const texts = ['Hello', ' wörld', ' 👋🏽', ' नमस्ते', 'é́', ' "quoted"', ' end'];
    const payload =
      ': ping\r\n\r\n' +
      texts.map((t, i) => `data: ${chunk(i, t)}${i % 2 ? '\r\n\r\n' : '\n\n'}`).join('') +
      'event: x\ndata: a\ndata: b\n\n' +
      'data: [DONE]\n\n';
    const expected = parseAll([payload]);
    expect(expected).toHaveLength(texts.length + 2);
    const bytes = enc.encode(payload);
    for (let seed = 1; seed <= 300; seed++) {
      expect(parseAll(randomSplits(bytes, mulberry32(seed))), `seed ${seed}`).toEqual(expected);
    }
  });
});
