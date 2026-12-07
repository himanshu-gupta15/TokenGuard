/** Scores the PII detectors against the labeled set in bench/pii-eval.json. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { detectPii, PII_TYPES, type PiiType } from '../src/pii/detectors.js';

export interface PiiCase {
  id: string;
  category: string;
  text: string;
  pii: { type: string; value: string }[];
  note?: string;
}

export interface Score {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

export interface PiiReport {
  cases: number;
  overall: Score;
  byType: Record<PiiType, Score>;
  falsePositives: { id: string; category: string; type: string; value: string }[];
  falseNegatives: { id: string; category: string; type: string; value: string; note?: string }[];
}

export function loadPiiCases(path = fileURLToPath(new URL('./pii-eval.json', import.meta.url))): PiiCase[] {
  return (JSON.parse(readFileSync(path, 'utf8')) as { cases: PiiCase[] }).cases;
}

const score = (tp: number, fp: number, fn: number): Score => {
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  return { tp, fp, fn, precision, recall, f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall) };
};

/** A detection counts when its type and exact text match a label of the same case. */
export function scorePii(cases: PiiCase[]): PiiReport {
  const all = new Set<PiiType>(PII_TYPES);
  const counts = Object.fromEntries(PII_TYPES.map((t) => [t, { tp: 0, fp: 0, fn: 0 }])) as Record<PiiType, { tp: number; fp: number; fn: number }>;
  const falsePositives: PiiReport['falsePositives'] = [];
  const falseNegatives: PiiReport['falseNegatives'] = [];
  for (const c of cases) {
    const found = detectPii(c.text, all).map((m) => `${m.type}\u0000${m.value}`);
    const labels = c.pii.map((l) => `${l.type}\u0000${l.value}`);
    for (const f of found) {
      const [type = '', value = ''] = f.split('\u0000');
      const bucket = counts[type as PiiType];
      if (labels.includes(f)) bucket.tp++;
      else {
        bucket.fp++;
        falsePositives.push({ id: c.id, category: c.category, type, value });
      }
    }
    for (const l of c.pii) {
      if (found.includes(`${l.type}\u0000${l.value}`)) continue;
      const bucket = counts[l.type as PiiType];
      if (bucket) bucket.fn++;
      falseNegatives.push({ id: c.id, category: c.category, type: l.type, value: l.value, ...(c.note ? { note: c.note } : {}) });
    }
  }
  const byType = Object.fromEntries(PII_TYPES.map((t) => [t, score(counts[t].tp, counts[t].fp, counts[t].fn)])) as Record<PiiType, Score>;
  const total = PII_TYPES.reduce((acc, t) => ({ tp: acc.tp + counts[t].tp, fp: acc.fp + counts[t].fp, fn: acc.fn + counts[t].fn }), { tp: 0, fp: 0, fn: 0 });
  return { cases: cases.length, overall: score(total.tp, total.fp, total.fn), byType, falsePositives, falseNegatives };
}
