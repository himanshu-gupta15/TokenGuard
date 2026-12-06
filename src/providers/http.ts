/**
 * HTTP to providers, through one undici Agent: connection pooling plus a real connect timeout.
 * undici's own header/body timeouts are off; the gateway enforces attempt, TTFT, idle and
 * total timeouts itself (src/reliability/timeouts.ts).
 */
import { Agent, request, type Dispatcher } from 'undici';
import type { ProviderName } from '../db/store.js';
import { abortCause, type TimeoutPhase } from '../reliability/timeouts.js';
import { ProviderError } from './types.js';

const MAX_ERROR_BODY = 64 * 1024;

export function createProviderAgent(connectTimeoutMs: number): Agent {
  return new Agent({ connect: { timeout: connectTimeoutMs }, headersTimeout: 0, bodyTimeout: 0, keepAliveTimeout: 10_000 });
}

/** Retry-After as seconds (delta or HTTP date); undefined if absent or invalid. */
export function parseRetryAfter(value: string | string[] | null | undefined, now = Date.now()): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  if (/^\d+(\.\d+)?$/.test(raw.trim())) return Number(raw);
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, (date - now) / 1000);
}

const TIMEOUT_MESSAGES: Record<TimeoutPhase, string> = {
  connect: 'connecting to the provider timed out',
  ttft: 'no first token from the provider in time',
  idle: 'the provider stopped sending data mid-stream',
  attempt: 'provider request timed out',
  request: 'the request ran out of time',
};

/**
 * Turns anything a provider call throws into a ProviderError. Abort reasons decide between
 * our timeouts and a client disconnect; undici error codes decide connect timeouts.
 */
export function toProviderError(provider: ProviderName, err: unknown, signal: AbortSignal, networkMessage: string): ProviderError {
  if (err instanceof ProviderError) return err;
  if (signal.aborted) {
    const cause = abortCause(signal);
    if (cause === 'aborted') return new ProviderError(provider, 'aborted', 'request aborted');
    return new ProviderError(provider, 'timeout', TIMEOUT_MESSAGES[cause.phase], undefined, undefined, undefined, cause.phase);
  }
  const code = (err as { code?: unknown }).code ?? (err as { cause?: { code?: unknown } }).cause?.code;
  if (code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new ProviderError(provider, 'timeout', TIMEOUT_MESSAGES.connect, undefined, undefined, undefined, 'connect');
  }
  return new ProviderError(provider, 'network', `${networkMessage}${typeof code === 'string' ? ` (${code})` : ''}`);
}

/** Pulls a human-readable message out of common provider error bodies. */
export function errorMessage(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof body.error === 'string') return body.error;
    if (typeof body.error?.message === 'string') return body.error.message;
    if (typeof body.message === 'string') return body.message;
  } catch {
    // not JSON
  }
  return undefined;
}

async function readLimited(body: Dispatcher.ResponseData['body'], limit: number): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    parts.push(buf);
    size += buf.length;
    if (size >= limit) break; // leaving the loop destroys the rest of the body
  }
  return Buffer.concat(parts).toString('utf8').slice(0, limit);
}

export interface SendOptions {
  provider: ProviderName;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  dispatcher: Dispatcher;
  accept?: string;
}

/**
 * POSTs JSON and resolves with the response once a 2xx status arrives (body unread).
 * Network errors, timeouts, aborts and non-2xx statuses reject with a ProviderError.
 */
export async function send(options: SendOptions): Promise<Dispatcher.ResponseData> {
  const { provider, signal } = options;
  let res: Dispatcher.ResponseData;
  try {
    res = await request(options.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: options.accept ?? 'application/json', ...options.headers },
      body: JSON.stringify(options.body),
      signal,
      dispatcher: options.dispatcher,
    });
  } catch (err) {
    throw toProviderError(provider, err, signal, 'could not reach provider');
  }
  if (res.statusCode >= 200 && res.statusCode < 300) return res;

  let text = '';
  try {
    text = await readLimited(res.body, MAX_ERROR_BODY);
  } catch {
    // the status is what matters
  }
  throw new ProviderError(
    provider,
    'http',
    `provider returned HTTP ${res.statusCode}`,
    res.statusCode,
    parseRetryAfter(res.headers['retry-after']),
    errorMessage(text),
  );
}

/** POSTs JSON and returns the parsed JSON body; a body that is not JSON is 'malformed'. */
export async function postJson(options: SendOptions): Promise<unknown> {
  const res = await send(options);
  let text: string;
  try {
    text = await res.body.text();
  } catch (err) {
    throw toProviderError(options.provider, err, options.signal, 'connection to provider dropped while reading the response');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderError(options.provider, 'malformed', 'provider returned a body that is not valid JSON', res.statusCode);
  }
}
