/** Scores the routing classifier on bench/routing-eval.json and estimates cost vs. always-strong. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { costMicros, type Price } from '../src/accounting/pricing.js';
import { requestNeeds } from '../src/routing/capabilities.js';
import { HeuristicClassifier, TIERS, type RouteClassifier, type Tier } from '../src/routing/classifier.js';
import { parseChatRequest } from '../src/validation/chatRequest.js';

export interface RoutingCase {
  id: string;
  expected: Tier;
  messages: { role: string; content: string }[];
  max_tokens?: number;
}

/**
 * Reference prices (USD per million tokens) of the default tier models in .env.example:
 * cheap = llama-3.1-8b (Groq), standard = gpt-4o-mini, strong = gpt-4o (seed price table).
 */
export const TIER_PRICES: Record<Tier, Price & { model: string }> = {
  cheap: { model: 'llama-3.1-8b-instant', inputPerMTok: 0.05, outputPerMTok: 0.08 },
  standard: { model: 'gpt-4o-mini', inputPerMTok: 0.15, outputPerMTok: 0.6 },
  strong: { model: 'gpt-4o', inputPerMTok: 2.5, outputPerMTok: 10 },
};
/** Assumed answer length by the prompt's labeled tier (or its max_tokens, if lower). */
export const OUTPUT_TOKENS: Record<Tier, number> = { cheap: 80, standard: 400, strong: 1000 };

export interface RoutingReport {
  cases: number;
  accuracy: number;
  byTier: Record<Tier, { cases: number; correct: number; accuracy: number }>;
  /** confusion[expected][predicted] */
  confusion: Record<Tier, Record<Tier, number>>;
  /** Prompts sent to a lower tier than labeled (risk to answer quality). */
  underRouted: number;
  overRouted: number;
  cost: { routedUsd: number; alwaysStrongUsd: number; savedUsd: number; savedPct: number; perfectRoutingUsd: number };
  mistakes: { id: string; expected: Tier; predicted: Tier; reason: string }[];
}

export function loadRoutingCases(path = fileURLToPath(new URL('./routing-eval.json', import.meta.url))): RoutingCase[] {
  return (JSON.parse(readFileSync(path, 'utf8')) as { cases: RoutingCase[] }).cases;
}

const rank = (t: Tier) => TIERS.indexOf(t);

export function scoreRouting(cases: RoutingCase[], classifier: RouteClassifier = new HeuristicClassifier()): RoutingReport {
  const zero = () => Object.fromEntries(TIERS.map((t) => [t, 0])) as Record<Tier, number>;
  const confusion = Object.fromEntries(TIERS.map((t) => [t, zero()])) as Record<Tier, Record<Tier, number>>;
  const mistakes: RoutingReport['mistakes'] = [];
  let correct = 0;
  let underRouted = 0;
  let overRouted = 0;
  let routed = 0;
  let strong = 0;
  let perfect = 0;
  for (const c of cases) {
    const request = parseChatRequest({ model: 'auto', messages: c.messages, ...(c.max_tokens ? { max_tokens: c.max_tokens } : {}) });
    const needs = requestNeeds(request);
    const decision = classifier.classify(request, needs);
    confusion[c.expected][decision.tier]++;
    if (decision.tier === c.expected) correct++;
    else mistakes.push({ id: c.id, expected: c.expected, predicted: decision.tier, reason: decision.reason });
    if (rank(decision.tier) < rank(c.expected)) underRouted++;
    if (rank(decision.tier) > rank(c.expected)) overRouted++;
    const output = Math.min(OUTPUT_TOKENS[c.expected], c.max_tokens ?? Infinity);
    routed += costMicros(TIER_PRICES[decision.tier], needs.promptTokens, output);
    strong += costMicros(TIER_PRICES.strong, needs.promptTokens, output);
    perfect += costMicros(TIER_PRICES[c.expected], needs.promptTokens, output);
  }
  const byTier = Object.fromEntries(
    TIERS.map((t) => {
      const total = TIERS.reduce((n, p) => n + confusion[t][p], 0);
      return [t, { cases: total, correct: confusion[t][t], accuracy: total === 0 ? 1 : confusion[t][t] / total }];
    }),
  ) as RoutingReport['byTier'];
  const usd = (micros: number) => micros / 1e6;
  return {
    cases: cases.length,
    accuracy: correct / cases.length,
    byTier,
    confusion,
    underRouted,
    overRouted,
    cost: {
      routedUsd: usd(routed),
      alwaysStrongUsd: usd(strong),
      savedUsd: usd(strong - routed),
      savedPct: strong === 0 ? 0 : (strong - routed) / strong,
      perfectRoutingUsd: usd(perfect),
    },
    mistakes,
  };
}
