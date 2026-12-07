/**
 * Web-app API (Phase 8), behind Firebase sessions:
 *   /api/auth/*   session create / logout (rate limited per IP)
 *   /api/app/*    the signed-in user's account and organizations
 *   /api/super/*  platform operators (Firebase custom claim superAdmin, checked live)
 *
 * Organization scoping: every /api/app/orgs/:orgId route loads the caller's Membership on every
 * request. Not a member (or the org was deleted) → 404, never 403, so ids of other orgs reveal
 * nothing. Nested ids (keys, members, invites) are looked up inside that org only → 404.
 * A member without the needed role → 403 (they already know the org exists).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import { budgetMonth, monthRange, type BudgetStore } from '../accounting/budget.js';
import { microsToUsd } from '../accounting/pricing.js';
import type { RateLimiter } from '../accounting/rateLimiter.js';
import { decodeLogCursor, encodeLogCursor, ERROR_STATUSES, MAX_LOG_PAGE, MAX_RANGE_MS, pickBucketSeconds, type StatsSource } from '../accounting/stats.js';
import type { UsageStatus } from '../accounting/usageEvent.js';
import { auditSink } from '../accounts/audit.js';
import { effectivePlan, retentionDaysOf } from '../billing/plans.js';
import { IdentityError, type Identity, type IdentityClaims } from '../accounts/identity.js';
import {
  clearSessionCookies,
  csrfProtection,
  getAccount,
  parseCookies,
  RECENT_SIGN_IN_SECONDS,
  requireSession,
  SESSION_COOKIE,
  SESSION_MS,
  sessionErrors,
  setSessionCookies,
} from '../accounts/session.js';
import { AccountsError, atLeast, ROLES, type AccountsStore, type AuditEntry, type Invite, type OrgMembership, type Role, type User } from '../accounts/store.js';
import type { KeyCache } from '../auth/keyCache.js';
import type { CacheService } from '../cache/cacheService.js';
import { generateApiKey } from '../crypto/apiKeys.js';
import { credentialContext, type SecretBox } from '../crypto/secretBox.js';
import type { SpendSource } from '../db/clickhouse.js';
import { PROVIDERS, type ApiKeyRecord, type ProviderName, type Store, type Tenant } from '../db/store.js';
import { ApiError, errors } from '../errors.js';
import type { Logger } from '../logger.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { checkProviderKey } from '../providers/keyCheck.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { createKeyBody, keyJson, keyLimitsBody, modelJson, parse, priceJson, usd, type Catalog } from './admin.js';
import { inspectChat } from './chat.js';

/** Sends invitation emails. Without one, the inviter gets the link to share. */
export interface InviteMailer {
  send(message: { to: string; orgName: string; role: Role; link: string; invitedBy: string }): Promise<void>;
}

export interface AccountsDeps {
  identity: Identity;
  accounts: AccountsStore;
  store: Store;
  keyCache: KeyCache;
  secretBox: SecretBox;
  registry: ProviderRegistry;
  rateLimiter: RateLimiter;
  budgets: BudgetStore;
  spend: SpendSource | null;
  stats: StatsSource | null;
  cache: CacheService;
  logger: Logger;
  webOrigins: string[];
  authRatePerMinute: number;
  invitesPerHour: number;
  mailer?: InviteMailer | null;
  /** The chat completion handler (routes/chat.ts), run by the playground. */
  chat: RequestHandler;
  /** Models, prices and platform stats (routes/admin.ts), for the super-admin pages. */
  catalog: Catalog;
  /** Whether model "auto" (cost-aware routing) is configured. */
  routingConfigured: boolean;
  /** Feature routes (billing, custom PII, SSO, contact) registered with the same guards. */
  extensions?: ((kit: AccountsKit) => void)[];
  /**
   * Runs before a sign-in creates or updates the user. Throw an ApiError to refuse it. SSO uses
   * it: an SSO provider may only sign in emails of a domain its own org verified. Without it,
   * sign-ins through SSO providers (oidc.* / saml.*) are refused.
   */
  checkSignIn?: (claims: IdentityClaims) => Promise<void>;
  /** Runs after a session is created (SSO joins an org here). Failures are logged, not thrown. */
  afterSignIn?: (input: { user: User; signInProvider: string | null }) => Promise<void>;
  now?: () => number;
}

/** What feature modules get to add routes behind the accounts guards. */
export interface AccountsKit {
  /** No session, no CSRF (webhooks, public reads). Add your own checks. */
  pub: Router;
  /** /api/auth/*: per-IP limit and CSRF Origin check, no session. */
  auth: Router;
  /** /api/app/*: CSRF + session. Under `orgPath`, the membership is loaded (404 for non-members). */
  app: Router;
  /** /api/super/*: CSRF + session + live super-admin check. */
  sup: Router;
  orgPath: string;
  org: (req: Request) => OrgMembership;
  need: (req: Request, role: Role) => void;
  /** Audit as the signed-in user (never fails the request). */
  audit: (req: Request, entry: Omit<AuditEntry, 'actor' | 'ip'>) => Promise<void>;
  /** Fixed-window limit; fails open if Redis is down. */
  limit: (bucket: string, perWindow: number, windowMs: number) => Promise<void>;
  requireVerified: (req: Request) => Promise<void>;
  csrf: RequestHandler;
  now: () => number;
}

export const INVITE_TTL_MS = 7 * 24 * 3600_000;
/** Customers bring their own keys for real providers only. */
const CUSTOMER_PROVIDERS = PROVIDERS.filter((p) => p !== 'mock');

/** Identity Platform OIDC / SAML providers (SSO), as opposed to password, Google, GitHub. */
export const isSsoProvider = (provider: string | null): boolean => provider !== null && /^(oidc|saml)\./.test(provider);

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const apiErrors = {
  orgNotFound: () => errors.notFound('Organization not found.', 'org_not_found'),
  notFound: (what: string) => errors.notFound(`${what[0]?.toUpperCase()}${what.slice(1)} not found.`, `${what.replace(/ /g, '_')}_not_found`),
  forbidden: (needed: Role) => new ApiError(403, `This action needs the ${needed.toLowerCase()} role.`, 'permission_error', 'insufficient_role'),
  unverified: () => new ApiError(403, 'Verify your email address first.', 'permission_error', 'email_not_verified'),
  superOnly: () => errors.notFound('Not found.', 'not_found'),
};

const ACCOUNTS_STATUS: Record<AccountsError['code'], (e: AccountsError) => ApiError> = {
  email_in_use: (e) => new ApiError(409, `${e.message} Sign in with the method you used first; you can link others from your profile.`, 'invalid_request_error', 'email_in_use'),
  last_owner: (e) => new ApiError(409, `${e.message} Make someone else an owner first.`, 'invalid_request_error', 'last_owner'),
  not_member: () => errors.notFound('Member not found.', 'member_not_found'),
  already_member: (e) => new ApiError(409, e.message, 'invalid_request_error', 'already_member'),
  invite_invalid: (e) => new ApiError(410, e.message, 'invalid_request_error', 'invite_invalid'),
  invite_email_mismatch: (e) => new ApiError(403, e.message, 'permission_error', 'invite_email_mismatch'),
  owner_required: () => apiErrors.forbidden('OWNER'),
  org_deleted: () => apiErrors.orgNotFound(),
  member_limit: (e) => new ApiError(403, e.message, 'permission_error', 'member_limit'),
  detector_limit: (e) => new ApiError(409, e.message, 'invalid_request_error', 'detector_limit'),
  detector_name_taken: (e) => new ApiError(409, e.message, 'invalid_request_error', 'detector_name_taken', 'name'),
  domain_taken: (e) => new ApiError(409, e.message, 'invalid_request_error', 'domain_taken', 'domain'),
};

/** Runs an AccountsStore call, mapping its refusals to API errors. */
export async function store<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof AccountsError) throw ACCOUNTS_STATUS[err.code](err);
    throw err;
  }
}

// ------------------------------------------------------------------ JSON shapes (snake_case)

const userJson = (u: User) => ({ id: u.id, email: u.email, name: u.name, email_verified: u.emailVerified, created_at: u.createdAt.toISOString() });
const orgJson = (t: Tenant) => ({
  id: t.id,
  name: t.name,
  status: t.status,
  monthly_budget_usd: t.monthlyBudgetUsd,
  plan: effectivePlan(t),
  billing_plan: t.billingPlan,
  plan_override: t.planOverride,
  created_at: t.createdAt.toISOString(),
});
const orgMembershipJson = (m: OrgMembership) => ({ ...orgJson(m.org), role: m.role });
const inviteJson = (i: Invite) => ({
  id: i.id,
  email: i.email,
  role: i.role,
  expires_at: i.expiresAt.toISOString(),
  invited_by: i.invitedById,
  created_at: i.createdAt.toISOString(),
});

// ------------------------------------------------------------------ request bodies

const sessionBody = z.object({ id_token: z.string().min(20).max(8192) });
const orgName = z.string().trim().min(1).max(100);
const createOrgBody = z.object({ name: orgName });
const orgPatchBody = z
  .object({ name: orgName.optional(), monthly_budget_usd: usd.nullable().optional() })
  .refine((b) => b.name !== undefined || b.monthly_budget_usd !== undefined, 'set name or monthly_budget_usd');
const deleteOrgBody = z.object({ confirm_name: z.string() });
const roleBody = z.object({ role: z.enum(ROLES) });
const transferBody = z.object({ user_id: z.string().min(1).max(64) });
const inviteBody = z.object({ email: z.email().max(254).transform((e) => e.toLowerCase()), role: z.enum(ROLES).default('MEMBER') });
const acceptBody = z.object({ token: z.string().min(20).max(200) });
const profileBody = z.object({ name: z.string().trim().min(1).max(100).nullable() });
const deleteAccountBody = z.object({ confirm: z.literal('DELETE') });
const providerKeyBody = z.object({ api_key: z.string().trim().min(8).max(4096) });
const statsQuery = z.object({ range: z.enum(['24h', '7d', '30d']).default('24h') });
const RANGES: Record<'24h' | '7d' | '30d', number> = { '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000, '30d': 30 * 24 * 3600_000 };

/** Status filters of the usage logs page, as groups of usage statuses. */
const USAGE_STATUS_FILTERS: Record<'ok' | 'errors' | 'rejected' | 'cancelled', UsageStatus[]> = {
  ok: ['ok'],
  errors: [...ERROR_STATUSES],
  rejected: ['rejected'],
  cancelled: ['client_cancelled'],
};
const shortText = z.string().trim().min(1).max(200);
const usageQuery = z.object({
  range: z.enum(['24h', '7d', '30d']).default('24h'),
  status: z.enum(['ok', 'errors', 'rejected', 'cancelled']).optional(),
  model: shortText.optional(),
  provider: shortText.optional(),
  key_id: shortText.optional(),
  cache: z.enum(['hit-exact', 'hit-semantic', 'miss', 'bypass', 'none']).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LOG_PAGE).default(50),
});

// ------------------------------------------------------------------ helpers

export function accountsRouters(deps: AccountsDeps): Router[] {
  const now = () => (deps.now ?? Date.now)();
  const csrf = csrfProtection(deps.webOrigins);
  const session = requireSession({ identity: deps.identity, accounts: deps.accounts, logger: deps.logger });

  const sink = auditSink(deps.accounts, deps.logger);
  const audit = async (req: Request, entry: Omit<AuditEntry, 'actor' | 'ip'>) => {
    const { user } = getAccount(req);
    await sink({ ...entry, actor: { type: 'user', userId: user.id }, ip: req.ip ?? null });
  };

  /** Fixed-window limit through the Redis limiter; fails open (logged) if Redis is down. */
  const limit = async (bucket: string, perWindow: number, windowMs: number) => {
    try {
      const decision = await deps.rateLimiter.acquire(bucket, randomUUID(), 0, { rpm: perWindow, tpm: Number.MAX_SAFE_INTEGER, windowMs });
      if (!decision.allowed) {
        const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
        throw new ApiError(429, 'Too many requests. Try again later.', 'rate_limit_error', 'rate_limited', null, { 'retry-after': String(seconds) });
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      deps.logger.warn({ error: err instanceof Error ? err.message : String(err), bucket: bucket.split(':')[0] }, 'auth rate limiter unavailable; allowing request');
    }
  };
  const ipLimit: RequestHandler = (req, _res, next) => {
    limit(`auth:ip:${req.ip ?? 'unknown'}`, deps.authRatePerMinute, 60_000).then(() => next(), next);
  };

  /** Email verification is read live from Firebase: the session's copy is frozen at sign-in. */
  const requireVerified = async (req: Request) => {
    const { user } = getAccount(req);
    if (user.emailVerified) return;
    let live;
    try {
      live = await deps.identity.getUser(user.firebaseUid);
    } catch {
      throw sessionErrors.unavailable();
    }
    if (!live?.emailVerified) throw apiErrors.unverified();
    await deps.accounts.setEmailVerified(user.id, true);
  };

  // Membership of the :orgId in the path, loaded on every request.
  const memberships = new WeakMap<Request, OrgMembership>();
  const loadOrg: RequestHandler = (req, _res, next) => {
    (async () => {
      const { user } = getAccount(req);
      const m = await deps.accounts.getMembership(user.id, req.params.orgId ?? '');
      if (!m) throw apiErrors.orgNotFound();
      memberships.set(req, m);
    })().then(() => next(), next);
  };
  const org = (req: Request): OrgMembership => {
    const m = memberships.get(req);
    if (!m) throw new Error('loadOrg must run first');
    return m;
  };
  const need = (req: Request, role: Role) => {
    if (!atLeast(org(req).role, role)) throw apiErrors.forbidden(role);
  };
  const orgKey = async (req: Request): Promise<ApiKeyRecord> => {
    const key = (await deps.store.listApiKeys(org(req).tenantId)).find((k) => k.id === req.params.keyId);
    if (!key) throw apiErrors.notFound('API key');
    return key;
  };

  /** This month's spend of a key or an org: the live counter, else recorded usage, else null. */
  const monthSpend = async (kind: 'key' | 'tenant', id: string) => {
    const month = budgetMonth(now());
    try {
      const counter = await deps.budgets.get(month, { kind, id });
      if (counter !== null) return microsToUsd(counter);
      if (deps.spend) {
        const { start, end } = monthRange(month);
        return microsToUsd(await deps.spend.spendMicros(kind, id, start, end));
      }
    } catch {
      // spend unavailable: report null rather than a wrong number
    }
    return null;
  };

  /** Deletes an org: revoke keys (and their cache entries), purge its cache, audit. */
  const deleteOrgNow = async (req: Request, tenantId: string) => {
    const { revokedKeyHashes } = await store(deps.accounts.deleteOrg(tenantId));
    await Promise.allSettled([deps.keyCache.invalidateTenant(tenantId), deps.cache.purge(tenantId)]);
    await audit(req, { tenantId, action: 'org.delete', targetType: 'org', targetId: tenantId, metadata: { revoked_keys: revokedKeyHashes.length } });
  };

  // ================================================================ /api/auth
  const auth = Router();
  auth.use('/api/auth', ipLimit, csrf);

  auth.post(
    '/api/auth/session',
    asyncHandler(async (req, res) => {
      const body = parse(sessionBody, req.body);
      let claims;
      try {
        claims = await deps.identity.verifyIdToken(body.id_token);
      } catch (err) {
        if (err instanceof IdentityError && err.reason === 'unavailable') throw sessionErrors.unavailable();
        if (err instanceof IdentityError && err.reason === 'disabled') throw sessionErrors.disabled();
        throw new ApiError(401, 'The sign-in token is invalid or expired.', 'authentication_error', 'invalid_id_token');
      }
      // Only a fresh sign-in may start a 5-day session (a stolen, refreshed token may not).
      if (now() / 1000 - claims.authTime > RECENT_SIGN_IN_SECONDS) {
        throw new ApiError(401, 'Sign in again to continue.', 'authentication_error', 'recent_sign_in_required');
      }
      if (!claims.email) throw errors.badRequest('Your sign-in provider did not share an email address. Use another sign-in method.', 'email_required');
      if (deps.checkSignIn) await deps.checkSignIn(claims);
      else if (isSsoProvider(claims.signInProvider)) throw new ApiError(403, 'Single sign-on is not enabled.', 'permission_error', 'sso_not_enabled');
      const user = await store(deps.accounts.upsertUser({ firebaseUid: claims.uid, email: claims.email, name: claims.name, emailVerified: claims.emailVerified }));
      if (user.disabledAt) throw sessionErrors.disabled();
      let cookie;
      try {
        cookie = await deps.identity.createSessionCookie(body.id_token, SESSION_MS);
      } catch (err) {
        if (err instanceof IdentityError && err.reason === 'unavailable') throw sessionErrors.unavailable();
        throw new ApiError(401, 'The sign-in token is invalid or expired.', 'authentication_error', 'invalid_id_token');
      }
      if (deps.afterSignIn) {
        await deps.afterSignIn({ user, signInProvider: claims.signInProvider }).catch((err: unknown) => {
          deps.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'post sign-in step failed');
        });
      }
      const csrfToken = setSessionCookies(res, cookie);
      res.json({ user: userJson(user), csrf_token: csrfToken, orgs: (await deps.accounts.listOrgs(user.id)).map(orgMembershipJson) });
    }),
  );

  auth.post(
    '/api/auth/logout',
    asyncHandler(async (req, res) => {
      const cookie = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
      if (cookie) {
        try {
          const claims = await deps.identity.verifySessionCookie(cookie);
          await deps.identity.revokeRefreshTokens(claims.uid);
        } catch {
          // Already invalid: clearing the cookie is all that is left to do.
        }
      }
      clearSessionCookies(res);
      res.status(204).end();
    }),
  );

  // ================================================================ /api/app
  const app = Router();
  app.use('/api/app', csrf, session);

  app.get(
    '/api/app/me',
    asyncHandler(async (req, res) => {
      const { user } = getAccount(req);
      let superAdmin = false;
      // Read live: the super-admin claim, and a verification that happened after sign-in (the
      // verify-email page polls this after the user clicks the link).
      try {
        const live = await deps.identity.getUser(user.firebaseUid);
        superAdmin = live?.superAdmin === true;
        if (live?.emailVerified && !user.emailVerified) {
          await deps.accounts.setEmailVerified(user.id, true);
          user.emailVerified = true;
        }
      } catch {
        // identity unavailable: show what Postgres has
      }
      res.json({ user: userJson(user), super_admin: superAdmin, orgs: (await deps.accounts.listOrgs(user.id)).map(orgMembershipJson) });
    }),
  );

  app.patch(
    '/api/app/me',
    asyncHandler(async (req, res) => {
      const body = parse(profileBody, req.body);
      const user = await deps.accounts.updateUserName(getAccount(req).user.id, body.name);
      if (!user) throw sessionErrors.invalid();
      res.json({ user: userJson(user) });
    }),
  );

  app.delete(
    '/api/app/me',
    asyncHandler(async (req, res) => {
      parse(deleteAccountBody, req.body);
      const { user } = getAccount(req);
      const plan = await deps.accounts.planAccountDeletion(user.id);
      if (plan.blockedBy.length > 0) {
        throw new ApiError(409, 'You are the last owner of an organization that has other members. Transfer ownership or remove them first.', 'invalid_request_error', 'last_owner', 'org_ids');
      }
      for (const tenantId of plan.deleteOrgs) await deleteOrgNow(req, tenantId);
      await store(deps.accounts.softDeleteUser(user.id));
      await audit(req, { tenantId: null, action: 'account.delete', targetType: 'user', targetId: user.id, metadata: { orgs_deleted: plan.deleteOrgs.length, orgs_left: plan.leaveOrgs.length } });
      try {
        await deps.identity.revokeRefreshTokens(user.firebaseUid);
        await deps.identity.deleteUser(user.firebaseUid);
      } catch (err) {
        // The account is already deleted here; a leftover Firebase user cannot get back in
        // (no active User row for that uid), and a retry of the sign-in recreates nothing.
        deps.logger.error({ error: err instanceof Error ? err.message : String(err) }, 'firebase user deletion failed after account deletion');
      }
      clearSessionCookies(res);
      res.status(204).end();
    }),
  );

  app.post(
    '/api/app/orgs',
    asyncHandler(async (req, res) => {
      const body = parse(createOrgBody, req.body);
      const { user } = getAccount(req);
      const created = await deps.accounts.createOrg(user.id, body.name);
      await audit(req, { tenantId: created.tenantId, action: 'org.create', targetType: 'org', targetId: created.tenantId });
      res.status(201).json(orgMembershipJson(created));
    }),
  );

  app.post(
    '/api/app/invites/accept',
    asyncHandler(async (req, res) => {
      const body = parse(acceptBody, req.body);
      await requireVerified(req);
      const { user } = getAccount(req);
      // The verified flag may have just been refreshed; use the stored row.
      const fresh = (await deps.accounts.getUser(user.id)) ?? user;
      const result = await store(deps.accounts.acceptInvite(hashToken(body.token), fresh, new Date(now())));
      await sink({ actor: { type: 'user', userId: user.id }, ip: req.ip ?? null, tenantId: result.membership.tenantId, action: 'invite.accept', targetType: 'invite', targetId: result.invite.id, metadata: { role: result.membership.role } });
      const m = await deps.accounts.getMembership(user.id, result.membership.tenantId);
      res.json(m ? orgMembershipJson(m) : { id: result.membership.tenantId, role: result.membership.role });
    }),
  );

  // ---------------------------------------------------------------- org-scoped
  const o = '/api/app/orgs/:orgId';
  app.use(o, loadOrg);

  app.get(
    o,
    asyncHandler(async (req, res) => {
      res.json(orgMembershipJson(org(req)));
    }),
  );

  app.patch(
    o,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const body = parse(orgPatchBody, req.body);
      const { tenantId } = org(req);
      let tenant: Tenant | null = org(req).org;
      if (body.name !== undefined) tenant = await deps.store.renameTenant(tenantId, body.name);
      if (body.monthly_budget_usd !== undefined) {
        tenant = await deps.store.updateTenantSettings(tenantId, { monthlyBudgetUsd: body.monthly_budget_usd });
        await deps.keyCache.invalidateTenant(tenantId).catch(() => undefined);
        await audit(req, { tenantId, action: 'org.budget_change', targetType: 'org', targetId: tenantId, metadata: { monthly_budget_usd: body.monthly_budget_usd } });
      }
      if (body.name !== undefined) await audit(req, { tenantId, action: 'org.rename', targetType: 'org', targetId: tenantId });
      if (!tenant) throw apiErrors.orgNotFound();
      res.json({ ...orgJson(tenant), role: org(req).role });
    }),
  );

  app.delete(
    o,
    asyncHandler(async (req, res) => {
      need(req, 'OWNER');
      const body = parse(deleteOrgBody, req.body);
      if (body.confirm_name !== org(req).org.name) throw errors.badRequest('Type the organization name exactly to confirm.', 'confirmation_mismatch', 'confirm_name');
      await deleteOrgNow(req, org(req).tenantId);
      res.status(204).end();
    }),
  );

  // Members
  app.get(
    `${o}/members`,
    asyncHandler(async (req, res) => {
      const members = await deps.accounts.listMembers(org(req).tenantId);
      res.json({
        object: 'list',
        data: members.map((m) => ({ user_id: m.userId, email: m.user.email, name: m.user.name, role: m.role, joined_at: m.createdAt.toISOString() })),
      });
    }),
  );

  app.patch(
    `${o}/members/:userId`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const body = parse(roleBody, req.body);
      const { tenantId } = org(req);
      const target = (await deps.accounts.listMembers(tenantId)).find((m) => m.userId === req.params.userId);
      if (!target) throw apiErrors.notFound('member');
      // Granting or taking away OWNER is for owners only.
      if ((body.role === 'OWNER' || target.role === 'OWNER') && org(req).role !== 'OWNER') throw apiErrors.forbidden('OWNER');
      const updated = await store(deps.accounts.setRole(tenantId, target.userId, body.role));
      await audit(req, { tenantId, action: 'member.role_change', targetType: 'user', targetId: target.userId, metadata: { from: target.role, to: body.role } });
      res.json({ user_id: updated.userId, role: updated.role });
    }),
  );

  app.delete(
    `${o}/members/:userId`,
    asyncHandler(async (req, res) => {
      const { tenantId } = org(req);
      const self = req.params.userId === getAccount(req).user.id;
      const target = (await deps.accounts.listMembers(tenantId)).find((m) => m.userId === req.params.userId);
      if (!target) throw apiErrors.notFound('member');
      if (!self) {
        need(req, 'ADMIN');
        if (target.role === 'OWNER') need(req, 'OWNER');
      }
      await store(deps.accounts.removeMember(tenantId, target.userId));
      await audit(req, { tenantId, action: self ? 'member.leave' : 'member.remove', targetType: 'user', targetId: target.userId, metadata: { role: target.role } });
      res.status(204).end();
    }),
  );

  app.post(
    `${o}/transfer-ownership`,
    asyncHandler(async (req, res) => {
      need(req, 'OWNER');
      const body = parse(transferBody, req.body);
      const { tenantId } = org(req);
      const target = (await deps.accounts.listMembers(tenantId)).find((m) => m.userId === body.user_id);
      if (!target) throw apiErrors.notFound('member');
      await store(deps.accounts.transferOwnership(tenantId, getAccount(req).user.id, target.userId));
      await audit(req, { tenantId, action: 'org.transfer_ownership', targetType: 'user', targetId: target.userId });
      res.status(204).end();
    }),
  );

  // Invites
  app.get(
    `${o}/invites`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      res.json({ object: 'list', data: (await deps.accounts.listPendingInvites(org(req).tenantId, new Date(now()))).map(inviteJson) });
    }),
  );

  app.post(
    `${o}/invites`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const body = parse(inviteBody, req.body);
      if (body.role === 'OWNER') need(req, 'OWNER');
      await requireVerified(req);
      const { user } = getAccount(req);
      const { tenantId } = org(req);
      await limit(`invite:user:${user.id}`, deps.invitesPerHour, 3600_000);
      await limit(`invite:org:${tenantId}`, deps.invitesPerHour, 3600_000);
      if ((await deps.accounts.listMembers(tenantId)).some((m) => m.user.email.toLowerCase() === body.email)) {
        throw new ApiError(409, 'This person is already a member.', 'invalid_request_error', 'already_member', 'email');
      }
      const token = randomBytes(32).toString('base64url');
      const invite = await store(deps.accounts.createInvite({ tenantId, email: body.email, role: body.role, tokenHash: hashToken(token), expiresAt: new Date(now() + INVITE_TTL_MS), invitedById: user.id }));
      // The token travels in the fragment, so it never reaches server logs or Referer headers.
      const link = `${deps.webOrigins[0] ?? ''}/invite#token=${token}`;
      let emailed = false;
      if (deps.mailer) {
        try {
          await deps.mailer.send({ to: body.email, orgName: org(req).org.name, role: body.role, link, invitedBy: user.email });
          emailed = true;
        } catch (err) {
          deps.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'invite email failed; the link is returned to the inviter');
        }
      }
      await audit(req, { tenantId, action: 'invite.create', targetType: 'invite', targetId: invite.id, metadata: { role: body.role } });
      res.status(201).json({ ...inviteJson(invite), invite_url: link, emailed });
    }),
  );

  app.delete(
    `${o}/invites/:inviteId`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const { tenantId } = org(req);
      if (!(await deps.accounts.revokeInvite(tenantId, req.params.inviteId ?? ''))) throw apiErrors.notFound('invite');
      await audit(req, { tenantId, action: 'invite.revoke', targetType: 'invite', targetId: req.params.inviteId ?? '' });
      res.status(204).end();
    }),
  );

  // API keys
  app.get(
    `${o}/keys`,
    asyncHandler(async (req, res) => {
      const keys = await deps.store.listApiKeys(org(req).tenantId);
      const data = await Promise.all(keys.map(async (k) => ({ ...keyJson(k), created_by: k.createdByUserId, spent_usd_this_month: await monthSpend('key', k.id) })));
      res.json({ object: 'list', data });
    }),
  );

  app.post(
    `${o}/keys`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const body = parse(createKeyBody, req.body);
      await requireVerified(req);
      const { tenantId } = org(req);
      const generated = generateApiKey();
      const record = await deps.store.createApiKey({
        tenantId,
        name: body.name,
        prefix: generated.prefix,
        keyHash: generated.hash,
        allowedModels: body.allowed_models,
        expiresAt: body.expires_at ? new Date(body.expires_at) : null,
        rpmLimit: body.rpm_limit,
        tpmLimit: body.tpm_limit,
        monthlyBudgetUsd: body.monthly_budget_usd,
        createdByUserId: getAccount(req).user.id,
      });
      await audit(req, { tenantId, action: 'key.create', targetType: 'api_key', targetId: record.id, metadata: { prefix: record.prefix } });
      // The only time the plaintext key is returned.
      res.status(201).json({ ...keyJson(record), created_by: record.createdByUserId, key: generated.plaintext });
    }),
  );

  app.patch(
    `${o}/keys/:keyId`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const body = parse(keyLimitsBody, req.body);
      const key = await orgKey(req);
      const patch = {
        ...(body.rpm_limit !== undefined ? { rpmLimit: body.rpm_limit } : {}),
        ...(body.tpm_limit !== undefined ? { tpmLimit: body.tpm_limit } : {}),
        ...(body.monthly_budget_usd !== undefined ? { monthlyBudgetUsd: body.monthly_budget_usd } : {}),
      };
      const updated = await deps.store.updateApiKeyLimits(key.id, patch);
      if (!updated) throw apiErrors.notFound('API key');
      await deps.keyCache.invalidateKey(key.keyHash, key.tenantId).catch(() => undefined);
      await audit(req, {
        tenantId: key.tenantId,
        action: body.monthly_budget_usd !== undefined ? 'key.budget_change' : 'key.limits_change',
        targetType: 'api_key',
        targetId: key.id,
        metadata: { rpm_limit: updated.rpmLimit, tpm_limit: updated.tpmLimit, monthly_budget_usd: updated.monthlyBudgetUsd },
      });
      res.json({ ...keyJson(updated), created_by: updated.createdByUserId });
    }),
  );

  app.post(
    `${o}/keys/:keyId/revoke`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const key = await orgKey(req);
      const revoked = await deps.store.revokeApiKey(key.id);
      if (!revoked) throw apiErrors.notFound('API key');
      await deps.keyCache.invalidateKey(key.keyHash, key.tenantId).catch(() => undefined);
      await audit(req, { tenantId: key.tenantId, action: 'key.revoke', targetType: 'api_key', targetId: key.id, metadata: { prefix: key.prefix } });
      res.json({ ...keyJson(revoked), created_by: revoked.createdByUserId });
    }),
  );

  // Provider keys (bring your own key): shown masked, never in full.
  const providerOf = (req: Request) => {
    const p = req.params.provider ?? '';
    if (!(CUSTOMER_PROVIDERS as readonly string[]).includes(p)) throw apiErrors.notFound('provider');
    return p;
  };
  app.get(
    `${o}/provider-keys`,
    asyncHandler(async (req, res) => {
      const { tenantId } = org(req);
      const mine = (await deps.store.listProviderCredentials()).filter((c) => c.tenantId === tenantId);
      res.json({
        object: 'list',
        data: CUSTOMER_PROVIDERS.map((provider) => {
          const c = mine.find((x) => x.provider === provider);
          let masked: string | null = null;
          if (c) {
            try {
              const plain = deps.secretBox.open(c, credentialContext(provider, tenantId));
              masked = `${plain.slice(0, 3)}…${plain.slice(-4)}`;
            } catch {
              masked = '(unreadable)';
            }
          }
          return { provider, configured: c !== undefined, masked_key: masked };
        }),
      });
    }),
  );

  app.put(
    `${o}/provider-keys/:provider`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const provider = providerOf(req);
      const body = parse(providerKeyBody, req.body);
      await requireVerified(req);
      const { tenantId } = org(req);
      await deps.store.upsertProviderCredential({ provider, tenantId, ...deps.secretBox.seal(body.api_key, credentialContext(provider, tenantId)) });
      deps.registry.invalidate();
      await audit(req, { tenantId, action: 'provider_key.set', targetType: 'provider', targetId: provider });
      res.status(204).end();
    }),
  );

  app.delete(
    `${o}/provider-keys/:provider`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const provider = providerOf(req);
      const { tenantId } = org(req);
      if (!(await deps.store.deleteProviderCredential(provider, tenantId))) throw apiErrors.notFound('provider key');
      deps.registry.invalidate();
      await audit(req, { tenantId, action: 'provider_key.remove', targetType: 'provider', targetId: provider });
      res.status(204).end();
    }),
  );

  // One read-only call with the stored key, so admins can see that it works.
  app.post(
    `${o}/provider-keys/:provider/test`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const provider = providerOf(req) as ProviderName;
      const { tenantId } = org(req);
      const credential = (await deps.store.listProviderCredentials()).find((c) => c.tenantId === tenantId && c.provider === provider);
      if (!credential) throw apiErrors.notFound('provider key');
      const baseUrl = deps.registry.baseUrlOf(provider);
      if (!baseUrl) throw apiErrors.notFound('provider');
      await limit(`keytest:${tenantId}`, 10, 60_000);
      let apiKey: string;
      try {
        apiKey = deps.secretBox.open(credential, credentialContext(provider, tenantId));
      } catch {
        throw new ApiError(500, 'The stored key could not be read. Save it again.', 'server_error', 'provider_credential_invalid');
      }
      const result = await checkProviderKey(provider, baseUrl, apiKey);
      res.json({ provider, status: result.status, http_status: result.httpStatus, latency_ms: result.latencyMs });
    }),
  );

  // Usage logs: usage events only (ids, counts, costs), never prompts or answers.
  app.get(
    `${o}/usage`,
    asyncHandler(async (req, res) => {
      const q = parse(usageQuery, req.query);
      if (!deps.stats) throw errors.unavailable('Usage logs are unavailable. Please retry.', 'stats_unavailable');
      const before = q.cursor ? decodeLogCursor(q.cursor) : null;
      if (q.cursor && !before) throw errors.badRequest('Invalid cursor.', 'invalid_request', 'cursor');
      const to = now();
      // Never show more than the plan keeps (older events may be waiting for the retention job).
      const retentionMs = retentionDaysOf(org(req).org, to) * 24 * 3600_000;
      let page;
      try {
        page = await deps.stats.logs({
          tenantId: org(req).tenantId,
          from: to - Math.min(RANGES[q.range], retentionMs),
          to,
          statuses: q.status ? USAGE_STATUS_FILTERS[q.status] : [],
          model: q.model ?? null,
          provider: q.provider ?? null,
          keyId: q.key_id ?? null,
          cacheStatus: q.cache ?? null,
          before,
          limit: q.limit,
        });
      } catch {
        throw errors.unavailable('Usage logs are unavailable. Please retry.', 'stats_unavailable');
      }
      res.set('cache-control', 'no-store').json({
        object: 'list',
        data: page.rows.map(({ tenant_id: _tenant, ...row }) => row),
        next_cursor: page.next ? encodeLogCursor(page.next) : null,
        retention_days: retentionDaysOf(org(req).org, to),
      });
    }),
  );

  // Usage numbers for the overview page.
  app.get(
    `${o}/stats`,
    asyncHandler(async (req, res) => {
      const q = parse(statsQuery, req.query);
      if (!deps.stats) throw errors.unavailable('Usage statistics are unavailable. Please retry.', 'stats_unavailable');
      const to = now();
      const from = to - Math.min(RANGES[q.range], MAX_RANGE_MS, retentionDaysOf(org(req).org, to) * 24 * 3600_000);
      const bucketSeconds = pickBucketSeconds(to - from);
      let stats;
      try {
        stats = await deps.stats.stats({ from, to, tenantId: org(req).tenantId, bucketSeconds });
      } catch {
        throw errors.unavailable('Usage statistics are unavailable. Please retry.', 'stats_unavailable');
      }
      const budget = { month: budgetMonth(to), spent_usd: await monthSpend('tenant', org(req).tenantId), monthly_budget_usd: org(req).org.monthlyBudgetUsd };
      res.set('cache-control', 'no-store').json({ range: q.range, from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucket_seconds: bucketSeconds, retention_days: retentionDaysOf(org(req).org, to), budget, ...stats });
    }),
  );

  // Models the org can call (the playground's model picker).
  app.get(
    `${o}/models`,
    asyncHandler(async (_req, res) => {
      const models = (await deps.registry.listModels()).map((m) => ({ id: m.id, providers: [...new Set(m.routes.map((r) => r.provider))] }));
      res.json({ object: 'list', data: [...(deps.routingConfigured ? [{ id: 'auto', providers: [] as string[] }] : []), ...models.sort((a, b) => a.id.localeCompare(b.id))] });
    }),
  );

  /**
   * Playground: the normal chat handler, authorized by the session and the org instead of an API
   * key. Usage is recorded under the key id `playground:<userId>` (per-user rate limits; the org
   * budget applies). It always streams and ends with a `tokenguard` event for the side panel.
   */
  app.post(`${o}/playground/chat`, (req, _res, next) => {
    const m = org(req);
    if (m.org.status !== 'active') return next(new ApiError(403, 'This organization is disabled.', 'permission_error', 'account_disabled'));
    const body = typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
    req.body = { ...body, stream: true, stream_options: { include_usage: true } };
    req.auth = {
      keyId: `playground:${getAccount(req).user.id}`,
      tenantId: m.tenantId,
      keyPrefix: 'playground',
      allowedModels: [],
      rpmLimit: null,
      tpmLimit: null,
      keyBudgetUsd: null,
      tenantBudgetUsd: m.org.monthlyBudgetUsd,
      tenantCacheThreshold: m.org.cacheSimilarityThreshold,
      tenantPiiEnabled: m.org.piiEnabled,
      tenantPiiDetectors: m.org.piiDetectors,
      tenantPlan: effectivePlan(m.org),
    };
    inspectChat(req);
    next();
  }, deps.chat);

  app.get(
    `${o}/audit`,
    asyncHandler(async (req, res) => {
      need(req, 'ADMIN');
      const rows = await deps.accounts.listAudit(org(req).tenantId, 200);
      res.json({
        object: 'list',
        data: rows.map((r) => ({
          id: r.id,
          action: r.action,
          actor_type: r.actorType,
          actor_user_id: r.actorUserId,
          target_type: r.targetType ?? null,
          target_id: r.targetId ?? null,
          metadata: r.metadata ?? {},
          created_at: r.createdAt.toISOString(),
        })),
      });
    }),
  );

  // ================================================================ /api/super
  const sup = Router();
  // A non-super-admin sees 404: the area does not advertise itself.
  const requireSuper: RequestHandler = (req, _res, next) => {
    (async () => {
      let live;
      try {
        live = await deps.identity.getUser(getAccount(req).user.firebaseUid);
      } catch {
        throw sessionErrors.unavailable();
      }
      if (!live?.superAdmin) throw apiErrors.superOnly();
    })().then(() => next(), next);
  };
  sup.use('/api/super', csrf, session, requireSuper);

  sup.get(
    '/api/super/orgs',
    asyncHandler(async (_req, res) => {
      const tenants = await deps.store.listTenants();
      res.json({ object: 'list', data: tenants.map((t) => ({ ...orgJson(t), deleted_at: t.deletedAt?.toISOString() ?? null })) });
    }),
  );

  sup.patch(
    '/api/super/orgs/:orgId',
    asyncHandler(async (req, res) => {
      const body = parse(z.object({ status: z.enum(['active', 'disabled']) }), req.body);
      const tenant = await deps.store.getTenant(req.params.orgId ?? '');
      if (!tenant || tenant.deletedAt) throw apiErrors.orgNotFound();
      const updated = await deps.store.setTenantStatus(tenant.id, body.status);
      await deps.keyCache.invalidateTenant(tenant.id).catch(() => undefined);
      await sink({ actor: { type: 'user', userId: getAccount(req).user.id }, ip: req.ip ?? null, tenantId: tenant.id, action: `super.org_${body.status === 'active' ? 'enable' : 'disable'}`, targetType: 'org', targetId: tenant.id });
      res.json(updated ? orgJson(updated) : orgJson(tenant));
    }),
  );

  const superAudit = (req: Request, entry: Omit<AuditEntry, 'actor' | 'ip'>) => sink({ ...entry, actor: { type: 'user', userId: getAccount(req).user.id }, ip: req.ip ?? null });

  // Platform usage (all orgs, or one with tenant_id).
  sup.get(
    '/api/super/stats',
    asyncHandler(async (req, res) => {
      res.set('cache-control', 'no-store').json(await deps.catalog.stats(req.query));
    }),
  );

  sup.get(
    '/api/super/models',
    asyncHandler(async (_req, res) => {
      res.json({ object: 'list', data: await deps.catalog.listModels() });
    }),
  );

  // Creates or replaces a model; `routes` in order is the fallback chain (drag-and-drop order).
  // Ids may contain "/", so the id is everything after /api/super/models/.
  sup.put(
    /^\/api\/super\/models\/(.+)$/,
    asyncHandler(async (req, res) => {
      const id = (req.params as Record<string, string | undefined>)[0] ?? '';
      const model = await deps.catalog.putModel(id, req.body);
      await superAudit(req, { tenantId: null, action: 'model.upsert', targetType: 'model', targetId: model.id, metadata: { enabled: model.enabled, routes: model.routes.length } });
      res.json(modelJson(model));
    }),
  );

  sup.get(
    '/api/super/prices',
    asyncHandler(async (req, res) => {
      res.json({ object: 'list', data: await deps.catalog.listPrices(req.query.provider, req.query.upstream_model) });
    }),
  );

  sup.post(
    '/api/super/prices',
    asyncHandler(async (req, res) => {
      const price = await deps.catalog.addPrice(req.body);
      await superAudit(req, {
        tenantId: null,
        action: 'price.add',
        targetType: 'model_price',
        targetId: `${price.provider}/${price.upstreamModel}`,
        metadata: { input_per_mtok: price.inputPerMTok, output_per_mtok: price.outputPerMTok },
      });
      res.status(201).json(priceJson(price));
    }),
  );

  const pub = Router();
  const kit: AccountsKit = { pub, auth, app, sup, orgPath: o, org, need, audit, limit, requireVerified, csrf, now };
  for (const extend of deps.extensions ?? []) extend(kit);
  return [pub, auth, app, sup];
}
