/**
 * Routing accuracy and estimated cost saved vs. always using the strong model, on the tuning set
 * (bench/routing-eval.json) and on held-out prompts never used for tuning
 * (bench/routing-heldout.json).
 *   npm run bench:routing   → prints a report, writes bench/results/routing-eval.json
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TIERS } from '../src/routing/classifier.js';
import { loadRoutingCases, OUTPUT_TOKENS, scoreRouting, TIER_PRICES, type RoutingReport } from './routingEval.js';

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function print(title: string, r: RoutingReport): void {
  console.log(`\n== ${title}: ${r.cases} labeled prompts`);
  console.log(`accuracy ${pct(r.accuracy)}  (under-routed ${r.underRouted}, over-routed ${r.overRouted})`);
  for (const t of TIERS) console.log(`  ${t.padEnd(9)} ${pct(r.byTier[t].accuracy).padStart(6)}  (${r.byTier[t].correct}/${r.byTier[t].cases})`);
  console.log('confusion (rows = labeled, columns = routed)');
  console.log(`${''.padEnd(10)}${TIERS.map((t) => t.padStart(9)).join('')}`);
  for (const t of TIERS) console.log(`${t.padEnd(10)}${TIERS.map((p) => String(r.confusion[t][p]).padStart(9)).join('')}`);
  console.log(`cost: always strong $${r.cost.alwaysStrongUsd.toFixed(4)}, routed $${r.cost.routedUsd.toFixed(4)} (saved ${pct(r.cost.savedPct)}), perfect labels $${r.cost.perfectRoutingUsd.toFixed(4)}`);
  for (const m of r.mistakes) console.log(`  miss ${m.id}: ${m.expected} → ${m.predicted} (${m.reason})`);
}

const tuning = scoreRouting(loadRoutingCases());
const heldout = scoreRouting(loadRoutingCases(fileURLToPath(new URL('./routing-heldout.json', import.meta.url))));
const combined = scoreRouting([...loadRoutingCases(), ...loadRoutingCases(fileURLToPath(new URL('./routing-heldout.json', import.meta.url)))]);
console.log(`Prices: ${TIERS.map((t) => `${t}=${TIER_PRICES[t].model}`).join(', ')}; assumed output tokens by labeled tier ${JSON.stringify(OUTPUT_TOKENS)}`);
print('tuning set (routing-eval.json)', tuning);
print('held-out set (routing-heldout.json)', heldout);
print('all prompts', combined);

const dir = fileURLToPath(new URL('./results/', import.meta.url));
mkdirSync(dir, { recursive: true });
writeFileSync(
  `${dir}routing-eval.json`,
  `${JSON.stringify({ generatedAt: new Date().toISOString(), tierPrices: TIER_PRICES, outputTokens: OUTPUT_TOKENS, tuning, heldout, combined }, null, 2)}\n`,
);
