/**
 * Sign-in identity (Firebase Authentication). Firebase only proves who the user is; Postgres
 * holds users, orgs and roles. FirebaseIdentity wraps firebase-admin; tests use the Auth
 * Emulator (FIREBASE_AUTH_EMULATOR_HOST) or a fake. Never logs tokens or cookies.
 */
import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth, type DecodedIdToken } from 'firebase-admin/auth';

export interface IdentityClaims {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  /** Unix seconds of the actual sign-in (not of the token refresh). */
  authTime: number;
  /** Unix seconds the token was issued. */
  issuedAt: number;
  signInProvider: string | null;
}

export interface IdentityUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  disabled: boolean;
  superAdmin: boolean;
}

/** Why a token or session was refused. */
export type IdentityFailure = 'invalid' | 'expired' | 'revoked' | 'disabled' | 'not_found' | 'unavailable';

export class IdentityError extends Error {
  constructor(
    readonly reason: IdentityFailure,
    message: string,
  ) {
    super(message);
    this.name = 'IdentityError';
  }
}

export interface Identity {
  verifyIdToken(idToken: string): Promise<IdentityClaims>;
  createSessionCookie(idToken: string, expiresInMs: number): Promise<string>;
  /** Always checks revocation, disabled and deleted users. */
  verifySessionCookie(cookie: string): Promise<IdentityClaims>;
  revokeRefreshTokens(uid: string): Promise<void>;
  getUser(uid: string): Promise<IdentityUser | null>;
  deleteUser(uid: string): Promise<void>;
  setSuperAdmin(uid: string, enabled: boolean): Promise<void>;
  findUidByEmail(email: string): Promise<string | null>;
  /** Creates or updates an Identity Platform OIDC/SAML provider (SSO). Needs Identity Platform. */
  upsertSsoProvider(config: SsoProviderConfig): Promise<void>;
  /** Removes it; a provider that does not exist is not an error. */
  deleteSsoProvider(providerId: string): Promise<void>;
}

export type SsoProviderConfig =
  | { type: 'oidc'; providerId: string; displayName: string; issuer: string; clientId: string; clientSecret: string }
  | { type: 'saml'; providerId: string; displayName: string; idpEntityId: string; ssoUrl: string; x509Certificates: string[]; rpEntityId: string; callbackUrl: string };

const claims = (d: DecodedIdToken): IdentityClaims => ({
  uid: d.uid,
  email: d.email ?? null,
  emailVerified: d.email_verified === true,
  name: typeof d.name === 'string' ? d.name : null,
  authTime: d.auth_time,
  issuedAt: d.iat,
  signInProvider: d.firebase.sign_in_provider ?? null,
});

/** Maps firebase-admin error codes to a reason, without echoing token contents. */
export function identityFailure(err: unknown): IdentityError {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
  if (code.endsWith('revoked')) return new IdentityError('revoked', 'The session was revoked.');
  if (code === 'auth/user-disabled') return new IdentityError('disabled', 'The account is disabled.');
  if (code === 'auth/user-not-found') return new IdentityError('not_found', 'The account no longer exists.');
  if (code.endsWith('expired')) return new IdentityError('expired', 'The token or session expired.');
  if (code.startsWith('auth/') && !code.includes('internal') && !code.includes('network')) return new IdentityError('invalid', 'The token or session is invalid.');
  return new IdentityError('unavailable', 'The identity service is unavailable.');
}

export interface FirebaseOptions {
  projectId: string;
  /** Service account JSON (production). Not needed with the Auth Emulator. */
  serviceAccountJson?: string | undefined;
}

export class FirebaseIdentity implements Identity {
  private readonly auth: Auth;

  constructor(options: FirebaseOptions) {
    const name = `tokenguard-${options.projectId}`;
    const existing = getApps().find((a) => a.name === name);
    const app: App =
      existing ??
      initializeApp(
        {
          projectId: options.projectId,
          ...(options.serviceAccountJson ? { credential: cert(JSON.parse(options.serviceAccountJson) as object) } : {}),
        },
        name,
      );
    this.auth = getAuth(app);
  }

  private async call<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      throw identityFailure(err);
    }
  }

  verifyIdToken(idToken: string): Promise<IdentityClaims> {
    return this.call(async () => claims(await this.auth.verifyIdToken(idToken, true)));
  }

  createSessionCookie(idToken: string, expiresInMs: number): Promise<string> {
    return this.call(() => this.auth.createSessionCookie(idToken, { expiresIn: expiresInMs }));
  }

  verifySessionCookie(cookie: string): Promise<IdentityClaims> {
    return this.call(async () => claims(await this.auth.verifySessionCookie(cookie, true)));
  }

  revokeRefreshTokens(uid: string): Promise<void> {
    return this.call(() => this.auth.revokeRefreshTokens(uid));
  }

  async getUser(uid: string): Promise<IdentityUser | null> {
    try {
      const u = await this.auth.getUser(uid);
      return { uid: u.uid, email: u.email ?? null, emailVerified: u.emailVerified, disabled: u.disabled, superAdmin: u.customClaims?.superAdmin === true };
    } catch (err) {
      const failure = identityFailure(err);
      if (failure.reason === 'not_found') return null;
      throw failure;
    }
  }

  async deleteUser(uid: string): Promise<void> {
    try {
      await this.auth.deleteUser(uid);
    } catch (err) {
      const failure = identityFailure(err);
      if (failure.reason !== 'not_found') throw failure;
    }
  }

  async setSuperAdmin(uid: string, enabled: boolean): Promise<void> {
    await this.call(async () => {
      const u = await this.auth.getUser(uid);
      const rest = { ...(u.customClaims ?? {}) };
      delete rest.superAdmin;
      await this.auth.setCustomUserClaims(uid, enabled ? { ...rest, superAdmin: true } : rest);
      // Sessions carry the claims they were created with: end them so a removal takes effect.
      if (!enabled) await this.auth.revokeRefreshTokens(uid);
    });
  }

  async findUidByEmail(email: string): Promise<string | null> {
    try {
      return (await this.auth.getUserByEmail(email)).uid;
    } catch (err) {
      const failure = identityFailure(err);
      if (failure.reason === 'not_found') return null;
      throw failure;
    }
  }

  async upsertSsoProvider(config: SsoProviderConfig): Promise<void> {
    const body =
      config.type === 'oidc'
        ? { providerId: config.providerId, displayName: config.displayName, enabled: true, issuer: config.issuer, clientId: config.clientId, clientSecret: config.clientSecret, responseType: { code: true, idToken: false } }
        : {
            providerId: config.providerId,
            displayName: config.displayName,
            enabled: true,
            idpEntityId: config.idpEntityId,
            ssoURL: config.ssoUrl,
            x509Certificates: config.x509Certificates,
            rpEntityId: config.rpEntityId,
            callbackURL: config.callbackUrl,
          };
    await this.call(async () => {
      try {
        await this.auth.getProviderConfig(config.providerId);
      } catch (err) {
        if (identityFailure(err).reason === 'not_found' || String((err as { code?: unknown }).code ?? '').includes('not-found')) {
          await this.auth.createProviderConfig(body);
          return;
        }
        throw err;
      }
      const { providerId: _id, ...update } = body;
      await this.auth.updateProviderConfig(config.providerId, update);
    });
  }

  async deleteSsoProvider(providerId: string): Promise<void> {
    try {
      await this.auth.deleteProviderConfig(providerId);
    } catch (err) {
      const code = String((err as { code?: unknown }).code ?? '');
      if (code.includes('not-found')) return;
      throw identityFailure(err);
    }
  }
}
