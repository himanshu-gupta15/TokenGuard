/**
 * Test gateway with web-app accounts (FakeIdentity + MemoryAccountsStore), and a browser-like
 * client: it keeps the session and CSRF cookies and sends Origin + x-csrf-token like the web app.
 */
import request from 'supertest';
import { MemoryAccountsStore } from '../../src/accounts/memoryStore.js';
import type { AccountsStore } from '../../src/accounts/store.js';
import type { Identity } from '../../src/accounts/identity.js';
import type { MemoryStore } from '../../src/db/memoryStore.js';
import { MemoryBillingStore } from '../../src/billing/memoryStore.js';
import { MockRazorpay } from '../../src/billing/mockRazorpay.js';
import { MemoryMailer } from '../../src/notify/mailer.js';
import { buildGateway, type BuildOptions, type TestGateway } from './gateway.js';
import { FakeIdentity } from './fakeIdentity.js';

export const WEB_ORIGIN = 'https://app.tokenguard.test';

/** Test-mode Razorpay settings the accounts gateway runs with (against MockRazorpay). */
export const RZP = {
  keyId: 'rzp_test_unittestkey01',
  keySecret: 'unit-test-razorpay-key-secret',
  webhookSecret: 'unit-test-webhook-secret',
  monthly: 'plan_unitmonthly01',
  yearly: 'plan_unityearly001',
  monthlyPaise: 149_900,
  yearlyPaise: 1_499_000,
} as const;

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
  billing: MemoryBillingStore;
  razorpay: MockRazorpay;
  mailer: MemoryMailer;
  /** DNS TXT records the SSO domain check sees (name → records). */
  txt: Map<string, string[][]>;
  /** Posts a signed webhook to the gateway as Razorpay would. */
  webhook: (e: { body: string; signature: string; eventId: string }) => request.Test;
  close: () => Promise<void>;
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

export async function buildAccountsGateway(
  options: BuildOptions & { identity?: Identity; accountsStore?: (s: MemoryStore) => AccountsStore; /** false: no RAZORPAY_* settings (billing not configured). */ razorpay?: boolean } = {},
): Promise<AccountsGateway> {
  let offset = 0;
  const now = () => Date.now() + offset;
  const identity = new FakeIdentity(now);
  let accounts: MemoryAccountsStore | undefined;
  let billing: MemoryBillingStore | undefined;
  const mailer = new MemoryMailer();
  const txt = new Map<string, string[][]>();
  const razorpay = new MockRazorpay({
    keyId: RZP.keyId,
    keySecret: RZP.keySecret,
    webhookSecret: RZP.webhookSecret,
    plans: [
      { id: RZP.monthly, period: 'monthly', amount: RZP.monthlyPaise },
      { id: RZP.yearly, period: 'yearly', amount: RZP.yearlyPaise },
    ],
    now,
  });
  const rzp = await razorpay.listen();
  const gw = await buildGateway({
    now,
    ...options,
    env: {
      FIREBASE_PROJECT_ID: 'demo-tokenguard',
      WEB_ORIGINS: WEB_ORIGIN,
      ...(options.razorpay === false
        ? {}
        : {
            RAZORPAY_KEY_ID: RZP.keyId,
            RAZORPAY_KEY_SECRET: RZP.keySecret,
            RAZORPAY_WEBHOOK_SECRET: RZP.webhookSecret,
            RAZORPAY_PLAN_TEAM_MONTHLY: RZP.monthly,
            RAZORPAY_PLAN_TEAM_YEARLY: RZP.yearly,
            RAZORPAY_API_URL: rzp.url,
          }),
      SALES_NOTIFY_EMAIL: 'sales@tokenguard.test',
      ...options.env,
    },
    accounts: (s) => {
      accounts = new MemoryAccountsStore(s);
      return { identity, store: accounts };
    },
    extra: (s) => {
      if (!accounts) throw new Error('accounts store was not built');
      billing = new MemoryBillingStore(s, accounts);
      return {
        billing: { store: billing },
        mailer,
        resolveTxt: async (name: string) => {
          const records = txt.get(name);
          if (!records) throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
          return records;
        },
      };
    },
  });
  if (!accounts || !billing) throw new Error('accounts store was not built');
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
  const webhook: AccountsGateway['webhook'] = (e) =>
    request(gw.app)
      .post('/api/billing/razorpay/webhook')
      .set('content-type', 'application/json')
      .set('x-razorpay-signature', e.signature)
      .set('x-razorpay-event-id', e.eventId)
      .send(e.body);
  razorpay.deliverHook = async (e) => {
    const res = await webhook(e);
    if (res.status !== 200) throw new Error(`webhook answered ${res.status}: ${JSON.stringify(res.body)}`);
  };
  return { ...gw, identity, accounts, billing, razorpay, mailer, txt, webhook, close: rzp.close, advance: (ms) => (offset += ms), login, browser };
}
