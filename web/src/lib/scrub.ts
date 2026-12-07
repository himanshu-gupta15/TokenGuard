/**
 * Removes secrets and personal data from text before it leaves for an error tracker. Kept in step
 * with the gateway's src/observability/scrub.ts (same patterns, same tests).
 * Error messages can quote input (a bad header, a provider's error body), so this is applied to
 * every message, exception value and extra string we send.
 */
const PATTERNS: [RegExp, string][] = [
  [/\btg_(?:live|test)_[A-Za-z0-9_-]+/g, '[api_key]'],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, '[provider_key]'],
  [/\bAIza[0-9A-Za-z_-]{10,}/g, '[provider_key]'],
  [/\bgsk_[A-Za-z0-9]{10,}/g, '[provider_key]'],
  [/\bBearer\s+[^\s,;"']+/gi, 'Bearer [redacted]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, '[jwt]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, '[pan]'],
  // Card, Aadhaar and phone numbers: any run of 9+ digits, with spaces or dashes allowed.
  // (Not inside a word or a hex id such as a request UUID.)
  [/(?<![\w-])(?:\+?\d[ -]?){9,}\d(?!\w)/g, '[number]'],
  [/([?&#](?:token|key|api_key|code|oobCode|session)=)[^&#\s]+/gi, '$1[redacted]'],
];

export function scrubText(text: string): string {
  let out = text;
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

/** A URL without its query string or fragment (invite tokens travel in the fragment). */
export function scrubUrl(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** The subset of a Sentry event this scrubber touches (kept local so tests need no SDK). */
export interface ScrubbableEvent {
  message?: string;
  request?: { url?: string; method?: string };
  user?: unknown;
  breadcrumbs?: unknown;
  extra?: Record<string, unknown>;
  exception?: { values?: { value?: string }[] };
  server_name?: string;
}

/**
 * Keeps only what helps debugging: the error, its stack, the route and method. Drops request
 * bodies, headers, cookies, query strings, user data and breadcrumbs.
 */
export function scrubEvent(event: ScrubbableEvent): void {
  if (event.message) event.message = scrubText(event.message);
  for (const v of event.exception?.values ?? []) if (typeof v.value === 'string') v.value = scrubText(v.value);
  if (event.request) {
    const { url, method } = event.request;
    event.request = { ...(method ? { method } : {}), ...(url ? { url: scrubUrl(url) } : {}) };
  }
  delete event.user;
  delete event.breadcrumbs;
  delete event.server_name;
  if (event.extra) {
    for (const [k, v] of Object.entries(event.extra)) event.extra[k] = typeof v === 'string' ? scrubText(v) : typeof v === 'number' || typeof v === 'boolean' ? v : '[omitted]';
  }
}
