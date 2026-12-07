/**
 * One request's PII mapping: placeholder ↔ original value. Lives only in this object, which
 * lives only as long as the request. Never log it, cache it or put it in a usage event.
 */
import { detectPii, PII_TYPES, type PiiType } from './detectors.js';

export const placeholder = (type: PiiType, n: number): string => `[[PII_${type}_${n}]]`;

/**
 * Placeholders as models tend to write them back: any case, spaces, `-` or `_` or nothing
 * between parts, zero to two brackets. Group 1 = type, group 2 = number.
 */
const TOLERANT = new RegExp(String.raw`(?:\[{1,2}\s*)?\bPII[\s_-]*(${PII_TYPES.join('|')})[\s_-]*(\d+)(?:\s*\]{1,2}|(?!\w))`, 'gi');

export type PiiCounts = Partial<Record<PiiType, number>>;

export class PiiSession {
  /** `${type}:${normalized value}` → placeholder number */
  private readonly numbers = new Map<string, number>();
  /** `${type}_${number}` → the original text */
  private readonly originals = new Map<string, string>();
  private readonly next = new Map<PiiType, number>();
  private readonly counted: PiiCounts = {};

  constructor(private readonly types: ReadonlySet<PiiType>) {}

  get active(): boolean {
    return this.types.size > 0;
  }

  /** Redaction counts by type (occurrences, not distinct values). */
  get counts(): PiiCounts {
    return { ...this.counted };
  }

  /** Lower-case type → count, for usage events. */
  countsForUsage(): Record<string, number> {
    return Object.fromEntries(Object.entries(this.counted).map(([type, n]) => [type.toLowerCase(), n]));
  }

  /**
   * Call with every text of the request before redacting any of it: numbering starts after
   * placeholder-like text already present, so a client cannot plant `[[PII_EMAIL_1]]` to make
   * one value restore as another.
   */
  reserve(texts: Iterable<string>): void {
    for (const text of texts) {
      for (const m of text.matchAll(TOLERANT)) {
        const type = (m[1] ?? '').toUpperCase() as PiiType;
        const n = Number(m[2]);
        if (n > (this.next.get(type) ?? 0)) this.next.set(type, n);
      }
    }
  }

  redact(text: string): string {
    if (!this.active) return text;
    const matches = detectPii(text, this.types);
    if (matches.length === 0) return text;
    let out = '';
    let last = 0;
    for (const m of matches) {
      const id = `${m.type}:${m.key}`;
      let n = this.numbers.get(id);
      if (n === undefined) {
        n = (this.next.get(m.type) ?? 0) + 1;
        this.next.set(m.type, n);
        this.numbers.set(id, n);
        this.originals.set(`${m.type}_${n}`, m.value);
      }
      this.counted[m.type] = (this.counted[m.type] ?? 0) + 1;
      out += text.slice(last, m.start) + placeholder(m.type, n);
      last = m.end;
    }
    return out + text.slice(last);
  }

  /** True if `text` has PII of the session's types (placeholders do not count). */
  containsPii(text: string): boolean {
    return this.active && detectPii(text, this.types).length > 0;
  }

  /** Puts original values back; unknown placeholders stay as they are. */
  restore(text: string): string {
    if (this.originals.size === 0 || text.length === 0) return text;
    return text.replace(TOLERANT, (match, type: string, n: string) => this.originals.get(`${type.toUpperCase()}_${Number(n)}`) ?? match);
  }
}
