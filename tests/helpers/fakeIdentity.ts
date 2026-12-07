/**
 * In-memory stand-in for Firebase Authentication, for the fast suite. It follows the behaviour
 * that the db suite checks against the real Auth Emulator: revoked, disabled and deleted users
 * fail session verification; claims are frozen in a session; custom claims are read live.
 */
import { IdentityError, type Identity, type IdentityClaims, type IdentityUser, type SsoProviderConfig } from '../../src/accounts/identity.js';

interface FakeUser {
  uid: string;
  email: string | null;
  name: string | null;
  emailVerified: boolean;
  disabled: boolean;
  superAdmin: boolean;
  /** Like Firebase's tokensValidAfterTime: tokens and sessions whose sign-in (auth_time) is earlier are revoked. */
  validSince: number;
  provider: string;
}

export class FakeIdentity implements Identity {
  readonly users = new Map<string, FakeUser>();
  /** Simulates Firebase being unreachable. */
  down = false;
  /** Identity Platform SSO providers (OIDC/SAML) by provider id. */
  readonly ssoProviders = new Map<string, SsoProviderConfig>();
  private seq = 0;
  constructor(private readonly now: () => number = Date.now) {}

  private seconds(): number {
    return Math.floor(this.now() / 1000);
  }

  addUser(uid: string, opts: Partial<Omit<FakeUser, 'uid'>> = {}): FakeUser {
    const u: FakeUser = { uid, email: `${uid}@example.com`, name: null, emailVerified: true, disabled: false, superAdmin: false, validSince: 0, provider: 'password', ...opts };
    this.users.set(uid, u);
    return u;
  }

  /** An ID token as the client SDK would get right after sign-in (authAgo: seconds since sign-in). */
  signIn(uid: string, authAgo = 0): string {
    const u = this.users.get(uid);
    if (!u) throw new Error(`no fake user ${uid}`);
    const claims: IdentityClaims = {
      uid,
      email: u.email,
      emailVerified: u.emailVerified,
      name: u.name,
      authTime: this.seconds() - authAgo,
      issuedAt: this.seconds(),
      signInProvider: u.provider,
    };
    return `fake-id.${Buffer.from(JSON.stringify({ ...claims, n: ++this.seq })).toString('base64url')}`;
  }

  private decode(token: string, prefix: string): IdentityClaims {
    if (!token.startsWith(prefix)) throw new IdentityError('invalid', 'invalid');
    try {
      return JSON.parse(Buffer.from(token.slice(prefix.length), 'base64url').toString('utf8')) as IdentityClaims;
    } catch {
      throw new IdentityError('invalid', 'invalid');
    }
  }

  private checkUser(c: IdentityClaims): void {
    if (this.down) throw new IdentityError('unavailable', 'unavailable');
    const u = this.users.get(c.uid);
    if (!u) throw new IdentityError('not_found', 'not found');
    if (u.disabled) throw new IdentityError('disabled', 'disabled');
    if (c.authTime < u.validSince) throw new IdentityError('revoked', 'revoked');
  }

  async verifyIdToken(idToken: string): Promise<IdentityClaims> {
    const c = this.decode(idToken, 'fake-id.');
    this.checkUser(c);
    if (this.seconds() - c.issuedAt > 3600) throw new IdentityError('expired', 'expired');
    return c;
  }

  async createSessionCookie(idToken: string, _expiresInMs: number): Promise<string> {
    const c = await this.verifyIdToken(idToken);
    return `fake-session.${Buffer.from(JSON.stringify({ ...c, issuedAt: this.seconds(), n: ++this.seq })).toString('base64url')}`;
  }

  async verifySessionCookie(cookie: string): Promise<IdentityClaims> {
    const c = this.decode(cookie, 'fake-session.');
    this.checkUser(c);
    return c;
  }

  async revokeRefreshTokens(uid: string): Promise<void> {
    if (this.down) throw new IdentityError('unavailable', 'unavailable');
    const u = this.users.get(uid);
    // Firebase stores the revocation time in whole seconds and compares auth_time to it.
    if (u) u.validSince = this.seconds();
  }

  async getUser(uid: string): Promise<IdentityUser | null> {
    if (this.down) throw new IdentityError('unavailable', 'unavailable');
    const u = this.users.get(uid);
    return u ? { uid, email: u.email, emailVerified: u.emailVerified, disabled: u.disabled, superAdmin: u.superAdmin } : null;
  }

  async deleteUser(uid: string): Promise<void> {
    if (this.down) throw new IdentityError('unavailable', 'unavailable');
    this.users.delete(uid);
  }

  async setSuperAdmin(uid: string, enabled: boolean): Promise<void> {
    const u = this.users.get(uid);
    if (!u) throw new IdentityError('not_found', 'not found');
    u.superAdmin = enabled;
    if (!enabled) await this.revokeRefreshTokens(uid);
  }

  async findUidByEmail(email: string): Promise<string | null> {
    return [...this.users.values()].find((u) => u.email?.toLowerCase() === email.toLowerCase())?.uid ?? null;
  }

  async upsertSsoProvider(config: SsoProviderConfig): Promise<void> {
    if (this.down) throw new IdentityError('unavailable', 'unavailable');
    this.ssoProviders.set(config.providerId, { ...config });
  }

  async deleteSsoProvider(providerId: string): Promise<void> {
    if (this.down) throw new IdentityError('unavailable', 'unavailable');
    this.ssoProviders.delete(providerId);
  }
}
