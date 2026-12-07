/**
 * Test gateway with web-app accounts (FakeIdentity + MemoryAccountsStore), and a browser-like
 * client: it keeps the session and CSRF cookies and sends Origin + x-csrf-token like the web app.
 */
import request from 'supertest';
import { MemoryAccountsStore } from '../../src/accounts/memoryStore.js';
import type { AccountsStore } from '../../src/accounts/store.js';
import type { Identity } from '../../src/accounts/identity.js';
import type { MemoryStore } from '../../src/db/memoryStore.js';
import { buildGateway, type BuildOptions, type TestGateway } from './gateway.js';
import { FakeIdentity } from './fakeIdentity.js';

export const WEB_ORIGIN = 'https://app.tokenguard.test';

export interface Browser {
  uid: string;
  cookies: Map<string, string>;
  csrf: string;
  get: (path: string) => request.Test;
  post: (path: string, body?: object) => request.Test;
  patch: (path: string, body?: object) => request.Test;
  put: (path: string, body?: object) => request.Test;
  delete: (path: string, body?: object) => request.Test;
}

export interface AccountsGateway extends TestGateway {
  identity: FakeIdentity;
  accounts: MemoryAccountsStore;
  /** Shifts the clock used by the gateway and the fake identity. */
  advance: (ms: number) => void;
  /** Creates the Firebase user if needed, signs in and returns a browser with a session. */
  login: (uid: string, opts?: { email?: string; emailVerified?: boolean; name?: string | null; superAdmin?: boolean }) => Promise<Browser>;
  /** A browser holding the given cookies (or none). */
  browser: (uid: string, cookies?: Map<string, string>) => Browser;
}

/** Reads Set-Cookie into the jar (an expired cookie removes the entry). */
export function absorbCookies(jar: Map<string, string>, setCookie: string[] | string | undefined): void {
  for (const line of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
    const [pair = '', ...attrs] = line.split(';');
    const i = pair.indexOf('=');
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const expired = attrs.some((a) => /^\s*expires=Thu, 01 Jan 1970/i.test(a)) || attrs.some((a) => /^\s*max-age=0\b/i.test(a));
    if (expired || value === '') jar.delete(name);
    else jar.set(name, decodeURIComponent(value));
  }
}

export function makeBrowser(app: TestGateway['app'], uid: string, cookies = new Map<string, string>()): Browser {
  const send = (method: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, body?: object) => {
    const cookieHeader = [...cookies].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; ');
    let t = request(app)[method](path).set('Origin', WEB_ORIGIN);
    if (cookieHeader) t = t.set('Cookie', cookieHeader);
    const csrf = cookies.get('__Host-tg_csrf');
    if (csrf) t = t.set('x-csrf-token', csrf);
    if (body !== undefined) t = t.send(body);
    // Keep the jar in sync with what the server sets or clears.
    return t.on('response', (res: { headers: Record<string, string[] | string | undefined> }) => absorbCookies(cookies, res.headers['set-cookie']));
  };
  return {
    uid,
    cookies,
    get csrf() {
      return cookies.get('__Host-tg_csrf') ?? '';
    },
    get: (p) => send('get', p),
    post: (p, b) => send('post', p, b ?? {}),
    patch: (p, b) => send('patch', p, b ?? {}),
    put: (p, b) => send('put', p, b ?? {}),
    delete: (p, b) => send('delete', p, b),
  };
}

export async function buildAccountsGateway(options: BuildOptions & { identity?: Identity; accountsStore?: (s: MemoryStore) => AccountsStore } = {}): Promise<AccountsGateway> {
  let offset = 0;
  const now = () => Date.now() + offset;
  const identity = new FakeIdentity(now);
  let accounts: MemoryAccountsStore | undefined;
  const gw = await buildGateway({
    now,
    ...options,
    env: { FIREBASE_PROJECT_ID: 'demo-tokenguard', WEB_ORIGINS: WEB_ORIGIN, ...options.env },
    accounts: (s) => {
      accounts = new MemoryAccountsStore(s);
      return { identity, store: accounts };
    },
  });
  if (!accounts) throw new Error('accounts store was not built');
  const browser = (uid: string, cookies?: Map<string, string>) => makeBrowser(gw.app, uid, cookies);
  const login: AccountsGateway['login'] = async (uid, opts = {}) => {
    if (!identity.users.has(uid)) {
      identity.addUser(uid, {
        email: opts.email ?? `${uid}@example.com`,
        emailVerified: opts.emailVerified ?? true,
        name: opts.name ?? null,
        superAdmin: opts.superAdmin ?? false,
      });
    }
    const b = browser(uid);
    const res = await b.post('/api/auth/session', { id_token: identity.signIn(uid) });
    if (res.status !== 200) throw new Error(`login ${uid} failed: ${res.status} ${JSON.stringify(res.body)}`);
    return b;
  };
  return { ...gw, identity, accounts, advance: (ms) => (offset += ms), login, browser };
}
