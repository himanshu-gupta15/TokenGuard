import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const API_KEY_PREFIX = 'tg_live_';
/** tg_live_ + 43 base64url chars (32 random bytes). A little slack for future formats. */
const API_KEY_FORMAT = /^tg_live_[A-Za-z0-9_-]{32,64}$/;
/** Characters after "tg_live_" kept as the visible prefix. */
const VISIBLE_CHARS = 8;

export interface GeneratedKey {
  /** Shown to the user exactly once. Never stored or logged. */
  plaintext: string;
  prefix: string;
  hash: string;
}

export function generateApiKey(): GeneratedKey {
  const plaintext = API_KEY_PREFIX + randomBytes(32).toString('base64url');
  return { plaintext, prefix: visiblePrefix(plaintext), hash: hashApiKey(plaintext) };
}

export function isWellFormedApiKey(value: string): boolean {
  return API_KEY_FORMAT.test(value);
}

export function visiblePrefix(key: string): string {
  return key.slice(0, API_KEY_PREFIX.length + VISIBLE_CHARS);
}

/** SHA-256 hex. Keys carry 256 bits of randomness, so a fast unsalted hash is appropriate. */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Constant-time comparison of two hex digests (false if lengths differ). */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/** Constant-time comparison of two arbitrary secrets (hashes first so lengths always match). */
export function secretsEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}
