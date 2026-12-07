/**
 * Cache hit rate and cost saved on a realistic query stream, through the real gateway
 * (Redis exact cache, Qdrant semantic cache, number/entity guard).
 *
 * Query set: every "same" pair in bench/semantic-pairs.json is one intent with two phrasings;
 * every "different" pair is two intents. Popularity follows a Zipf law (a few questions are
 * asked a lot, most rarely), the phrasing is picked at random, and the order is seeded.
 * The mock echoes the question, so a cached answer tells which intent it was stored for:
 * a hit that returns another intent's answer is a wrong hit.
 *
 *   npm run bench:cache                                   mock embedder (exact numbers are real; semantic ones are wiring only)
 *   GEMINI_API_KEY=... BENCH_EMBEDDER=gemini npm run bench:cache
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'undici';
import { loadPairs } from './semanticEval.js';
import { benchEnv, build, machine, prepareDatastores, ROOT, setupTenant, startGateway, startMock, usageRows } from './lib/stack.js';

const REQUESTS = Number(process.env.BENCH_CACHE_REQUESTS ?? 2000);
/** Share of traffic that is one-off questions (order numbers, names): never cacheable. */
const UNIQUE_SHARE = Number(process.env.BENCH_CACHE_UNIQUE_SHARE ?? 0.4);
const TAIL_TEMPLATES = [
  (n: number) => `What is the status of order #${n}?`,
  (n: number) => `Why was my refund of ${n % 5000} rupees for booking ${n} delayed?`,
  (n: number) => `Summarize support ticket ${n} in two lines`,
  (n: number) => `Is flight AI${n % 1000} on ${1 + (n % 28)} March delayed?`,
  (n: number) => `Change the delivery address for order ${n} to flat ${n % 900}`,
];
const ZIPF_S = 1.0;
const SEED = 7;
const embedderKind = process.env.BENCH_EMBEDDER ?? 'mock';

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Intents: phrasings joined by "same" pairs (a phrasing used in several pairs is one intent).
const parent = new Map<string, string>();
const find = (x: string): string => {
  const p = parent.get(x) ?? x;
  if (p === x) return x;
  const root = find(p);
  parent.set(x, root);
  return root;
};
for (const p of loadPairs()) {
  parent.set(p.a, find(p.a));
  parent.set(p.b, find(p.b));
  if (p.label === 'same') parent.set(find(p.a), find(p.b));
}
const groups = new Map<string, string[]>();
for (const phrase of parent.keys()) groups.set(find(phrase), [...(groups.get(find(phrase)) ?? []), phrase]);
const intents: string[][] = [...groups.values()];
const random = mulberry32(SEED);
// Shuffle so popularity does not follow file order, then weight by 1 / rank^s.
const order = intents.map((_, i) => i).sort(() => random() - 0.5);
const weights = order.map((_, rank) => 1 / (rank + 1) ** ZIPF_S);
const total = weights.reduce((a, b) => a + b, 0);
const pickIntent = () => {
  let x = random() * total;
  for (let r = 0; r < order.length; r++) {
    x -= weights[r] ?? 0;
    if (x <= 0) return order[r] ?? 0;
  }
  return order.at(-1) ?? 0;
};
const TAIL = -1;
const stream = Array.from({ length: REQUESTS }, (_, i) => {
  if (random() < UNIQUE_SHARE) {
    const template = TAIL_TEMPLATES[Math.floor(random() * TAIL_TEMPLATES.length)] ?? TAIL_TEMPLATES[0];
    return { intent: TAIL, prompt: template ? template(100_000 + i * 7919) : '' };
  }
  const intent = pickIntent();
  const phrasings = intents[intent] ?? [];
  return { intent, prompt: phrasings[Math.floor(random() * phrasings.length)] ?? '' };
});
const intentOf = new Map<string, number>();
intents.forEach((ps, i) => ps.forEach((p) => intentOf.set(p, i)));

const env = benchEnv();
const credentials: Record<string, string> = {};
const gatewayEnv: Record<string, string> = { CACHE_ENABLED: 'true', EMBEDDING_PROVIDER: embedderKind };
if (embedderKind === 'gemini' || embedderKind === 'openai') {
  const name = embedderKind === 'gemini' ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY';
  const key = process.env[name];
  if (!key) throw new Error(`${name} is required for BENCH_EMBEDDER=${embedderKind}`);
  credentials[embedderKind] = key;
  if (process.env.BENCH_EMBEDDING_MODEL) gatewayEnv.EMBEDDING_MODEL = process.env.BENCH_EMBEDDING_MODEL;
} else if (embedderKind === 'mock') {
  gatewayEnv.EMBEDDING_MODEL = 'mock-embed';
} else throw new Error('BENCH_EMBEDDER must be mock, gemini or openai');

console.log('building and preparing datastores…');
build();
await prepareDatastores(env);
const tenant = await setupTenant(env, credentials);
const mock = await startMock();
const gateway = await startGateway(env, mock.url, gatewayEnv);

const counts = { 'hit-exact': 0, 'hit-semantic': 0, miss: 0, other: 0 };
const wrongHits: { asked: string; served: string; similarity: string | null }[] = [];
let key: { id: string; plaintext: string };
try {
  key = await tenant.newKey();
  for (const item of stream) {
    const res = await request(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key.plaintext}` },
      body: JSON.stringify({ model: 'mock-small', temperature: 0, messages: [{ role: 'user', content: item.prompt }], mock: { echo: true } }),
    });
    const body = (await res.body.json()) as { choices?: { message?: { content?: string } }[] };
    const status = String(res.headers['x-tokenguard-cache'] ?? 'other');
    if (status in counts) counts[status as keyof typeof counts]++;
    else counts.other++;
    const served = body.choices?.[0]?.message?.content ?? '';
    if (status.startsWith('hit') && intentOf.get(served) !== item.intent) {
      wrongHits.push({ asked: item.prompt, served, similarity: (res.headers['x-tokenguard-cache-similarity'] as string | undefined) ?? null });
    }
  }
} finally {
  await gateway.stop();
  await mock.stop();
  await tenant.close();
}

const rows = await usageRows<{ cost_usd: string; cost_saved_usd: string }>(env, key.id, REQUESTS, 'toString(cost_usd) AS cost_usd, toString(cost_saved_usd) AS cost_saved_usd');
const spent = rows.reduce((s, r) => s + Number(r.cost_usd), 0);
const saved = rows.reduce((s, r) => s + Number(r.cost_saved_usd), 0);
const hits = counts['hit-exact'] + counts['hit-semantic'];
const uniquePrompts = new Set(stream.map((s) => s.prompt)).size;
const uniqueIntents = new Set(stream.map((s) => (s.intent === TAIL ? s.prompt : String(s.intent)))).size;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const result = {
  generatedAt: new Date().toISOString(),
  machine: machine(),
  embedder: embedderKind,
  wiringOnlySemantic: embedderKind === 'mock',
  setup: { requests: REQUESTS, intents: intents.length, unique_share: UNIQUE_SHARE, zipf_s: ZIPF_S, seed: SEED, threshold: 'default (0.95)', temperature: 0 },
  counts,
  hitRate: hits / REQUESTS,
  exactHitRate: counts['hit-exact'] / REQUESTS,
  semanticHitRate: counts['hit-semantic'] / REQUESTS,
  /** Best possible: every repeat of a phrasing (exact) / of an intent (perfect semantic cache). */
  ceiling: { exact: 1 - uniquePrompts / REQUESTS, semantic: 1 - uniqueIntents / REQUESTS },
  wrongHits: wrongHits.length,
  wrongHitExamples: wrongHits.slice(0, 10),
  cost: { spentUsd: spent, savedUsd: saved, withoutCacheUsd: spent + saved, savedPct: saved / (spent + saved) },
};
console.log(`embedder ${embedderKind}: ${REQUESTS} requests over ${uniqueIntents} intents / ${uniquePrompts} phrasings`);
if (embedderKind === 'mock') console.log('NOTE: mock embedder (bag of words). Exact-cache numbers are real; semantic numbers only check the wiring.');
console.log(`hit rate ${pct(result.hitRate)} (exact ${pct(result.exactHitRate)}, semantic ${pct(result.semanticHitRate)}); ceilings: exact ${pct(result.ceiling.exact)}, perfect semantic ${pct(result.ceiling.semantic)}`);
console.log(`wrong hits: ${wrongHits.length}`);
console.log(`cost: $${spent.toFixed(6)} spent, $${saved.toFixed(6)} saved (${pct(result.cost.savedPct)} of the no-cache cost)`);
mkdirSync(`${ROOT}bench/results`, { recursive: true });
writeFileSync(`${ROOT}bench/results/cache-eval.${embedderKind}.json`, `${JSON.stringify(result, null, 2)}\n`);
console.log(`wrote bench/results/cache-eval.${embedderKind}.json`);
