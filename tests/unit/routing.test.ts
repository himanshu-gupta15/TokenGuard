import { describe, expect, it } from 'vitest';
import { loadRoutingCases, scoreRouting } from '../../bench/routingEval.js';
import { fileURLToPath } from 'node:url';
import { planAuto, routeReason, tierOrder } from '../../src/routing/autoRouter.js';
import { requestNeeds } from '../../src/routing/capabilities.js';
import { HeuristicClassifier, type RouteClassifier } from '../../src/routing/classifier.js';
import type { ModelRecord, ModelRoute } from '../../src/db/store.js';
import { parseChatRequest } from '../../src/validation/chatRequest.js';

const classifier = new HeuristicClassifier();
const decide = (body: Record<string, unknown>) => {
  const request = parseChatRequest({ model: 'auto', ...body });
  return classifier.classify(request, requestNeeds(request));
};
const ask = (content: string, extra: Record<string, unknown> = {}) => decide({ messages: [{ role: 'user', content }], ...extra });

describe('heuristic classifier', () => {
  it('simple lookups, translations and fixes go to cheap', () => {
    for (const p of ['What is the capital of France?', "Translate 'hello' to Hindi", 'Fix the grammar: he go to school', 'hi', 'Convert 10 km to miles']) {
      expect(ask(p).tier, p).toBe('cheap');
    }
    expect(ask('hi').reason).toBe('simple task (chit-chat)');
    expect(ask('Tell me a joke').reason).toBe('short, simple prompt');
  });

  it('writing, explaining and ordinary code go to standard', () => {
    for (const p of ['Write an email to my manager asking for leave', 'Explain how DNS works', 'Write a Python function to reverse a list', 'Compare Rust and Go for CLIs']) {
      expect(ask(p).tier, p).toBe('standard');
    }
  });

  it('proofs, system design, debugging and step-by-step math go to strong', () => {
    for (const p of [
      'Prove that sqrt(3) is irrational',
      'Design a distributed system for ride matching and analyze the trade-offs',
      'Solve step by step: integrate x * sin(x) dx',
      '```py\nwhile True:\n    data.append(read())\n```\nWhy does this leak memory? Debug it.',
    ]) {
      expect(ask(p).tier, p).toBe('strong');
    }
  });

  it('features: long prompts, many turns, requested output, tools and JSON push upward', () => {
    expect(ask('Hello').score).toBeLessThanOrEqual(0);
    expect(ask(`Summarize the notes and list action items: ${'the team discussed the budget and hiring. '.repeat(250)}`).features.promptTokens).toBeGreaterThan(1500);
    expect(ask('Tell me about Kerala', { max_tokens: 3000 }).tier).not.toBe('cheap');
    const turns = decide({
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c' },
        { role: 'assistant', content: 'd' },
        { role: 'user', content: 'e' },
        { role: 'assistant', content: 'f' },
        { role: 'user', content: 'tell me more' },
      ],
    });
    expect(turns.features.turns).toBe(4);
    expect(turns.reason).toContain('4 turns');
    expect(ask('List the planets', { response_format: { type: 'json_object' } }).reason).toContain('JSON mode');
  });

  it('a simple cue does not pull down a long or multi-part prompt', () => {
    expect(ask('Summarize the key differences between the old and new tax regimes and who benefits from each').tier).toBe('standard');
  });

  it('reasons are ASCII, header-safe text', () => {
    const d = ask('Prove that there are infinitely many primes, step by step');
    expect(d.reason).toMatch(/^[\x20-\x7e]+$/);
    expect(d.reason).toContain('reasoning');
  });
});

const route = (provider: ModelRoute['provider'], upstreamModel: string, overrides: Partial<ModelRoute> = {}): ModelRoute => ({
  provider,
  upstreamModel,
  contextWindow: 8192,
  maxOutputTokens: 1024,
  supportsTools: true,
  supportsVision: false,
  supportsJsonMode: true,
  ...overrides,
});
const model = (id: string, routes: ModelRoute[]): ModelRecord => ({ id, enabled: true, routes, createdAt: new Date(), updatedAt: new Date() }) as ModelRecord;
const models = new Map([
  ['c', model('c', [route('groq', 'small', { contextWindow: 200, supportsTools: false })])],
  ['s', model('s', [route('openai', 'mid')])],
  ['s2', model('s2', [route('openrouter', 'mid2')])],
  ['x', model('x', [route('openai', 'big', { supportsVision: true, contextWindow: 128_000 })])],
]);
const tiers = { cheap: ['c'], standard: ['s', 's2'], strong: ['x'] };
const fixed = (tier: 'cheap' | 'standard' | 'strong'): RouteClassifier => ({
  classify: (_r, needs) => ({ tier, reason: `fixed ${tier}`, score: 0, features: { promptTokens: needs.promptTokens, turns: 1, words: 1, code: false, math: false, reasoning: [], tasks: [], simple: null, requestedOutput: null, tools: false, jsonMode: false } }),
});
const plan = (tier: 'cheap' | 'standard' | 'strong', body: Record<string, unknown> = {}, allowed: (id: string) => boolean = () => true) => {
  const request = parseChatRequest({ model: 'auto', messages: [{ role: 'user', content: 'hi' }], ...body });
  return planAuto({ request, needs: requestNeeds(request), classifier: fixed(tier), tiers, models, allowed });
};

describe('auto routing plan', () => {
  it('tries the chosen tier, then upward, then downward', () => {
    expect(tierOrder('cheap')).toEqual(['cheap', 'standard', 'strong']);
    expect(tierOrder('standard')).toEqual(['standard', 'strong', 'cheap']);
    expect(tierOrder('strong')).toEqual(['strong', 'standard', 'cheap']);
    expect(plan('standard').candidates.map((c) => `${c.tier}:${c.modelId}`)).toEqual(['standard:s', 'standard:s2', 'strong:x', 'cheap:c']);
    expect(plan('standard').candidates.map((c) => c.position)).toEqual([0, 1, 2, 3]);
  });

  it('routes upward when the prompt does not fit the cheap model', () => {
    const p = plan('cheap', { messages: [{ role: 'user', content: 'word '.repeat(400) }] });
    expect(p.plannedTier).toBe('standard');
    expect(p.skipped).toEqual(['cheap: context window']);
    expect(routeReason(p, 'standard')).toContain('moved to standard (cheap: context window)');
  });

  it('picks a tier that supports every required capability', () => {
    const tools = plan('cheap', { tools: [{ type: 'function', function: { name: 'f' } }] });
    expect(tools.plannedTier).toBe('standard');
    const vision = plan('cheap', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }] });
    expect(vision.plannedTier).toBe('strong');
    expect(vision.skipped).toEqual(['cheap: no vision', 'standard: no vision']);
  });

  it('nothing can serve → the usual 400; nothing allowed → 403', () => {
    expect(() => plan('cheap', { messages: [{ role: 'user', content: 'word '.repeat(200_000) }] })).toThrow(/No available model/);
    expect(() => plan('cheap', {}, () => false)).toThrow(/routing tiers/);
    expect(plan('cheap', {}, (id) => id === 'x').candidates.map((c) => c.modelId)).toEqual(['x']);
  });

  it('the reason says when a lower tier was unavailable at run time', () => {
    const p = plan('cheap');
    expect(routeReason(p, 'standard')).toBe('fixed cheap; served by standard: cheap unavailable');
  });
});

describe('routing eval sets', () => {
  it('tuning set: 100+ prompts, accuracy ≥ 90%, under-routing ≤ 5%', () => {
    const r = scoreRouting(loadRoutingCases());
    expect(r.cases).toBeGreaterThanOrEqual(100);
    expect(r.accuracy).toBeGreaterThanOrEqual(0.9);
    expect(r.underRouted / r.cases).toBeLessThanOrEqual(0.05);
    expect(r.cost.savedPct).toBeGreaterThan(0.2);
  });

  it('held-out set: accuracy ≥ 85%', () => {
    const r = scoreRouting(loadRoutingCases(fileURLToPath(new URL('../../bench/routing-heldout.json', import.meta.url))));
    expect(r.accuracy).toBeGreaterThanOrEqual(0.85);
  });
});
