/**
 * Semantic cache false-positive rate on "similar but different" query pairs (bench/semantic-pairs.json),
 * with and without the number/entity guard, plus the hit rate on true paraphrases.
 *
 *   npm run bench:semantic                       mock embedder (bag of words): checks the wiring only
 *   GEMINI_API_KEY=... BENCH_EMBEDDER=gemini npm run bench:semantic
 *   OPENAI_API_KEY=... BENCH_EMBEDDER=openai npm run bench:semantic
 * BENCH_EMBEDDING_MODEL overrides the model. Results: bench/results/semantic-eval.<embedder>.json.
 * The API key is read from the environment and never printed or written.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SIMILARITY_THRESHOLD as CACHE_DEFAULT_THRESHOLD } from '../src/config.js';
import { guardReport, loadPairs, mockEmbedder, scorePairs, sweep, type EmbedFn } from './semanticEval.js';

const kind = process.env.BENCH_EMBEDDER ?? 'mock';

function apiKey(name: string): string {
  const key = process.env[name];
  if (!key) throw new Error(`${name} is required for BENCH_EMBEDDER=${kind}`);
  return key;
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  return res.json();
}

function embedderFor(): { name: string; model: string; fn: EmbedFn } {
  if (kind === 'mock') return { name: 'mock', model: 'mock-embed (bag of words, 64 dims)', fn: mockEmbedder };
  if (kind === 'gemini') {
    const key = apiKey('GEMINI_API_KEY');
    const model = process.env.BENCH_EMBEDDING_MODEL ?? 'text-embedding-004';
    return {
      name: 'gemini',
      model,
      fn: async (texts) => {
        const out: number[][] = [];
        for (let i = 0; i < texts.length; i += 100) {
          const batch = texts.slice(i, i + 100);
          const body = (await postJson(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`,
            { 'x-goog-api-key': key },
            { requests: batch.map((text) => ({ model: `models/${model}`, content: { parts: [{ text }] } })) },
          )) as { embeddings: { values: number[] }[] };
          out.push(...body.embeddings.map((e) => e.values));
        }
        return out;
      },
    };
  }
  if (kind === 'openai') {
    const key = apiKey('OPENAI_API_KEY');
    const model = process.env.BENCH_EMBEDDING_MODEL ?? 'text-embedding-3-small';
    return {
      name: 'openai',
      model,
      fn: async (texts) => {
        const body = (await postJson('https://api.openai.com/v1/embeddings', { authorization: `Bearer ${key}` }, { model, input: texts })) as { data: { index: number; embedding: number[] }[] };
        return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
      },
    };
  }
  throw new Error(`BENCH_EMBEDDER must be mock, gemini or openai (got ${kind})`);
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const embedder = embedderFor();
const pairs = loadPairs();
const scored = await scorePairs(pairs, embedder.fn);
const rows = sweep(scored);
const guard = guardReport(scored);

console.log(`embedder: ${embedder.name} (${embedder.model}); ${pairs.filter((p) => p.label === 'different').length} similar-but-different pairs, ${pairs.filter((p) => p.label === 'same').length} paraphrase pairs`);
if (embedder.name === 'mock') console.log('NOTE: the mock embedder is a bag-of-words hash. These numbers check the wiring; they say nothing about a real embedding model.');
console.log('threshold   FP (no guard)   FP (guard)   paraphrase hits (guard)   paraphrase hits (no guard)');
for (const r of rows) {
  console.log(
    `${r.threshold.toFixed(2).padEnd(12)}${pct(r.falsePositiveRateNoGuard).padEnd(16)}${pct(r.falsePositiveRate).padEnd(13)}${pct(r.paraphraseHitRate).padEnd(26)}${pct(r.paraphraseHitRateNoGuard)}`,
  );
}
console.log(`guard blocks ${guard.differentBlocked}/${guard.different} different pairs at any similarity; by kind ${JSON.stringify(guard.blockedByKind)}`);
console.log(`guard wrongly blocks ${guard.sameWronglyBlocked.length} paraphrase pairs ${JSON.stringify(guard.sameWronglyBlocked)}`);
const leaks = scored.filter((p) => p.label === 'different' && p.guardPasses && p.similarity >= CACHE_DEFAULT_THRESHOLD);
for (const p of leaks) console.log(`  false positive at ${CACHE_DEFAULT_THRESHOLD}: ${p.id} (${p.kind}) similarity ${p.similarity.toFixed(3)}`);

const dir = fileURLToPath(new URL('./results/', import.meta.url));
mkdirSync(dir, { recursive: true });
writeFileSync(
  `${dir}semantic-eval.${embedder.name}.json`,
  `${JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      embedder: embedder.name,
      model: embedder.model,
      defaultThreshold: CACHE_DEFAULT_THRESHOLD,
      wiringOnly: embedder.name === 'mock',
      sweep: rows,
      guard,
      pairs: scored.map((p) => ({ id: p.id, label: p.label, kind: p.kind, similarity: +p.similarity.toFixed(4), guard_passes: p.guardPasses, guard_reason: p.guardReason })),
    },
    null,
    2,
  )}\n`,
);
console.log(`wrote bench/results/semantic-eval.${embedder.name}.json`);
