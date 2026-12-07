/**
 * Prompt difficulty → tier for `model: "auto"`. A heuristic today, behind an interface so a
 * small ML classifier can replace it. Reads the (PII-redacted) request only; never logs text.
 */
import type { ChatRequest } from '../validation/chatRequest.js';
import type { RequestNeeds } from './capabilities.js';

export const TIERS = ['cheap', 'standard', 'strong'] as const;
export type Tier = (typeof TIERS)[number];

export interface RouteFeatures {
  promptTokens: number;
  turns: number;
  /** Words in the last user message. */
  words: number;
  code: boolean;
  math: boolean;
  /** Strong reasoning words found (e.g. "prove", "step by step"). */
  reasoning: string[];
  /** Medium task words found (e.g. "explain", "write an email"). */
  tasks: string[];
  /** A simple-task cue (e.g. "translate", "fix grammar"). */
  simple: string | null;
  requestedOutput: number | null;
  tools: boolean;
  jsonMode: boolean;
}

export interface RouteDecision {
  tier: Tier;
  /** Short, human-readable: which features decided it. ASCII only (it is a header value). */
  reason: string;
  score: number;
  features: RouteFeatures;
}

export interface RouteClassifier {
  classify(request: ChatRequest, needs: RequestNeeds): RouteDecision;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as { text?: unknown }[]).map((p) => (typeof p.text === 'string' ? p.text : '')).join('\n');
}

const CODE_FENCE = /```/;
const CODE_LINE =
  /^\s*(?:def |class |function |const |let |var |import |from \S+ import|#include|public |private |func |fn |package |return |if \(|for \(|while \(|SELECT |INSERT |UPDATE |CREATE TABLE)|[;{]\s*$|=>|\w+\([^)]*\)\s*\{/im;
const CODE_WORDS = /\b(?:debug|bug|stack trace|traceback|exception|segfault|race condition|deadlock|memory leak|optimi[sz]e|refactor|time complexity|big-?o)\b/i;
const MATH =
  /\\(?:frac|int|sum|prod|lim|sqrt|begin\{)|\$[^$\n]+\$|\b(?:integral|derivative|differentiate|integrate|eigen\w*|matrix|matrices|theorem|lemma|equation|polynomial|probability|expected value|variance|modulo|prime numbers?|logarithm|calculus|vector space|combinatorics|permutations?|recurrence)\b|\b\d+\s*[\^*/]\s*\d+|\bx\s*[\^=]\s*\d|\bsolve for\b/i;

const REASONING: [string, RegExp][] = [
  ['prove', /\b(?:prove|proof|formally show)\b/i],
  ['step by step', /\bstep[- ]by[- ]step\b/i],
  ['analyze', /\banaly[sz]e|\banalysis\b/i],
  ['derive', /\bderiv(?:e|ation)\b/i],
  ['design', /\b(?:design|architect)\b.{0,40}\b(?:system|architecture|service|platform|schema|protocol|algorithm|pipeline)\b/i],
  ['trade-offs', /\btrade-?offs?\b|\bpros and cons\b/i],
  ['critique', /\bcritique|\bcritically\b|\bevaluate\b|\bassess\b/i],
  ['root cause', /\broot cause\b|\bwhy (?:does|is) (?:this|my|the)\b.{0,40}\b(?:fail|crash|slow|wrong|leak|hang)/i],
  ['rigorous', /\brigorous|\bin depth\b|\bin-depth\b|\bcomprehensive\b|\bdetailed report\b/i],
  ['multi-step', /\bmulti-?step\b|\bplan and execute\b|\bstrategy\b/i],
  ['edge cases', /\bedge cases?\b|\bcorner cases?\b/i],
];

const TASKS: [string, RegExp][] = [
  ['explain', /\bexplain\b|\bhow does\b|\bhow do\b.{0,30}\bwork\b/i],
  ['write', /\b(?:write|draft|compose|create)\b/i],
  ['how-to', /\bhow (?:do|can|should) (?:i|we|you)\b/i],
  ['compare', /\bcompare\b|\bdifferences? between\b|\bvs\.?\b|\bversus\b/i],
  ['plan', /\bplan\b|\bitinerary\b|\boutline\b|\bschedule\b|\broadmap\b/i],
  ['why', /^\s*why\b/i],
  ['generate code', /\b(?:implement|code|program|script|regex|sql query)\b/i],
  ['review', /\b(?:review|proofread) (?:this|my|the|our)\b|\bfeedback on\b|\bimprove\b/i],
];

const SIMPLE: [string, RegExp][] = [
  ['translate', /\btranslate\b|\bin (?:hindi|french|spanish|german|tamil|japanese)\b/i],
  ['summarize', /\bsummari[sz]e\b|\btl;?dr\b|\bin one (?:line|sentence)\b/i],
  ['grammar', /\b(?:fix|correct|check) (?:the |my )?(?:grammar|spelling|typos?)\b|\bproofread\b/i],
  ['classify', /\bclassify\b|\bsentiment\b|\bcategori[sz]e\b|\bis this (?:spam|positive|negative)\b|\bpositive or negative\b/i],
  ['extract', /\bextract\b|\blist (?:all )?the\b|\bpull out\b/i],
  ['rewrite', /\brewrite\b|\brephrase\b|\bparaphrase\b|\bmake (?:it|this) (?:shorter|formal|polite|friendlier)\b/i],
  ['lookup', /^\s*(?:what|who|when|where|which) (?:is|are|was|were)\b|\bcapital of\b|\bdefine\b|\bdefinition of\b|\bsynonyms? (?:of|for)\b|\bmeaning of\b/i],
  ['convert', /\bconvert\b|\bhow many \w+ (?:in|are in)\b/i],
  ['short', /\b(?:yes or no|one word|title for|hashtags?|emoji)\b/i],
  ['chit-chat', /^\s*(?:hi|hello|hey|thanks|thank you|good (?:morning|night))\b/i],
];

const hits = (list: [string, RegExp][], text: string): string[] => list.filter(([, re]) => re.test(text)).map(([name]) => name);

export function extractFeatures(request: ChatRequest, needs: RequestNeeds): RouteFeatures {
  const users = request.messages.filter((m) => m.role === 'user');
  const lastUser = textOf(users.at(-1)?.content);
  const all = request.messages.map((m) => textOf(m.content)).join('\n');
  const codeLines = all.split('\n').filter((l) => CODE_LINE.test(l)).length;
  return {
    promptTokens: needs.promptTokens,
    turns: users.length,
    words: lastUser.split(/\s+/).filter(Boolean).length,
    code: CODE_FENCE.test(all) || codeLines >= 2,
    math: MATH.test(lastUser),
    reasoning: hits(REASONING, lastUser),
    tasks: hits(TASKS, lastUser),
    simple: hits(SIMPLE, lastUser)[0] ?? null,
    requestedOutput: needs.maxOutputTokens,
    tools: needs.tools,
    jsonMode: needs.jsonMode,
  };
}

export class HeuristicClassifier implements RouteClassifier {
  classify(request: ChatRequest, needs: RequestNeeds): RouteDecision {
    const f = extractFeatures(request, needs);
    const reasons: string[] = [];
    let score = 0;
    const add = (points: number, why: string) => {
      if (points === 0) return;
      score += points;
      reasons.push(why);
    };

    if (f.promptTokens > 1500) add(2, `long prompt (~${f.promptTokens} tokens)`);
    else if (f.promptTokens > 400) add(1, `medium prompt (~${f.promptTokens} tokens)`);
    if (f.turns >= 4) add(1, `${f.turns} turns`);
    if (f.code) {
      add(2, 'code');
      const lastUser = textOf(request.messages.filter((m) => m.role === 'user').at(-1)?.content);
      if (CODE_WORDS.test(lastUser)) add(1, 'debugging/optimization');
    }
    if (f.math) add(2, 'math');
    // One clear reasoning signal (prove, derive, analyze, ...) is enough for the strong tier.
    if (f.reasoning.length > 0) add(Math.min(4, 2 + f.reasoning.length), `reasoning (${f.reasoning.join(', ')})`);
    if (f.tasks.length > 0) add(Math.min(2, f.tasks.length), `task (${f.tasks.join(', ')})`);
    if (f.requestedOutput !== null && f.requestedOutput >= 2000) add(2, `long output (${f.requestedOutput} tokens)`);
    else if (f.requestedOutput !== null && f.requestedOutput >= 800) add(1, `output ${f.requestedOutput} tokens`);
    if (f.tools || f.jsonMode) add(1, f.tools ? 'tools' : 'JSON mode');
    // A simple-task cue only counts for a short prompt that asks for nothing more.
    if (f.simple && f.words <= 25 && !f.code && !f.math && f.reasoning.length === 0 && f.tasks.length === 0) add(-2, `simple task (${f.simple})`);

    const tier: Tier = score >= 3 ? 'strong' : score >= 1 ? 'standard' : 'cheap';
    const reason = reasons.length > 0 ? reasons.join('; ') : 'short, simple prompt';
    return { tier, reason, score, features: f };
  }
}
