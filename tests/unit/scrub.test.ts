import { describe, expect, it } from 'vitest';
import { scrubEvent, scrubText, scrubUrl, type ScrubbableEvent } from '../../src/observability/scrub.js';

describe('scrubText', () => {
  it.each([
    ['gateway key', 'bad key tg_live_AbCdEf123456_-xyz here', 'bad key [api_key] here'],
    ['OpenAI key', 'upstream said sk-proj-abcdefghij1234 is invalid', 'upstream said [provider_key] is invalid'], // gitleaks:allow (fake fixture)
    ['Gemini key', 'key=AIzaSyA1234567890abcdef failed', 'key=[provider_key] failed'], // gitleaks:allow (fake fixture)
    ['Groq key', 'gsk_abcdefghij12345', '[provider_key]'], // gitleaks:allow (fake fixture)
    ['bearer header', 'Authorization: Bearer abc.def.ghi', 'Authorization: Bearer [redacted]'],
    ['JWT', 'token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl', 'token [jwt]'], // gitleaks:allow (fake fixture)
    ['email', 'user asha.k@example.co.in not found', 'user [email] not found'],
    ['PAN', 'PAN ABCDE1234F given', 'PAN [pan] given'],
    ['card', 'card 4111 1111 1111 1111 declined', 'card [number] declined'],
    ['phone', 'call +91 98765 43210', 'call [number]'],
    ['aadhaar', 'id 2345-6789-0123', 'id [number]'],
    ['token in a URL', '/invite?token=abcdef&x=1', '/invite?token=[redacted]&x=1'],
  ])('removes a %s', (_name, input, expected) => {
    expect(scrubText(input)).toBe(expected);
  });

  it('leaves ordinary text, short numbers and ids alone', () => {
    const text = 'connect ECONNREFUSED 127.0.0.1:5432 after 3 retries (request 7f3c2a10-1b2c-4d5e-8f90-123456789abc)';
    expect(scrubText(text)).toBe(text);
  });
});

describe('scrubUrl', () => {
  it('drops the query and fragment', () => {
    expect(scrubUrl('https://app.example.com/invite#token=abc')).toBe('https://app.example.com/invite');
    expect(scrubUrl('/v1/chat/completions?api_key=tg_live_x')).toBe('/v1/chat/completions');
    expect(scrubUrl('/health')).toBe('/health');
  });
});

describe('scrubEvent', () => {
  it('keeps the error and route, drops request data, users and breadcrumbs', () => {
    const event: ScrubbableEvent & { request: Record<string, unknown> } = {
      message: 'failed for asha@example.com',
      exception: { values: [{ value: 'provider rejected sk-abcdefghijkl' }] }, // gitleaks:allow (fake fixture)
      request: { url: 'https://api.example.com/v1/chat?x=tg_live_secret', method: 'POST', data: '{"messages":"secret prompt"}', headers: { authorization: 'Bearer tg_live_x' }, cookies: { s: '1' } },
      user: { email: 'asha@example.com', ip_address: '1.2.3.4' },
      breadcrumbs: [{ message: 'GET /v1?key=1' }],
      extra: { note: 'card 4111111111111111', count: 3, body: { prompt: 'secret' } },
      server_name: 'host-1',
    };
    scrubEvent(event);
    expect(event).toEqual({
      message: 'failed for [email]',
      exception: { values: [{ value: 'provider rejected [provider_key]' }] },
      request: { method: 'POST', url: 'https://api.example.com/v1/chat' },
      extra: { note: 'card [number]', count: 3, body: '[omitted]' },
    });
    expect(JSON.stringify(event)).not.toMatch(/secret|asha|tg_live|4111/);
  });
});
