import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { RequestHandler } from 'express';

export const PROXY_SECRET_HEADER = 'x-tokenguard-proxy-secret';
export const CLIENT_IP_HEADER = 'x-tokenguard-client-ip';

const digest = (s: string) => createHash('sha256').update(s).digest();

/**
 * The web app proxies /api/* from its own servers, so without help every browser would share the
 * web server's IP (one auth and demo rate limit for everybody). The web proxy sends the browser's
 * address in X-TokenGuard-Client-IP with a shared secret (WEB_PROXY_SECRET); when the secret
 * matches, that address becomes req.ip. Anything else (no secret configured, a wrong or missing
 * secret, a malformed address) is ignored, and req.ip stays what TRUST_PROXY gives. Both headers
 * are removed so nothing later sees the secret.
 */
export function webProxyClient(secret: string | undefined): RequestHandler {
  const expected = secret ? digest(secret) : null;
  return (req, _res, next) => {
    const given = req.headers[PROXY_SECRET_HEADER];
    const claimed = req.headers[CLIENT_IP_HEADER];
    delete req.headers[PROXY_SECRET_HEADER];
    delete req.headers[CLIENT_IP_HEADER];
    if (expected && typeof given === 'string' && typeof claimed === 'string' && timingSafeEqual(digest(given), expected)) {
      const ip = claimed.trim();
      if (isIP(ip) !== 0) Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true });
    }
    next();
  };
}
