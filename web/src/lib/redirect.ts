const PROBE = "http://next.invalid";

/**
 * Only same-site paths may be used as a post-sign-in destination (no open redirects). The value
 * is resolved the way a browser would (which strips tabs and newlines and reads "\" as "/"), and
 * anything that leaves the origin falls back.
 */
export function safeNext(next: string | null | undefined, fallback = "/app"): string {
  if (!next || !next.startsWith("/")) return fallback;
  try {
    const url = new URL(next, PROBE);
    const path = `${url.pathname}${url.search}${url.hash}`;
    // "/..//evil.example" resolves to the path "//evil.example": protocol-relative again.
    if (url.origin !== PROBE || path.startsWith("//")) return fallback;
    return path;
  } catch {
    return fallback;
  }
}
