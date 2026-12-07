/**
 * Semantic cache false-positive evaluation: the gateway's own embedding text and number/entity
 * guard, with a pluggable embedder. Similarity is cosine, as in Qdrant.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { factsMatch } from '../src/cache/guard.js';
import { embeddingText } from '../src/cache/policy.js';
import { embed as mockEmbed } from '../src/providers/mock/server.js';
import { parseChatRequest } from '../src/validation/chatRequest.js';

export interface SemanticPair {
  id: string;
  label: 'same' | 'different';
  kind: string;
  a: string;
  b: string;
}

export interface ScoredPair extends SemanticPair {
  similarity: number;
  guardPasses: boolean;
  guardReason: string | null;
}

export type EmbedFn = (texts: string[]) => Promise<number[][]>;

export const THRESHOLDS = [0.8, 0.85, 0.9, 0.92, 0.95, 0.97, 0.99];

export function loadPairs(path = fileURLToPath(new URL('./semantic-pairs.json', import.meta.url))): SemanticPair[] {
  return (JSON.parse(readFileSync(path, 'utf8')) as { pairs: SemanticPair[] }).pairs;
}

/** The text the cache embeds for a one-message chat request. */
export const cacheText = (prompt: string): string => embeddingText(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: prompt }] }), 2) ?? '';

export const mockEmbedder: EmbedFn = async (texts) => texts.map((t) => mockEmbed(t, 64));

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export async function scorePairs(pairs: SemanticPair[], embedFn: EmbedFn): Promise<ScoredPair[]> {
  const texts = pairs.flatMap((p) => [cacheText(p.a), cacheText(p.b)]);
  const vectors = await embedFn(texts);
  return pairs.map((p, i) => {
    const ta = texts[2 * i] ?? '';
    const tb = texts[2 * i + 1] ?? '';
    // The cached entry is `a`; the new query is `b`.
    const guard = factsMatch(tb, ta);
    return { ...p, similarity: cosine(vectors[2 * i] ?? [], vectors[2 * i + 1] ?? []), guardPasses: guard.match, guardReason: guard.reason };
  });
}

export interface ThresholdRow {
  threshold: number;
  /** Different pairs that would be served from the cache, without / with the guard. */
  falsePositiveRateNoGuard: number;
  falsePositiveRate: number;
  /** Paraphrase pairs served from the cache (with the guard). */
  paraphraseHitRate: number;
  paraphraseHitRateNoGuard: number;
}

export function sweep(scored: ScoredPair[], thresholds = THRESHOLDS): ThresholdRow[] {
  const diff = scored.filter((p) => p.label === 'different');
  const same = scored.filter((p) => p.label === 'same');
  const share = (list: ScoredPair[], f: (p: ScoredPair) => boolean) => (list.length ? list.filter(f).length / list.length : 0);
  return thresholds.map((t) => ({
    threshold: t,
    falsePositiveRateNoGuard: share(diff, (p) => p.similarity >= t),
    falsePositiveRate: share(diff, (p) => p.similarity >= t && p.guardPasses),
    paraphraseHitRate: share(same, (p) => p.similarity >= t && p.guardPasses),
    paraphraseHitRateNoGuard: share(same, (p) => p.similarity >= t),
  }));
}

/** What the guard alone does, independent of the embedder. */
export function guardReport(scored: ScoredPair[]) {
  const diff = scored.filter((p) => p.label === 'different');
  const same = scored.filter((p) => p.label === 'same');
  const kinds = [...new Set(diff.map((p) => p.kind))];
  return {
    differentBlocked: diff.filter((p) => !p.guardPasses).length,
    different: diff.length,
    sameWronglyBlocked: same.filter((p) => !p.guardPasses).map((p) => ({ id: p.id, reason: p.guardReason })),
    blockedByKind: Object.fromEntries(kinds.map((k) => [k, `${diff.filter((p) => p.kind === k && !p.guardPasses).length}/${diff.filter((p) => p.kind === k).length}`])),
  };
}
