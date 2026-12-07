import { describe, expect, it } from 'vitest';
import { DEFAULT_SIMILARITY_THRESHOLD } from '../../src/config.js';
import { guardReport, loadPairs, mockEmbedder, scorePairs, sweep } from '../../bench/semanticEval.js';

describe('semantic cache false-positive set', () => {
  it('has 50+ similar-but-different pairs and 30+ paraphrase pairs', () => {
    const pairs = loadPairs();
    expect(pairs.filter((p) => p.label === 'different').length).toBeGreaterThanOrEqual(50);
    expect(pairs.filter((p) => p.label === 'same').length).toBeGreaterThanOrEqual(30);
    expect(new Set(pairs.map((p) => p.id)).size).toBe(pairs.length);
  });

  it('the guard blocks every pair that differs in numbers, dates, entities or negation, at any similarity', async () => {
    const report = guardReport(await scorePairs(loadPairs(), mockEmbedder));
    for (const kind of ['number', 'date', 'entity', 'negation']) {
      const [blocked, total] = (report.blockedByKind[kind] ?? '0/1').split('/');
      expect(blocked, kind).toBe(total);
    }
    expect(report.sameWronglyBlocked.length).toBeLessThanOrEqual(3);
  });

  it('with the guard, no false positive at the default threshold (mock embedder)', async () => {
    const rows = sweep(await scorePairs(loadPairs(), mockEmbedder), [DEFAULT_SIMILARITY_THRESHOLD]);
    expect(rows[0]?.falsePositiveRate).toBe(0);
  });
});
