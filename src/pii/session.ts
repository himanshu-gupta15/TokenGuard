/**
 * One request's PII mapping: placeholder ↔ original value. Lives only in this object, which
 * lives only as long as the request. Never log it, cache it or put it in a usage event.
 *
 * Built-in types give placeholders like [[PII_EMAIL_1]]; an org's custom detectors (Team plan)
 * give [[PII_CUSTOM_<NAME>_1]]. Custom detectors run after the built-in ones: a custom match
 * that overlaps a built-in match is dropped, and an older custom detector wins over a newer one.
 */
import type { CompiledDetector } from './custom.js';
import { findMatches } from './custom.js';
import { detectPii, PII_TYPES, type PiiType } from './detectors.js';

export const placeholder = (type: string, n: number): string => `[[PII_${type}_${n}]]`;

/** A type in the tolerant placeholder grammar: separators between its parts are optional. */
const tolerantType = (type: string) => type.split('_').map((part) => part.replace(/[^A-Z0-9]/g, '')).join(String.raw`[\s_-]*`);
/** The key both forms of a type map to: upper case, no separators. */
const typeKey = (written: string) => written.toUpperCase().replace(/[\s_-]/g, '');

/**
 * Placeholders as models tend to write them back: any case, spaces, `-` or `_` or nothing
 * between parts, zero to two brackets. Group 1 = type, group 2 = number. Custom types come
 * first so "CUSTOM_EMAIL_X" is not read as the built-in EMAIL.
 */
function tolerantPattern(customTypes: readonly string[]): RegExp {
  const types = [...[...customTypes].sort((a, b) => b.length - a.length).map(tolerantType), ...PII_TYPES];
  return new RegExp(String.raw`(?:\[{1,2}\s*)?\bPII[\s_-]*(${types.join('|')})[\s_-]*(\d+)(?:\s*\]{1,2}|(?!\w))`, 'gi');
}

export type PiiCounts = Partial<Record<string, number>>;

interface Match {
  type: string;
  start: number;
  end: number;
  value: string;
  key: string;
}

export class PiiSession {
  /** `${type}:${normalized value}` → placeholder number */
  private readonly numbers = new Map<string, number>();
  /** `${typeKey}_${number}` → the original text */
  private readonly originals = new Map<string, string>();
  private readonly next = new Map<string, number>();
  private readonly counted: PiiCounts = {};
  private readonly tolerant: RegExp;
  private readonly custom: readonly CompiledDetector[];

  constructor(
    private readonly types: ReadonlySet<PiiType>,
    custom: readonly CompiledDetector[] = [],
  ) {
    this.custom = custom;
    this.tolerant = tolerantPattern(custom.map((d) => `CUSTOM_${d.name}`));
  }

  get active(): boolean {
    return this.types.size > 0 || this.custom.length > 0;
  }

  /** Redaction counts by type (occurrences, not distinct values); custom types as CUSTOM_<NAME>. */
  get counts(): PiiCounts {
    return { ...this.counted };
  }

  /**
   * Lower-case type → count, for usage events. Custom detectors are counted together under
   * "custom": their names are an org's configuration and stay out of platform statistics.
   */
  countsForUsage(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [type, n] of Object.entries(this.counted)) {
      if (n === undefined) continue;
      const key = type.startsWith('CUSTOM_') ? 'custom' : type.toLowerCase();
      out[key] = (out[key] ?? 0) + n;
    }
    return out;
  }

  /**
   * Call with every text of the request before redacting any of it: numbering starts after
   * placeholder-like text already present, so a client cannot plant `[[PII_EMAIL_1]]` to make
   * one value restore as another.
   */
  reserve(texts: Iterable<string>): void {
    for (const text of texts) {
      for (const m of text.matchAll(this.tolerant)) {
        const key = typeKey(m[1] ?? '');
        const n = Number(m[2]);
        if (n > (this.next.get(key) ?? 0)) this.next.set(key, n);
      }
    }
  }

  private matches(text: string): Match[] {
    const builtIn: Match[] = this.types.size > 0 ? detectPii(text, this.types) : [];
    if (this.custom.length === 0) return builtIn;
    const chosen = [...builtIn];
    for (const d of this.custom) {
      for (const m of findMatches(d.re, text)) {
        if (chosen.some((o) => m.start < o.end && m.end > o.start)) continue;
        chosen.push({ type: `CUSTOM_${d.name}`, start: m.start, end: m.end, value: m.value, key: m.value });
      }
    }
    return chosen.sort((a, b) => a.start - b.start);
  }

  redact(text: string): string {
    if (!this.active || text.length === 0) return text;
    const matches = this.matches(text);
    if (matches.length === 0) return text;
    let out = '';
    let last = 0;
    for (const m of matches) {
      const id = `${m.type}:${m.key}`;
      const key = typeKey(m.type);
      let n = this.numbers.get(id);
      if (n === undefined) {
        n = (this.next.get(key) ?? 0) + 1;
        this.next.set(key, n);
        this.numbers.set(id, n);
        this.originals.set(`${key}_${n}`, m.value);
      }
      this.counted[m.type] = (this.counted[m.type] ?? 0) + 1;
      out += text.slice(last, m.start) + placeholder(m.type, n);
      last = m.end;
    }
    return out + text.slice(last);
  }

  /** True if `text` has PII of the session's types (placeholders do not count). */
  containsPii(text: string): boolean {
    return this.active && this.matches(text).length > 0;
  }

  /** Puts original values back; unknown placeholders stay as they are. */
  restore(text: string): string {
    if (this.originals.size === 0 || text.length === 0) return text;
    return text.replace(this.tolerant, (match, type: string, n: string) => this.originals.get(`${typeKey(type)}_${Number(n)}`) ?? match);
  }
}
