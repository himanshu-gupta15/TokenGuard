/**
 * Web-app sessions: a Firebase session cookie (httpOnly) plus a CSRF cookie (readable by the
 * page, echoed in the x-csrf-token header). Cookies are __Host- prefixed: Secure, Path=/, no
 * Domain, so a sibling subdomain can neither read nor plant them. The web app proxies /api to
 * the gateway, so both are first-party and SameSite=Lax holds.
 */
import { randomBytes } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { secretsEqual } from '../crypto/apiKeys.js';
import { ApiError } from '../errors.js';
import type { Logger } from '../logger.js';
import { IdentityError, type Identity, type IdentityClaims } from './identity.js';
import type { AccountsStore, User } from './store.js';

export const SESSION_COOKIE = '__Host-tg_session';
export const CSRF_COOKIE = '__Host-tg_csrf';
export const CSRF_HEADER = 'x-csrf-token';
/** Firebase allows 5 minutes to 2 weeks; the spec asks for 5 days. */
export const SESSION_MS = 5 * 24 * 3600_000;
/** An ID token is exchanged for a session only right after an actual sign-in. */
export const RECENT_SIGN_IN_SECONDS = 5 * 60;

export interface AccountContext {
  user: User;
  claims: IdentityClaims;
}

const contexts = new WeakMap<Request, AccountContext>();

export function getAccount(req: Request): AccountContext {
  const ctx = contexts.get(req);
  if (!ctx) throw new Error('requireSession must run before this handler');
  return ctx;
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    // The first occurrence wins; never let a later duplicate override it.
    if (!out.has(name)) {
      try {
        out.set(name, decodeURIComponent(value));
      } catch {
        // malformed escape: ignore this cookie
      }
    }
  }
  return out;
}

const base = { path: '/', secure: true, sameSite: 'lax' as const };

export function setSessionCookies(res: Response, sessionCookie: string): string {
  const csrf = randomBytes(32).toString('base64url');
  res.cookie(SESSION_COOKIE, sessionCookie, { ...base, httpOnly: true, maxAge: SESSION_MS });
  res.cookie(CSRF_COOKIE, csrf, { ...base, httpOnly: false, maxAge: SESSION_MS });
  return csrf;
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { ...base, httpOnly: true });
  res.clearCookie(CSRF_COOKIE, { ...base, httpOnly: false });
}

export const sessionErrors = {
  missing: () => new ApiError(401, 'Sign in to continue.', 'authentication_error', 'session_required'),
  invalid: () => new ApiError(401, 'Your session has ended. Sign in again.', 'authentication_error', 'session_invalid'),
  disabled: () => new ApiError(403, 'This account is disabled.', 'permission_error', 'account_disabled'),
  unavailable: () => new ApiError(503, 'Sign-in is temporarily unavailable. Please retry.', 'service_unavailable_error', 'identity_unavailable'),
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function requestOrigin(req: Request): string | null {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin !== 'null') return origin;
  const referer = req.headers.referer;
  if (typeof referer === 'string') {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * CSRF for state-changing requests: the Origin (or Referer) must be a web-app origin, and when a
 * session cookie is present the x-csrf-token header must equal the CSRF cookie.
 */
export function csrfProtection(webOrigins: string[]): RequestHandler {
  const allowed = new Set(webOrigins);
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    const origin = requestOrigin(req);
    if (!origin || !allowed.has(origin)) {
      return next(new ApiError(403, 'Cross-site request refused.', 'permission_error', 'csrf_origin'));
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.has(SESSION_COOKIE)) {
      const expected = cookies.get(CSRF_COOKIE) ?? '';
      const got = req.headers[CSRF_HEADER];
      if (!expected || typeof got !== 'string' || !secretsEqual(got, expected)) {
        return next(new ApiError(403, 'Missing or invalid CSRF token.', 'permission_error', 'csrf_token'));
      }
    }
    next();
  };
}

/** Verifies the session cookie (with revocation check) and loads the user, on every request. */
export function requireSession(deps: { identity: Identity; accounts: AccountsStore; logger: Logger }): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const cookie = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (!cookie) return next(sessionErrors.missing());
    (async () => {
      let claims: IdentityClaims;
      try {
        claims = await deps.identity.verifySessionCookie(cookie);
      } catch (err) {
        if (err instanceof IdentityError && err.reason === 'unavailable') throw sessionErrors.unavailable();
        // Revoked, disabled, deleted, expired or forged: the cookie is useless, drop it.
        clearSessionCookies(res);
        if (err instanceof IdentityError && err.reason === 'disabled') throw sessionErrors.disabled();
        throw sessionErrors.invalid();
      }
      const user = await deps.accounts.getUserByUid(claims.uid);
      if (!user || user.deletedAt) {
        clearSessionCookies(res);
        throw sessionErrors.invalid();
      }
      if (user.disabledAt) throw sessionErrors.disabled();
      contexts.set(req, { user, claims });
    })().then(() => next(), next);
  };
}
