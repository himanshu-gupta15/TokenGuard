/**
 * FirebaseIdentity and the web-app session flow against the Firebase Auth Emulator (never real
 * Firebase: the project is a "demo-" project and the host must be local). The fast suite uses
 * FakeIdentity; these tests pin down the real behaviour the fake imitates.
 */
import { getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FirebaseIdentity, IdentityError, type IdentityFailure } from '../../src/accounts/identity.js';
import { PrismaAccountsStore } from '../../src/accounts/prismaStore.js';
import { PrismaStore } from '../../src/db/prismaStore.js';
import { makeBrowser, WEB_ORIGIN } from '../helpers/accounts.js';
import { buildGateway, type TestGateway } from '../helpers/gateway.js';
import { TEST_FIREBASE_PROJECT, testAuthEmulatorHost } from './env.js';
import { pool, prisma, resetDatabases } from './helpers.js';

const host = testAuthEmulatorHost();
const REST = `http://${host}/identitytoolkit.googleapis.com/v1`;
const identity = new FirebaseIdentity({ projectId: TEST_FIREBASE_PROJECT });
/** The same firebase-admin app FirebaseIdentity uses, for set-up the Identity interface does not offer. */
const adminAuth = () => getAuth(getApps().find((a) => a.name === `tokenguard-${TEST_FIREBASE_PROJECT}`));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SignIn {
  localId: string;
  idToken: string;
}

async function rest<T>(path: string, body: object): Promise<T> {
  const res = await fetch(`${REST}/${path}?key=fake-api-key`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = (await res.json()) as T & { error?: { message: string } };
  if (!res.ok) throw new Error(`emulator ${path}: ${json.error?.message ?? res.status}`);
  return json;
}

const signUp = (email: string, password = 'correct-horse-9') => rest<SignIn>('accounts:signUp', { email, password, returnSecureToken: true });
const signInPassword = (email: string, password = 'correct-horse-9') => rest<SignIn>('accounts:signInWithPassword', { email, password, returnSecureToken: true });
/** Google / GitHub sign-in: the emulator accepts an unsigned provider token. */
const signInWithIdp = (providerId: 'google.com' | 'github.com', sub: string, email: string) =>
  rest<SignIn>('accounts:signInWithIdp', {
    postBody: `providerId=${providerId}&id_token=${encodeURIComponent(JSON.stringify({ sub, email, email_verified: true }))}`,
    requestUri: 'http://localhost',
    returnIdpCredential: true,
    returnSecureToken: true,
  });

/**
 * An ID token the emulator's verifier accepts (it skips signatures) with a chosen auth_time, to
 * test the "signed in within 5 minutes" rule without waiting 5 minutes.
 */
function craftIdToken(uid: string, email: string, authAgoSeconds: number): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const payload = {
    iss: `https://securetoken.google.com/${TEST_FIREBASE_PROJECT}`,
    aud: TEST_FIREBASE_PROJECT,
    auth_time: now - authAgoSeconds,
    user_id: uid,
    sub: uid,
    iat: now,
    exp: now + 3600,
    email,
    email_verified: false,
    firebase: { identities: { email: [email] }, sign_in_provider: 'password' },
  };
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.`;
}

async function reason(p: Promise<unknown>): Promise<IdentityFailure | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof IdentityError) return err.reason;
    throw err;
  }
}

beforeEach(async () => {
  await fetch(`http://${host}/emulator/v1/projects/${TEST_FIREBASE_PROJECT}/accounts`, { method: 'DELETE' });
});

describe('FirebaseIdentity (Auth Emulator)', () => {
  it('verifies ID tokens and turns them into session cookies', async () => {
    const { localId, idToken } = await signUp('Session@Example.com');
    const claims = await identity.verifyIdToken(idToken);
    expect(claims).toMatchObject({ uid: localId, email: 'session@example.com', emailVerified: false, signInProvider: 'password' });
    expect(Math.abs(claims.authTime - Date.now() / 1000)).toBeLessThan(30);
    const cookie = await identity.createSessionCookie(idToken, 5 * 86_400_000);
    expect(await identity.verifySessionCookie(cookie)).toMatchObject({ uid: localId, authTime: claims.authTime });
    expect(await reason(identity.verifySessionCookie('not-a-cookie'))).toBe('invalid');
    expect(await reason(identity.verifyIdToken('not-a-token'))).toBe('invalid');
  });

  it('rejects sessions after revocation, disabling and deletion', async () => {
    const revoked = await signUp('revoked@example.com');
    const disabled = await signUp('disabled@example.com');
    const deleted = await signUp('deleted@example.com');
    const cookies = await Promise.all([revoked, disabled, deleted].map((s) => identity.createSessionCookie(s.idToken, 3_600_000)));
    // Firebase compares the sign-in time with the revocation time in whole seconds.
    await pause(1100);
    await identity.revokeRefreshTokens(revoked.localId);
    const auth = adminAuth();
    await auth.updateUser(disabled.localId, { disabled: true });
    await identity.deleteUser(deleted.localId);
    await identity.deleteUser(deleted.localId); // already gone: not an error

    expect(await reason(identity.verifySessionCookie(cookies[0] ?? ''))).toBe('revoked');
    expect(await reason(identity.verifySessionCookie(cookies[1] ?? ''))).toBe('disabled');
    expect(await reason(identity.verifySessionCookie(cookies[2] ?? ''))).toBe('not_found');
    expect(await identity.getUser(disabled.localId)).toMatchObject({ disabled: true });
    expect(await identity.getUser(deleted.localId)).toBeNull();
    // A fresh sign-in after a revocation works again.
    const again = await signInPassword('revoked@example.com');
    expect(await reason(identity.createSessionCookie(again.idToken, 3_600_000).then((c) => identity.verifySessionCookie(c)))).toBe('ok');
  });

  it('sets and clears the superAdmin claim, keeping other claims; clearing it ends sessions', async () => {
    const { localId, idToken } = await signUp('root@example.com');
    const cookie = await identity.createSessionCookie(idToken, 3_600_000);
    const auth = adminAuth();
    await auth.setCustomUserClaims(localId, { team: 'ops' });
    await identity.setSuperAdmin(localId, true);
    expect(await identity.getUser(localId)).toMatchObject({ superAdmin: true });
    await pause(1100);
    await identity.setSuperAdmin(localId, false);
    expect(await identity.getUser(localId)).toMatchObject({ superAdmin: false });
    expect((await auth.getUser(localId)).customClaims).toEqual({ team: 'ops' });
    expect(await reason(identity.verifySessionCookie(cookie))).toBe('revoked');
    expect(await identity.findUidByEmail('ROOT@example.com')).toBe(localId);
    expect(await identity.findUidByEmail('nobody@example.com')).toBeNull();
    expect(await reason(identity.setSuperAdmin('no-such-uid', true))).toBe('not_found');
  });

  it('links Google and GitHub sign-ins for the same email to one Firebase user', async () => {
    const password = await signUp('same@example.com');
    const google = await signInWithIdp('google.com', 'google-sub-1', 'same@example.com');
    const github = await signInWithIdp('github.com', 'github-sub-1', 'same@example.com');
    expect(new Set([password.localId, google.localId, github.localId]).size).toBe(1);
    expect(await identity.verifyIdToken(github.idToken)).toMatchObject({ uid: password.localId, emailVerified: true, signInProvider: 'github.com' });
  });

  it('pre-hijack: when Google takes over an unverified password account, the squatter is locked out', async () => {
    const squatter = await signUp('victim@example.com', 'squatter-password');
    const squatterSession = await identity.createSessionCookie(squatter.idToken, 3_600_000);
    await pause(1100);
    const owner = await signInWithIdp('google.com', 'victim-google', 'victim@example.com');
    expect(owner.localId).toBe(squatter.localId);
    expect(await reason(identity.verifySessionCookie(squatterSession))).toBe('revoked');
    await expect(signInPassword('victim@example.com', 'squatter-password')).rejects.toThrow();
  });
});

describe('web-app sessions end to end (Auth Emulator + Postgres)', () => {
  let gw: TestGateway;
  beforeAll(async () => {
    await resetDatabases();
    gw = await buildGateway({
      store: new PrismaStore(prisma),
      env: { FIREBASE_PROJECT_ID: TEST_FIREBASE_PROJECT, WEB_ORIGINS: WEB_ORIGIN },
      accounts: () => ({ identity, store: new PrismaAccountsStore(prisma) }),
    });
  });
  afterAll(async () => {
    await resetDatabases();
  });

  const countUsers = async (email: string) => Number((await pool.query('SELECT count(*) FROM "User" WHERE lower(email) = $1', [email])).rows[0]?.count);

  it('signs in, creates an org, and ends every session on logout', async () => {
    const { idToken } = await signUp('owner@example.com');
    const browser = makeBrowser(gw.app, 'owner');
    const login = await browser.post('/api/auth/session', { id_token: idToken });
    expect(login.status).toBe(200);
    expect(login.body.user).toMatchObject({ email: 'owner@example.com', email_verified: false });
    const org = await browser.post('/api/app/orgs', { name: 'Emulated' });
    expect(org.status).toBe(201);
    expect((await browser.get('/api/app/me')).status).toBe(200);
    const stolen = new Map(browser.cookies);
    await pause(1100);
    expect((await browser.post('/api/auth/logout')).status).toBe(204);
    // The cookie copied before logout no longer works: the refresh tokens were revoked.
    const res = await makeBrowser(gw.app, 'owner', stolen).get('/api/app/me');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('session_invalid');
  });

  it('accepts only a recent sign-in when creating a session', async () => {
    const { localId } = await signUp('stale@example.com');
    // A new user's tokens are valid only from its creation; backdate that so an old sign-in is
    // "stale", not "revoked" (accounts:update is the emulator's admin endpoint).
    await fetch(`${REST}/projects/${TEST_FIREBASE_PROJECT}/accounts:update`, {
      method: 'POST',
      headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
      body: JSON.stringify({ localId, validSince: String(Math.floor(Date.now() / 1000) - 3600) }),
    });
    const stale = await makeBrowser(gw.app, 'stale').post('/api/auth/session', { id_token: craftIdToken(localId, 'stale@example.com', 301) });
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('recent_sign_in_required');
    const fresh = await makeBrowser(gw.app, 'stale').post('/api/auth/session', { id_token: craftIdToken(localId, 'stale@example.com', 10) });
    expect(fresh.status).toBe(200);
  });

  it('one person signing in with password, Google and GitHub, even at once, is one User', async () => {
    const password = await signUp('linked@example.com');
    const google = await signInWithIdp('google.com', 'google-sub-2', 'linked@example.com');
    const github = await signInWithIdp('github.com', 'github-sub-2', 'linked@example.com');
    const results = await Promise.all([password, google, github].map((s) => makeBrowser(gw.app, 'linked').post('/api/auth/session', { id_token: s.idToken })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(results.map((r) => r.body.user.id)).size).toBe(1);
    expect(await countUsers('linked@example.com')).toBe(1);
  });

  it('a disabled or deleted Firebase user is turned away', async () => {
    const a = await signUp('gone@example.com');
    const browser = makeBrowser(gw.app, 'gone');
    expect((await browser.post('/api/auth/session', { id_token: a.idToken })).status).toBe(200);
    await adminAuth().updateUser(a.localId, { disabled: true });
    const disabled = await browser.get('/api/app/me');
    expect([disabled.status, disabled.body.error.code]).toEqual([403, 'account_disabled']);
    await identity.deleteUser(a.localId);
    const deleted = await makeBrowser(gw.app, 'gone').post('/api/auth/session', { id_token: a.idToken });
    expect(deleted.status).toBe(401);
  });
});
