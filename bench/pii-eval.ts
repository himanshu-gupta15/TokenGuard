/**
 * PII detection precision/recall on bench/pii-eval.json.
 *   npx tsx bench/pii-eval.ts        → prints a table, writes bench/results/pii-eval.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadPiiCases, scorePii } from './piiEval.js';

const report = scorePii(loadPiiCases());
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
console.log(`PII detection on ${report.cases} labeled cases\n`);
console.log('type      precision  recall   f1      tp  fp  fn');
for (const [type, s] of [...Object.entries(report.byType), ['ALL', report.overall] as const]) {
  console.log(`${type.padEnd(9)} ${pct(s.precision).padStart(9)} ${pct(s.recall).padStart(7)} ${pct(s.f1).padStart(7)} ${String(s.tp).padStart(4)} ${String(s.fp).padStart(3)} ${String(s.fn).padStart(3)}`);
}
if (report.falsePositives.length > 0) console.log('\nFalse positives:', report.falsePositives);
if (report.falseNegatives.length > 0) console.log('\nFalse negatives:', report.falseNegatives);

const dir = fileURLToPath(new URL('./results/', import.meta.url));
mkdirSync(dir, { recursive: true });
writeFileSync(`${dir}pii-eval.json`, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...report }, null, 2)}\n`);
