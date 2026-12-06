import type { RequestHandler } from 'express';
import { parseAuthorization, type AuthContext, type Authenticator } from '../auth/authenticator.js';
import { secretsEqual } from '../crypto/apiKeys.js';
import { ApiError } from '../errors.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- Express augmentation requires a namespace
  namespace Express {
    interface Request {
      /** Set by requireApiKey on /v1 routes. */
      auth?: AuthContext;
    }
  }
}

/** Authenticates gateway API keys (tg_live_...) for /v1 routes. */
export function requireApiKey(authenticator: Authenticator): RequestHandler {
  return (req, _res, next) => {
    let key: string;
    try {
      key = parseAuthorization(req.headers.authorization);
    } catch (err) {
      next(err);
      return;
    }
    authenticator
      .authenticate(key)
      .then((auth) => {
        req.auth = auth;
        req.log = req.log.child({ tenantId: auth.tenantId, keyPrefix: auth.keyPrefix });
        next();
      })
      .catch(next);
  };
}

/** /admin routes accept only ADMIN_TOKEN, never gateway API keys. */
export function requireAdmin(adminToken: string): RequestHandler {
  return (req, _res, next) => {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match?.[1] || !secretsEqual(match[1], adminToken)) {
      next(new ApiError(401, 'Invalid admin token.', 'authentication_error', 'invalid_admin_token'));
      return;
    }
    next();
  };
}

export function getAuth(req: Express.Request): AuthContext {
  if (!req.auth) throw new Error('route is missing requireApiKey');
  return req.auth;
}
