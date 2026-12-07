# Phase 8 – Accounts backend

## Shape
- **One process.** `/api/auth/*` and `/api/app/*` are routers inside the gateway: one deploy, one store and one rate limiter. `/v1/*` (API keys) and `/admin/*` (ADMIN_TOKEN) are unchanged. Accounts are switched on by `FIREBASE_PROJECT_ID`. Without it, the `/api` routes answer 404 and the gateway works as before.
- **Same-site cookies.** The web app (Phase 9) proxies `/api/*` to the gateway with Next.js rewrites. The session cookie is therefore first-party on the web domain, and `SameSite=Lax` works.
- **The cookie** is `__Host-tg_session`: httpOnly, Secure, Path=/, no Domain, SameSite=Lax, 5 days. A CSRF cookie `__Host-tg_csrf` (readable by JS) is set alongside it.

## Data (Postgres, additive migration)
- `User`: `firebaseUid` unique, `email`, `name`, `emailVerified`, `disabledAt`, `deletedAt`. Email is unique among non-deleted users (partial unique index on lower(email)).
- An organization is the existing `Tenant`, with a new `deletedAt`.
- `Membership(userId, tenantId, role OWNER|ADMIN|MEMBER)`, unique per pair.
- `Invite(tenantId, email, role, tokenHash unique, expiresAt, acceptedAt, revokedAt, invitedById)`, with at most one pending invite per (org, email). That is a partial unique index, and re-inviting revokes the old one in the same transaction.
- `AuditLog(actorType, actorUserId, tenantId, action, targetType, targetId, ip, metadata, createdAt)`.
- `ApiKey.createdByUserId` (nullable).

## Identity
- An `Identity` interface wraps firebase-admin: verifyIdToken, createSessionCookie, verifySessionCookie(checkRevoked = true), revokeRefreshTokens, getUser, deleteUser, setCustomClaims.
  - `FirebaseIdentity` is the real one. It is tested against the Auth Emulator in `test:db` and CI.
  - `FakeIdentity` backs the fast in-memory suite.
- **Session creation** accepts an ID token only if `auth_time` is within the last 5 minutes. It upserts the User on `firebaseUid`, so a race between two first requests creates one row.
- **Email conflicts.** Firebase's one-account-per-email setting links providers to one uid. If another active User already holds the email, the request gets a 409 and never a second User.
- **Every request** calls `verifySessionCookie(cookie, true)`, so a revoked, disabled or deleted Firebase user is rejected.
- **Live checks.** The email-verified gate (API keys, invites, provider keys) and the super-admin claim are read live from Firebase (`getUser`). A session's claims are frozen for 5 days, so a just-verified email works immediately and a removed super-admin loses access immediately.

## Rules
- **Roles:**
  - MEMBER: view and playground;
  - ADMIN: keys, limits, members, invites, provider keys, budgets;
  - OWNER: everything, plus delete org, transfer ownership, and grant or revoke OWNER.
- **Active org.** The org is chosen by the path (`/api/app/orgs/:orgId/...`), and membership is checked on every request. Non-members get 404 for the org and everything in it. Members without the role get 403.
- **Last owner.** The last OWNER cannot leave, be removed or be demoted. The check runs in a transaction holding a row lock on the org, so two owners demoting each other concurrently cannot leave zero owners.
- **Invites:**
  - the token is 32 random bytes, stored only as its SHA-256 hash, shown once as a link;
  - expires after 7 days and can be used once (a conditional UPDATE);
  - must be accepted by a user whose verified email matches;
  - revocable, and re-inviting replaces the old invite.

  Email delivery is a pluggable `InviteMailer`; the default returns the link to the inviter.
- **Removing a member** takes effect on their next request, because membership is read on every request.
- **Account deletion:**
  - for each membership: as last owner with other members, the deletion is blocked (409, transfer ownership first);
  - as last and only member, the org is deleted (keys revoked, invites revoked);
  - otherwise, the membership is removed.

  Then the Firebase user is deleted and the User is soft-deleted (email anonymised), and the cookie is cleared.
- **Org deletion** (OWNER, the org name typed back to confirm): the tenant is disabled and `deletedAt` set, all keys revoked, invites revoked, memberships removed, the cache purged, and an audit entry written.
- **Super admin** is the custom claim `superAdmin: true`, set only by `npm run accounts:superadmin -- <email> [--revoke]`, and checked live on the server.
- **Rate limits** use the existing Redis limiter: per IP on `/api/auth/*`, and per user and per org on invite sends.
- **Audit:**
  - key create/revoke/limits;
  - role change, member removal, ownership transfer;
  - invite create/revoke/accept;
  - budget change;
  - provider key set/remove;
  - org create/delete, account delete.

  Admin-token actions on `/admin/*` are also audited, with actor `admin_token`.
- **CSRF** for every state-changing `/api` request:
  - Origin (or Referer) must be in `WEB_ORIGINS`;
  - and, when a session exists, the `x-csrf-token` header must equal the CSRF cookie.

## Tests
- Contract suite for `AccountsStore` (memory and Prisma), including concurrency on Postgres:
  - first-login race;
  - two owners demoting each other;
  - two accepts of one invite.
- Integration with `FakeIdentity`: every edge case above.
- `FirebaseIdentity` against the Auth Emulator:
  - session creation and the 5-minute rule;
  - revoke, disable and delete detection;
  - custom claims;
  - provider linking by email.
- **Tenant isolation, generated.** Every route registered on the app router with an `:orgId` (and every nested id) is called as a member of org A with org B's ids, and must answer 404. The test fails if a route is added and the generator cannot cover it.
