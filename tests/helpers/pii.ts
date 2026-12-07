import { luhnCheckDigit, verhoeffCheckDigit } from '../../src/pii/checksums.js';

/** A valid (Verhoeff) Aadhaar-format number from 11 digits. Test data only. */
export const aadhaar = (first11: string): string => `${first11}${verhoeffCheckDigit(first11)}`;
/** A Luhn-valid card number from all digits but the last. Test data only. */
export const card = (prefix: string): string => `${prefix}${luhnCheckDigit(prefix)}`;

/** Deterministic PRNG for random-split tests. */
export function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
