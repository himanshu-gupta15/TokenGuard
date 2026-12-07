/**
 * PII detectors. A regex finds candidates; validation (checksums, prefixes, context) decides.
 * Precision matters as much as recall: a false positive replaces an order id or a timestamp
 * with a placeholder and can change the model's answer.
 */
import { luhnValid, verhoeffValid } from './checksums.js';

export const PII_TYPES = ['EMAIL', 'PHONE', 'AADHAAR', 'PAN', 'CARD'] as const;
export type PiiType = (typeof PII_TYPES)[number];

export interface PiiMatch {
  type: PiiType;
  start: number;
  end: number;
  value: string;
  /** Normalized value: the same person's data written differently gets the same placeholder. */
  key: string;
}

/** Higher first: when candidates overlap, the higher-priority type wins. */
const PRIORITY: Record<PiiType, number> = { EMAIL: 5, CARD: 4, AADHAAR: 3, PAN: 2, PHONE: 1 };

// Shared boundaries: not glued to letters, digits, or URL/id punctuation; a trailing "." or ","
// is fine (end of sentence) unless a digit follows (a decimal or a longer number).
const BEFORE = String.raw`(?<![\w.\/+@:-])`;
const AFTER = String.raw`(?![\w\/@]|[.,:-]\d)`;

const PATTERNS: Record<PiiType, RegExp> = {
  EMAIL: /(?<![\w.+%-])[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9_%+-])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}(?![\w-])/g,
  PAN: /(?<![A-Za-z0-9])[A-Z]{3}[PCHFATBLJG][A-Z]\d{4}[A-Z](?![A-Za-z0-9])/g,
  AADHAAR: new RegExp(`${BEFORE}[2-9]\\d{3}([ -]?)\\d{4}\\1\\d{4}${AFTER}`, 'g'),
  PHONE: new RegExp(`${BEFORE}(?:\\+91[ -]?|0091[ -]?|91[ -]?|0[ -]?)?[6-9](?:[ -]?\\d){9}${AFTER}`, 'g'),
  CARD: new RegExp(`${BEFORE}\\d(?:[ -]?\\d){12,18}${AFTER}`, 'g'),
};

const DIGIT_TYPES = new Set<PiiType>(['AADHAAR', 'PHONE', 'CARD']);

// Text where digit-like PII is almost always something else.
const URL = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]+`/g;

/** An id keyword right before the number: "order 9876543210", "Invoice No: ...", "#4111...". */
const ID_CONTEXT =
  /(?:\b(?:order|orders|invoice|inv|txn|transaction|trans|ref|reference|tracking|awb|consignment|shipment|booking|pnr|ticket|sku|serial|batch|build|version|ver|otp|policy|claim|case|request|req|receipt|bill|po|utr|imei|id)\b[\s:#.='"-]*(?:id|no|num|number)?[\s:#.='"-]*|#\s*)$/i;

/** A word naming the type nearby beats an id keyword: "Aadhaar ID: 2345 6789 0124". */
const TYPE_CONTEXT: Partial<Record<PiiType, RegExp>> = {
  AADHAAR: /\b(?:aadhaa?r|uidai|uid)\b/i,
  PHONE: /\b(?:phone|mobile|mob|cell|call|whatsapp|contact|tel|telephone|sms)\b/i,
  CARD: /\b(?:card|visa|master\s?card|amex|rupay|credit|debit|cc)\b/i,
};

const digitsOf = (s: string) => s.replace(/\D/g, '');

/** Compact timestamps: epoch seconds or milliseconds, YYYYMMDDhhmm[ss[mmm]]. */
export function looksLikeTimestamp(digits: string): boolean {
  if (/^1\d{9}$/.test(digits) || /^1\d{12}$/.test(digits)) return true;
  const m = /^(19|20)\d{2}(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(\d{3})?$/.exec(digits);
  if (!m) return false;
  const [month, day, hour, minute] = [m[2], m[3], m[4], m[5]].map(Number) as [number, number, number, number];
  const second = m[6] === undefined ? 0 : Number(m[6]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 59;
}

const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|3[0689]|6|8[12]|50)/;

/** Card groups: all of 4 (last may be shorter), or Amex/Diners 4-6-5 / 4-6-4. */
function cardGroupsOk(raw: string): boolean {
  const groups = raw.split(/[ -]/);
  if (groups.length === 1) return true;
  const lengths = groups.map((g) => g.length);
  if (lengths.join(',') === '4,6,5' || lengths.join(',') === '4,6,4') return true;
  return lengths.slice(0, -1).every((l) => l === 4) && (lengths.at(-1) ?? 0) >= 1 && (lengths.at(-1) ?? 0) <= 4;
}

/** Phone separators: at most one between digit groups of 2 or more (no "9 8 7 6 ..."). */
function phoneGroupsOk(raw: string): boolean {
  const body = raw.replace(/^(?:\+91|0091|91|0)[ -]?(?=[6-9])/, '');
  return body.split(/[ -]/).every((g) => g.length >= 2);
}

function validate(type: PiiType, raw: string): string | null {
  switch (type) {
    case 'EMAIL': {
      const [local = ''] = raw.split('@');
      return local.includes('..') ? null : raw.toLowerCase();
    }
    case 'PAN':
      return raw;
    case 'AADHAAR': {
      const digits = digitsOf(raw);
      return verhoeffValid(digits) && !looksLikeTimestamp(digits) ? digits : null;
    }
    case 'PHONE': {
      const digits = digitsOf(raw);
      const national = digits.slice(-10);
      if (!/^[6-9]\d{9}$/.test(national) || !phoneGroupsOk(raw)) return null;
      // A prefix must be exactly +91, 0091, 91 or 0.
      const prefix = digits.slice(0, -10);
      if (prefix !== '' && prefix !== '91' && prefix !== '0091' && prefix !== '0') return null;
      return national;
    }
    case 'CARD': {
      const digits = digitsOf(raw);
      if (digits.length < 13 || digits.length > 19 || !CARD_PREFIX.test(digits) || !cardGroupsOk(raw)) return null;
      return luhnValid(digits) && !looksLikeTimestamp(digits) ? digits : null;
    }
  }
}

function zones(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const re of [URL, FENCED_CODE, INLINE_CODE]) {
    for (const m of text.matchAll(re)) out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/** Finds PII of the given types. Matches are sorted by position and never overlap. */
export function detectPii(text: string, types: ReadonlySet<PiiType>): PiiMatch[] {
  if (text.length === 0 || types.size === 0) return [];
  const excluded = zones(text);
  const inExcluded = (start: number, end: number) => excluded.some(([s, e]) => start < e && end > s);
  const candidates: PiiMatch[] = [];

  for (const type of PII_TYPES) {
    if (!types.has(type)) continue;
    for (const m of text.matchAll(PATTERNS[type])) {
      const raw = m[0];
      const start = m.index;
      const end = start + raw.length;
      if (type !== 'EMAIL' && inExcluded(start, end)) continue;
      if (DIGIT_TYPES.has(type)) {
        const before = text.slice(Math.max(0, start - 40), start);
        const named = TYPE_CONTEXT[type]?.test(before) ?? false;
        if (!named && ID_CONTEXT.test(before)) continue;
      }
      const key = validate(type, raw);
      if (key !== null) candidates.push({ type, start, end, value: raw, key });
    }
  }

  candidates.sort((a, b) => PRIORITY[b.type] - PRIORITY[a.type] || b.end - b.start - (a.end - a.start));
  const chosen: PiiMatch[] = [];
  for (const c of candidates) {
    if (!chosen.some((o) => c.start < o.end && c.end > o.start)) chosen.push(c);
  }
  return chosen.sort((a, b) => a.start - b.start);
}
