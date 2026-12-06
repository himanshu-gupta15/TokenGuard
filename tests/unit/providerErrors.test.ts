import { describe, expect, it } from 'vitest';
import { scrubSecrets, toClientError } from '../../src/providers/errors.js';
import { parseRetryAfter } from '../../src/providers/http.js';
import { ProviderError } from '../../src/providers/types.js';

const http = (status: number, upstreamMessage?: string) =>
  toClientError(new ProviderError('openai', 'http', 'x', status, undefined, upstreamMessage));

describe('provider error mapping', () => {
  it('passes provider 400s through as 400 with the provider message', () => {
    const e = http(400, "Invalid value for 'temperature'");
    expect(e.status).toBe(400);
    expect(e.code).toBe('provider_invalid_request');
    expect(e.message).toContain("Invalid value for 'temperature'");
  });

  it('never returns the provider 401 message (it can contain the key)', () => {
    const e = http(401, 'Incorrect API key provided: sk-proj-abc***xyz');
    expect(e.status).toBe(502);
    expect(e.code).toBe('provider_auth_failed');
    expect(e.message).not.toContain('sk-proj');
  });

  it.each([
    [403, 'provider_auth_failed'],
    [404, 'provider_model_not_found'],
    [429, 'provider_rate_limited'],
    [500, 'provider_error'],
    [503, 'provider_error'],
  ])('HTTP %i -> 502 %s', (status, code) => {
    expect(http(status)).toMatchObject({ status: 502, code });
  });

  it.each([
    ['timeout', 'provider_timeout'],
    ['network', 'provider_unreachable'],
    ['malformed', 'provider_malformed_response'],
  ] as const)('%s -> 502 %s', (kind, code) => {
    expect(toClientError(new ProviderError('groq', kind, 'x'))).toMatchObject({ status: 502, code });
  });

  it('scrubs anything that looks like a credential', () => {
    const text = scrubSecrets('keys sk-proj-abcdefgh123 gsk_abcdefghijkl AIzaSyA1234567890abc tg_live_abcdef ok');
    expect(text).toBe('keys [redacted] [redacted] [redacted] [redacted] ok');
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfter('3')).toBe(3);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseRetryAfter('Thu, 01 Jan 2026 00:00:05 GMT', now)).toBe(5);
  });
});
