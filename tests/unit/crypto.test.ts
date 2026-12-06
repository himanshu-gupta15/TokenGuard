import { describe, expect, it } from 'vitest';
import { parseAuthorization } from '../../src/auth/authenticator.js';
import { generateApiKey, hashApiKey, hashesEqual, isWellFormedApiKey, secretsEqual } from '../../src/crypto/apiKeys.js';
import { credentialContext, SecretBox } from '../../src/crypto/secretBox.js';
import type { ApiError } from '../../src/errors.js';

describe('API keys', () => {
  it('generates tg_live_ keys with a visible prefix and a SHA-256 hash', () => {
    const key = generateApiKey();
    expect(key.plaintext).toMatch(/^tg_live_[A-Za-z0-9_-]{43}$/);
    expect(key.prefix).toBe(key.plaintext.slice(0, 16));
    expect(key.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(key.hash).toBe(hashApiKey(key.plaintext));
    expect(key.hash).not.toContain(key.plaintext.slice(8));
    expect(generateApiKey().plaintext).not.toBe(key.plaintext);
  });

  it('validates the key format', () => {
    expect(isWellFormedApiKey(generateApiKey().plaintext)).toBe(true);
    expect(isWellFormedApiKey('sk-proj-abc')).toBe(false);
    expect(isWellFormedApiKey('tg_live_short')).toBe(false);
    expect(isWellFormedApiKey(`tg_test_${'a'.repeat(43)}`)).toBe(false);
    expect(isWellFormedApiKey(`tg_live_${'a'.repeat(43)}!`)).toBe(false);
  });

  it('compares hashes and secrets in constant time (correctness)', () => {
    const h = hashApiKey('x');
    expect(hashesEqual(h, h)).toBe(true);
    expect(hashesEqual(h, hashApiKey('y'))).toBe(false);
    expect(hashesEqual(h, h.slice(0, 10))).toBe(false);
    expect(hashesEqual('', '')).toBe(false);
    expect(secretsEqual('admin-token', 'admin-token')).toBe(true);
    expect(secretsEqual('admin-token', 'admin-token-longer')).toBe(false);
  });
});

describe('Authorization header parsing', () => {
  const code = (header: string | undefined) => {
    try {
      parseAuthorization(header);
      return 'ok';
    } catch (err) {
      return (err as ApiError).code;
    }
  };
  const valid = generateApiKey().plaintext;

  it.each([
    [undefined, 'missing_api_key'],
    ['', 'missing_api_key'],
    ['   ', 'missing_api_key'],
    [`Basic ${valid}`, 'invalid_auth_scheme'],
    [valid, 'invalid_auth_scheme'],
    [`Bearer ${valid} extra`, 'invalid_auth_scheme'],
    ['Bearer not-a-key', 'invalid_api_key'],
    ['Bearer sk-proj-123456789012345678901234567890', 'invalid_api_key'],
    [`Bearer ${valid}`, 'ok'],
    [`bearer ${valid}`, 'ok'],
  ])('%s -> %s', (header, expected) => {
    expect(code(header)).toBe(expected);
  });
});

describe('SecretBox (AES-256-GCM)', () => {
  const box = new SecretBox({ 1: Buffer.alloc(32, 1) }, 1);
  const ctx = credentialContext('openai', null);

  it('round-trips and uses a fresh IV each time', () => {
    const a = box.seal('sk-secret', ctx);
    const b = box.seal('sk-secret', ctx);
    expect(a.ciphertext.toString('utf8')).not.toContain('sk-secret');
    expect(a.iv).toHaveLength(12);
    expect(a.authTag).toHaveLength(16);
    expect(a.iv.equals(b.iv)).toBe(false);
    expect(a.keyVersion).toBe(1);
    expect(box.open(a, ctx)).toBe('sk-secret');
  });

  it('fails if the ciphertext, tag or context changes', () => {
    const sealed = box.seal('sk-secret', ctx);
    const flipped = Buffer.from(sealed.ciphertext);
    flipped[0]! ^= 1;
    expect(() => box.open({ ...sealed, ciphertext: flipped }, ctx)).toThrow();
    expect(() => box.open({ ...sealed, authTag: Buffer.alloc(16) }, ctx)).toThrow();
    // A ciphertext moved to another provider's or tenant's row does not decrypt.
    expect(() => box.open(sealed, credentialContext('groq', null))).toThrow();
    expect(() => box.open(sealed, credentialContext('openai', 'tenant-1'))).toThrow();
  });

  it('fails with the wrong master key or an unknown key version', () => {
    const sealed = box.seal('sk-secret', ctx);
    expect(() => new SecretBox({ 1: Buffer.alloc(32, 2) }, 1).open(sealed, ctx)).toThrow();
    expect(() => box.open({ ...sealed, keyVersion: 2 }, ctx)).toThrow(/version 2/);
  });

  it('decrypts old versions after a rotation', () => {
    const v1 = box.seal('old', ctx);
    const rotated = new SecretBox({ 1: Buffer.alloc(32, 1), 2: Buffer.alloc(32, 2) }, 2);
    expect(rotated.open(v1, ctx)).toBe('old');
    expect(rotated.seal('new', ctx).keyVersion).toBe(2);
  });

  it('rejects bad master keys', () => {
    expect(() => new SecretBox({ 1: Buffer.alloc(16) }, 1)).toThrow();
    expect(() => new SecretBox({ 1: Buffer.alloc(32) }, 2)).toThrow();
  });
});
