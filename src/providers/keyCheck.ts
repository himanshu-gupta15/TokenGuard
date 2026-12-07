/**
 * "Test" button for a customer's own provider key: one cheap, read-only call (list models) with
 * the key. The key goes only into the request header; it is never logged or returned.
 */
import type { ProviderName } from '../db/store.js';

export type KeyCheckStatus = 'ok' | 'invalid_key' | 'error' | 'unreachable';

export interface KeyCheckResult {
  status: KeyCheckStatus;
  /** The provider's HTTP status, when it answered. */
  httpStatus: number | null;
  latencyMs: number;
}

export async function checkProviderKey(provider: ProviderName, baseUrl: string, apiKey: string, timeoutMs = 10_000): Promise<KeyCheckResult> {
  const started = Date.now();
  const base = baseUrl.replace(/\/+$/, '');
  const [url, headers] =
    provider === 'gemini'
      ? [`${base}/v1beta/models?pageSize=1`, { 'x-goog-api-key': apiKey }]
      : [`${base}/models`, { authorization: `Bearer ${apiKey}` }];
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    await res.body?.cancel();
    const status: KeyCheckStatus = res.ok ? 'ok' : res.status === 401 || res.status === 403 ? 'invalid_key' : 'error';
    return { status, httpStatus: res.status, latencyMs: Date.now() - started };
  } catch {
    return { status: 'unreachable', httpStatus: null, latencyMs: Date.now() - started };
  }
}
