/**
 * Custom PII detectors (Team plan): an org's own regex, run with RE2 so matching takes linear
 * time whatever the pattern (no catastrophic backtracking, so no ReDoS). RE2 refuses what it
 * cannot run in linear time (lookarounds, backreferences); such patterns are rejected on save.
 *
 * The same functions validate a detector on save, run the live test in the UI, and redact
 * requests, so what the org tested is exactly what runs.
 */
import RE2 from 're2';
import { z } from 'zod';

export const MAX_PATTERN_LENGTH = 500;
export const MAX_EXAMPLES = 10;
export const MAX_EXAMPLE_LENGTH = 200;
export const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/;

export interface CustomPiiDetector {
  id: string;
  tenantId: string;
  name: string;
  pattern: string;
  caseInsensitive: boolean;
  shouldMatch: string[];
  shouldNotMatch: string[];
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type NewCustomPiiDetector = Pick<CustomPiiDetector, 'name' | 'pattern' | 'caseInsensitive' | 'shouldMatch' | 'shouldNotMatch' | 'enabled'>;

export interface CompiledDetector {
  name: string;
  /** Global, so matchAll finds every occurrence. */
  re: RE2;
}

/** "Employee id" → "EMPLOYEE_ID". */
export const normalizeName = (raw: string): string =>
  raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

/** Names that differ only by underscores would make placeholders ambiguous: compare this. */
export const nameKey = (name: string): string => name.replace(/_/g, '');

export type CompileResult = { ok: true; re: RE2 } | { ok: false; reason: string };

export function compilePattern(pattern: string, caseInsensitive: boolean): CompileResult {
  if (pattern.length === 0) return { ok: false, reason: 'The pattern is empty.' };
  if (pattern.length > MAX_PATTERN_LENGTH) return { ok: false, reason: `The pattern is longer than ${MAX_PATTERN_LENGTH} characters.` };
  let re: RE2;
  try {
    re = new RE2(pattern, caseInsensitive ? 'giu' : 'gu');
  } catch (err) {
    // RE2's messages name the construct ("invalid perl operator: (?<"), never user data beyond the pattern.
    const detail = err instanceof Error ? err.message.slice(0, 160) : 'invalid pattern';
    return { ok: false, reason: `RE2 cannot use this pattern (${detail}). Lookarounds and backreferences are not supported.` };
  }
  re.lastIndex = 0;
  if (re.test('')) return { ok: false, reason: 'The pattern matches empty text. Make it require at least one character.' };
  re.lastIndex = 0;
  return { ok: true, re };
}

/** Non-empty matches of a compiled detector in `text`. */
export function findMatches(re: RE2, text: string): { start: number; end: number; value: string }[] {
  const out: { start: number; end: number; value: string }[] = [];
  re.lastIndex = 0;
  for (const m of text.matchAll(re as unknown as RegExp)) {
    if (m[0].length === 0) continue;
    out.push({ start: m.index, end: m.index + m[0].length, value: m[0] });
  }
  re.lastIndex = 0;
  return out;
}

export interface ExampleResult {
  text: string;
  expected: 'match' | 'no_match';
  matched: boolean;
  /** The matched parts, for highlighting. */
  matches: { start: number; end: number }[];
  ok: boolean;
}

export interface DetectorTest {
  valid: boolean;
  /** Why the pattern cannot be used (compile errors), or null. */
  error: string | null;
  examples: ExampleResult[];
  /** Every example behaved as declared (and the pattern is valid). */
  passed: boolean;
}

/** Runs a pattern against its examples, exactly as redaction would. */
export function testDetector(input: { pattern: string; caseInsensitive: boolean; shouldMatch: string[]; shouldNotMatch: string[] }): DetectorTest {
  const compiled = compilePattern(input.pattern, input.caseInsensitive);
  if (!compiled.ok) return { valid: false, error: compiled.reason, examples: [], passed: false };
  const run = (text: string, expected: 'match' | 'no_match'): ExampleResult => {
    const matches = findMatches(compiled.re, text).map(({ start, end }) => ({ start, end }));
    const matched = matches.length > 0;
    return { text, expected, matched, matches, ok: expected === 'match' ? matched : !matched };
  };
  const examples = [...input.shouldMatch.map((t) => run(t, 'match')), ...input.shouldNotMatch.map((t) => run(t, 'no_match'))];
  return { valid: true, error: null, examples, passed: input.shouldMatch.length > 0 && examples.every((e) => e.ok) };
}

const example = z.string().min(1).max(MAX_EXAMPLE_LENGTH);

/** Request body for creating/testing a detector (snake_case API). */
export const detectorBody = z.object({
  name: z
    .string()
    .max(64)
    .transform(normalizeName)
    .pipe(z.string().regex(NAME_PATTERN, 'use letters, digits and underscores, starting with a letter (at most 32)')),
  pattern: z.string().min(1).max(MAX_PATTERN_LENGTH),
  case_insensitive: z.boolean().default(false),
  should_match: z.array(example).min(1, 'add at least one example that should match').max(MAX_EXAMPLES),
  should_not_match: z.array(example).max(MAX_EXAMPLES).default([]),
  enabled: z.boolean().default(true),
});

/** PATCH body: only the fields sent (no defaults, so nothing unsent is reset). */
export const detectorPatchBody = z
  .object({
    name: detectorBody.shape.name.optional(),
    pattern: detectorBody.shape.pattern.optional(),
    case_insensitive: z.boolean().optional(),
    should_match: z.array(example).min(1, 'add at least one example that should match').max(MAX_EXAMPLES).optional(),
    should_not_match: z.array(example).max(MAX_EXAMPLES).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), 'nothing to change');

export const detectorTestBody = detectorBody.pick({ pattern: true, case_insensitive: true }).extend({
  should_match: z.array(example).max(MAX_EXAMPLES).default([]),
  should_not_match: z.array(example).max(MAX_EXAMPLES).default([]),
});

/** Compiles the enabled detectors of an org (oldest first: earlier ones win overlaps). */
export function compileDetectors(detectors: readonly CustomPiiDetector[]): CompiledDetector[] {
  const out: CompiledDetector[] = [];
  for (const d of [...detectors].filter((x) => x.enabled).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const c = compilePattern(d.pattern, d.caseInsensitive);
    // Saved patterns were valid when saved; one that no longer compiles (e.g. after an RE2 upgrade) is skipped.
    if (c.ok) out.push({ name: d.name, re: c.re });
  }
  return out;
}
