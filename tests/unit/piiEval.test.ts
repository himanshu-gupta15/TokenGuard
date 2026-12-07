/** Guards PII detection quality on the labeled set (bench/pii-eval.json). */
import { describe, expect, it } from 'vitest';
import { loadPiiCases, scorePii } from '../../bench/piiEval.js';

describe('PII eval set', () => {
  const report = scorePii(loadPiiCases());

  it('has 150+ labeled cases, including tricky non-PII numbers', () => {
    expect(report.cases).toBeGreaterThanOrEqual(150);
    expect(loadPiiCases().filter((c) => c.category.startsWith('negative:')).length).toBeGreaterThanOrEqual(50);
  });

  it('keeps overall precision ≥ 98% and recall ≥ 95%', () => {
    expect(report.overall.precision).toBeGreaterThanOrEqual(0.98);
    expect(report.overall.recall).toBeGreaterThanOrEqual(0.95);
  });

  it('every type keeps precision ≥ 95% and recall ≥ 90%', () => {
    for (const [type, s] of Object.entries(report.byType)) {
      expect(s.precision, type).toBeGreaterThanOrEqual(0.95);
      expect(s.recall, type).toBeGreaterThanOrEqual(0.9);
    }
  });

  it('misses only the documented hard cases', () => {
    expect(report.falseNegatives.every((f) => f.category === 'hard_positive')).toBe(true);
  });
});
