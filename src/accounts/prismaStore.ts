/**
 * Postgres AccountsStore. Rules that must survive concurrency run in one transaction:
 * - upsertUser: INSERT ... ON CONFLICT (firebaseUid), so racing first logins create one row;
 *   the partial unique index on lower(email) refuses a second active user with the same email.
 * - role changes, removals, transfers and account-deletion planning lock the organization's
 *   Tenant row (SELECT ... FOR UPDATE) before counting owners, so two owners demoting each other
 *   at the same moment cannot leave the org without one.
 * - acceptInvite marks the invite used with a conditional UPDATE (single use).
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type {
  ContactRequest as ContactRow,
  CustomPiiDetector as DetectorRow,
  Invite as InviteRow,
  Membership as MembershipRow,
  SsoConnection as SsoConnectionRow,
  SsoDomain as SsoDomainRow,
  User as UserRow,
} from '../generated/prisma/client.js';
import { nameKey, type CustomPiiDetector, type NewCustomPiiDetector } from '../pii/custom.js';
import { limitsOf } from '../billing/plans.js';
import { isKnownError, isUuid, toTenant } from '../db/prismaStore.js';
import type { Tenant as TenantRow } from '../generated/prisma/client.js';
import {
  AccountsError,
  deletedEmail,
  type AcceptResult,
  type AccountsStore,
  type AuditEntry,
  type AuditRecord,
  type ContactRequest,
  type NewContactRequest,
  type SsoConnection,
  type SsoDomain,
  type DeleteAccountPlan,
  type IdentityProfile,
  type Invite,
  type Member,
  type Membership,
  type OrgMembership,
  type Role,
  type User,
} from './store.js';

type Tx = Prisma.TransactionClient;

const toUser = (r: UserRow): User => ({
  id: r.id,
  firebaseUid: r.firebaseUid,
  email: r.email,
  name: r.name,
  emailVerified: r.emailVerified,
  disabledAt: r.disabledAt,
  deletedAt: r.deletedAt,
  createdAt: r.createdAt,
});
const toMembership = (r: MembershipRow): Membership => ({ userId: r.userId, tenantId: r.tenantId, role: r.role, createdAt: r.createdAt });
const toInvite = (r: InviteRow): Invite => ({
  id: r.id,
  tenantId: r.tenantId,
  email: r.email,
  role: r.role,
  expiresAt: r.expiresAt,
  acceptedAt: r.acceptedAt,
  revokedAt: r.revokedAt,
  invitedById: r.invitedById,
  createdAt: r.createdAt,
});

const toDetector = (r: DetectorRow): CustomPiiDetector => ({
  id: r.id,
  tenantId: r.tenantId,
  name: r.name,
  pattern: r.pattern,
  caseInsensitive: r.caseInsensitive,
  shouldMatch: r.shouldMatch,
  shouldNotMatch: r.shouldNotMatch,
  enabled: r.enabled,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});
const toSsoDomain = (r: SsoDomainRow): SsoDomain => ({ id: r.id, tenantId: r.tenantId, domain: r.domain, verificationToken: r.verificationToken, verifiedAt: r.verifiedAt, createdAt: r.createdAt });
const toSsoConnection = (r: SsoConnectionRow): SsoConnection => ({
  tenantId: r.tenantId,
  providerId: r.providerId,
  type: r.type === 'saml' ? 'saml' : 'oidc',
  displayName: r.displayName,
  enabled: r.enabled,
  createdAt: r.createdAt,
});
const toContact = (r: ContactRow): ContactRequest => ({
  id: r.id,
  name: r.name,
  email: r.email,
  company: r.company,
  teamSize: r.teamSize,
  monthlyRequests: r.monthlyRequests,
  message: r.message,
  ipHash: r.ipHash,
  status: r.status === 'handled' ? 'handled' : 'new',
  createdAt: r.createdAt,
});
const nameTaken = () => new AccountsError('detector_name_taken', 'A detector with this name already exists.');

const lastOwner = () => new AccountsError('last_owner', 'An organization needs at least one owner.');
const notMember = () => new AccountsError('not_member', 'Not a member of this organization.');

/** Locks a live org's row for the rest of the transaction. Returns false if it does not exist. */
async function lockOrg(tx: Tx, tenantId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Tenant" WHERE id = ${tenantId} AND "deletedAt" IS NULL FOR UPDATE`;
  return rows.length === 1;
}

const memberLimit = (cap: number) => new AccountsError('member_limit', `This organization's plan allows ${cap} members. Upgrade to add more.`);

/** Locks the org and returns its plan's member cap (null = unlimited or no such org). */
async function lockedMemberCap(tx: Tx, tenantId: string): Promise<number | null> {
  const rows = await tx.$queryRaw<TenantRow[]>`SELECT * FROM "Tenant" WHERE id = ${tenantId} AND "deletedAt" IS NULL FOR UPDATE`;
  const row = rows[0];
  return row ? limitsOf(toTenant(row)).maxMembers : null;
}

const ownerCount = (tx: Tx, tenantId: string) => tx.membership.count({ where: { tenantId, role: 'OWNER' } });

export class PrismaAccountsStore implements AccountsStore {
  constructor(private readonly prisma: PrismaClient) {}

  async upsertUser(profile: IdentityProfile): Promise<User> {
    const other = await this.prisma.user.findFirst({
      where: { deletedAt: null, email: { equals: profile.email, mode: 'insensitive' }, NOT: { firebaseUid: profile.firebaseUid } },
      select: { id: true },
    });
    if (other) throw new AccountsError('email_in_use', 'Another account already uses this email.');
    try {
      // The identity provider's name only fills a gap; a name set in the app is kept.
      const rows = await this.prisma.$queryRaw<UserRow[]>`
        INSERT INTO "User" (id, "firebaseUid", email, name, "emailVerified", "createdAt", "updatedAt")
        VALUES (${randomUUID()}, ${profile.firebaseUid}, ${profile.email}, ${profile.name}, ${profile.emailVerified}, now(), now())
        ON CONFLICT ("firebaseUid") DO UPDATE
          SET email = EXCLUDED.email, "emailVerified" = EXCLUDED."emailVerified",
              name = COALESCE("User".name, EXCLUDED.name), "updatedAt" = now()
        RETURNING *`;
      const row = rows[0];
      if (!row) throw new Error('user upsert returned no row');
      return toUser(row);
    } catch (err) {
      // The partial unique index on lower(email): another active user took the email meanwhile.
      if (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2010' || err.code === 'P2002') && String(err.message).includes('User_email_active_key')) {
        throw new AccountsError('email_in_use', 'Another account already uses this email.');
      }
      throw err;
    }
  }

  async getUserByUid(firebaseUid: string): Promise<User | null> {
    const row = await this.prisma.user.findUnique({ where: { firebaseUid } });
    return row ? toUser(row) : null;
  }

  async getUser(id: string): Promise<User | null> {
    if (!isUuid(id)) return null;
    const row = await this.prisma.user.findUnique({ where: { id } });
    return row ? toUser(row) : null;
  }

  async setEmailVerified(id: string, verified: boolean): Promise<void> {
    await this.prisma.user.updateMany({ where: { id }, data: { emailVerified: verified } });
  }

  async updateUserName(id: string, name: string | null): Promise<User | null> {
    if (!isUuid(id)) return null;
    const { count } = await this.prisma.user.updateMany({ where: { id, deletedAt: null }, data: { name } });
    return count === 1 ? this.getUser(id) : null;
  }

  async createOrg(userId: string, name: string): Promise<OrgMembership> {
    return this.prisma.$transaction(async (tx) => {
      const org = await tx.tenant.create({ data: { name } });
      const m = await tx.membership.create({ data: { userId, tenantId: org.id, role: 'OWNER' } });
      return { ...toMembership(m), org: toTenant(org) };
    });
  }

  async listOrgs(userId: string): Promise<OrgMembership[]> {
    if (!isUuid(userId)) return [];
    const rows = await this.prisma.membership.findMany({ where: { userId, tenant: { deletedAt: null } }, include: { tenant: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => ({ ...toMembership(r), org: toTenant(r.tenant) }));
  }

  async getMembership(userId: string, tenantId: string): Promise<OrgMembership | null> {
    if (!isUuid(userId) || !isUuid(tenantId)) return null;
    const r = await this.prisma.membership.findUnique({ where: { userId_tenantId: { userId, tenantId } }, include: { tenant: true } });
    return r && r.tenant.deletedAt === null ? { ...toMembership(r), org: toTenant(r.tenant) } : null;
  }

  async listMembers(tenantId: string): Promise<Member[]> {
    if (!isUuid(tenantId)) return [];
    const rows = await this.prisma.membership.findMany({ where: { tenantId }, include: { user: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => ({ ...toMembership(r), user: { id: r.user.id, email: r.user.email, name: r.user.name, emailVerified: r.user.emailVerified } }));
  }

  async setRole(tenantId: string, userId: string, role: Role): Promise<Membership> {
    if (!isUuid(tenantId) || !isUuid(userId)) throw notMember();
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockOrg(tx, tenantId))) throw notMember();
      const m = await tx.membership.findUnique({ where: { userId_tenantId: { userId, tenantId } } });
      if (!m) throw notMember();
      if (m.role === 'OWNER' && role !== 'OWNER' && (await ownerCount(tx, tenantId)) <= 1) throw lastOwner();
      return toMembership(await tx.membership.update({ where: { id: m.id }, data: { role } }));
    });
  }

  async removeMember(tenantId: string, userId: string): Promise<void> {
    if (!isUuid(tenantId) || !isUuid(userId)) throw notMember();
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockOrg(tx, tenantId))) throw notMember();
      const m = await tx.membership.findUnique({ where: { userId_tenantId: { userId, tenantId } } });
      if (!m) throw notMember();
      if (m.role === 'OWNER' && (await ownerCount(tx, tenantId)) <= 1) throw lastOwner();
      await tx.membership.delete({ where: { id: m.id } });
    });
  }

  async transferOwnership(tenantId: string, fromUserId: string, toUserId: string): Promise<void> {
    if (!isUuid(tenantId) || !isUuid(fromUserId) || !isUuid(toUserId)) throw notMember();
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockOrg(tx, tenantId))) throw notMember();
      const from = await tx.membership.findUnique({ where: { userId_tenantId: { userId: fromUserId, tenantId } } });
      const to = await tx.membership.findUnique({ where: { userId_tenantId: { userId: toUserId, tenantId } } });
      if (!from || !to) throw notMember();
      if (from.role !== 'OWNER') throw new AccountsError('owner_required', 'Only an owner can transfer ownership.');
      await tx.membership.update({ where: { id: to.id }, data: { role: 'OWNER' } });
      if (from.id !== to.id) await tx.membership.update({ where: { id: from.id }, data: { role: 'ADMIN' } });
    });
  }

  async createInvite(input: { tenantId: string; email: string; role: Role; tokenHash: string; expiresAt: Date; invitedById: string | null }): Promise<Invite> {
    const email = input.email.toLowerCase();
    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const cap = await lockedMemberCap(tx, input.tenantId);
      if (cap !== null) {
        const [members, pending] = await Promise.all([
          tx.membership.count({ where: { tenantId: input.tenantId } }),
          tx.invite.count({ where: { tenantId: input.tenantId, email: { not: email }, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } } }),
        ]);
        if (members + pending >= cap) throw memberLimit(cap);
      }
      await tx.invite.updateMany({ where: { tenantId: input.tenantId, email, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
      return toInvite(await tx.invite.create({ data: { ...input, email } }));
    });
  }

  async listPendingInvites(tenantId: string, now: Date): Promise<Invite[]> {
    if (!isUuid(tenantId)) return [];
    const rows = await this.prisma.invite.findMany({ where: { tenantId, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } }, orderBy: { createdAt: 'asc' } });
    return rows.map(toInvite);
  }

  async revokeInvite(tenantId: string, inviteId: string): Promise<boolean> {
    if (!isUuid(tenantId) || !isUuid(inviteId)) return false;
    const { count } = await this.prisma.invite.updateMany({ where: { id: inviteId, tenantId, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    return count === 1;
  }

  async acceptInvite(tokenHash: string, user: User, now: Date): Promise<AcceptResult> {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.invite.findUnique({ where: { tokenHash }, include: { tenant: true } });
      if (!row || row.acceptedAt || row.revokedAt || row.expiresAt <= now || row.tenant.deletedAt) {
        throw new AccountsError('invite_invalid', 'This invitation is invalid, expired or already used.');
      }
      if (row.email !== user.email.toLowerCase()) throw new AccountsError('invite_email_mismatch', 'This invitation was sent to a different email address.');
      const existing = await tx.membership.findUnique({ where: { userId_tenantId: { userId: user.id, tenantId: row.tenantId } } });
      if (existing) throw new AccountsError('already_member', 'You are already a member of this organization.');
      // Lock the org before counting, so concurrent accepts cannot pass the plan's cap.
      const cap = await lockedMemberCap(tx, row.tenantId);
      if (cap !== null && (await tx.membership.count({ where: { tenantId: row.tenantId } })) >= cap) throw memberLimit(cap);
      // Single use: only one concurrent accept can flip acceptedAt from NULL.
      const { count } = await tx.invite.updateMany({ where: { id: row.id, acceptedAt: null, revokedAt: null }, data: { acceptedAt: now } });
      if (count !== 1) throw new AccountsError('invite_invalid', 'This invitation is invalid, expired or already used.');
      try {
        const m = await tx.membership.create({ data: { userId: user.id, tenantId: row.tenantId, role: row.role } });
        return { membership: toMembership(m), invite: toInvite({ ...row, acceptedAt: now }) };
      } catch (err) {
        if (isKnownError(err, 'P2002')) throw new AccountsError('already_member', 'You are already a member of this organization.');
        throw err;
      }
    });
  }

  async deleteOrg(tenantId: string): Promise<{ revokedKeyHashes: string[] }> {
    if (!isUuid(tenantId)) throw new AccountsError('org_deleted', 'Organization not found.');
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockOrg(tx, tenantId))) throw new AccountsError('org_deleted', 'Organization not found.');
      const now = new Date();
      const keys = await tx.apiKey.findMany({ where: { tenantId, revokedAt: null }, select: { keyHash: true } });
      await tx.apiKey.updateMany({ where: { tenantId, revokedAt: null }, data: { revokedAt: now } });
      await tx.invite.updateMany({ where: { tenantId, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
      await tx.membership.deleteMany({ where: { tenantId } });
      await tx.tenant.update({ where: { id: tenantId }, data: { status: 'DISABLED', deletedAt: now } });
      return { revokedKeyHashes: keys.map((k) => k.keyHash) };
    });
  }

  async planAccountDeletion(userId: string): Promise<DeleteAccountPlan> {
    const plan: DeleteAccountPlan = { deleteOrgs: [], blockedBy: [], leaveOrgs: [] };
    if (!isUuid(userId)) return plan;
    const mine = await this.prisma.membership.findMany({ where: { userId, tenant: { deletedAt: null } } });
    for (const m of mine) {
      const [members, owners] = await Promise.all([
        this.prisma.membership.count({ where: { tenantId: m.tenantId } }),
        this.prisma.membership.count({ where: { tenantId: m.tenantId, role: 'OWNER' } }),
      ]);
      if (members === 1) plan.deleteOrgs.push(m.tenantId);
      else if (m.role === 'OWNER' && owners === 1) plan.blockedBy.push(m.tenantId);
      else plan.leaveOrgs.push(m.tenantId);
    }
    return plan;
  }

  async softDeleteUser(userId: string): Promise<void> {
    if (!isUuid(userId)) return;
    await this.prisma.$transaction(async (tx) => {
      // Removing an owner's membership here could leave an org without an owner if it raced a
      // demotion; lock every org first and re-check, as removeMember does.
      const mine = await tx.membership.findMany({ where: { userId } });
      for (const m of mine) {
        await lockOrg(tx, m.tenantId);
        if (m.role === 'OWNER' && (await tx.membership.count({ where: { tenantId: m.tenantId } })) > 1 && (await ownerCount(tx, m.tenantId)) <= 1) throw lastOwner();
      }
      await tx.membership.deleteMany({ where: { userId } });
      await tx.user.update({ where: { id: userId }, data: { deletedAt: new Date(), email: deletedEmail(userId), name: null } });
    });
  }

  async audit(entry: AuditEntry): Promise<void> {
    const { actor, metadata, ...rest } = entry;
    await this.prisma.auditLog.create({
      data: { ...rest, actorType: actor.type, actorUserId: actor.type === 'user' ? actor.userId : null, metadata: metadata ?? {} },
    });
  }

  async listAudit(tenantId: string, limit: number): Promise<AuditRecord[]> {
    if (!isUuid(tenantId)) return [];
    const rows = await this.prisma.auditLog.findMany({ where: { tenantId }, orderBy: { seq: 'desc' }, take: limit });
    return rows.map((r) => ({
      id: r.id,
      actorType: r.actorType as AuditRecord['actorType'],
      actorUserId: r.actorUserId,
      tenantId: r.tenantId,
      action: r.action,
      targetType: r.targetType ?? undefined,
      targetId: r.targetId ?? undefined,
      ip: r.ip,
      metadata: (r.metadata ?? {}) as AuditRecord['metadata'],
      createdAt: r.createdAt,
    }));
  }

  // ---------------------------------------------------------------- custom PII detectors

  async listPiiDetectors(tenantId: string): Promise<CustomPiiDetector[]> {
    if (!isUuid(tenantId)) return [];
    return (await this.prisma.customPiiDetector.findMany({ where: { tenantId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map(toDetector);
  }

  async createPiiDetector(tenantId: string, detector: NewCustomPiiDetector, max: number): Promise<CustomPiiDetector> {
    if (!isUuid(tenantId)) throw new AccountsError('org_deleted', 'Organization not found.');
    return this.prisma.$transaction(async (tx) => {
      // Count and name check with the org locked: concurrent creates cannot pass the limit.
      if (!(await lockOrg(tx, tenantId))) throw new AccountsError('org_deleted', 'Organization not found.');
      const existing = await tx.customPiiDetector.findMany({ where: { tenantId }, select: { name: true } });
      if (existing.length >= max) throw new AccountsError('detector_limit', `An organization can have at most ${max} custom detectors.`);
      if (existing.some((d) => nameKey(d.name) === nameKey(detector.name))) throw nameTaken();
      return toDetector(await tx.customPiiDetector.create({ data: { tenantId, ...detector } }));
    });
  }

  async updatePiiDetector(tenantId: string, id: string, patch: Partial<NewCustomPiiDetector>): Promise<CustomPiiDetector | null> {
    if (!isUuid(tenantId) || !isUuid(id)) return null;
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockOrg(tx, tenantId))) return null;
      const row = await tx.customPiiDetector.findFirst({ where: { id, tenantId } });
      if (!row) return null;
      if (patch.name !== undefined) {
        const others = await tx.customPiiDetector.findMany({ where: { tenantId, NOT: { id } }, select: { name: true } });
        if (others.some((d) => nameKey(d.name) === nameKey(patch.name ?? ''))) throw nameTaken();
      }
      const data = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      return toDetector(await tx.customPiiDetector.update({ where: { id }, data }));
    });
  }

  async deletePiiDetector(tenantId: string, id: string): Promise<boolean> {
    if (!isUuid(tenantId) || !isUuid(id)) return false;
    const { count } = await this.prisma.customPiiDetector.deleteMany({ where: { id, tenantId } });
    return count === 1;
  }

  // ---------------------------------------------------------------- SSO

  async joinViaSso(tenantId: string, userId: string): Promise<boolean> {
    if (!isUuid(tenantId) || !isUuid(userId)) throw new AccountsError('org_deleted', 'Organization not found.');
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<TenantRow[]>`SELECT * FROM "Tenant" WHERE id = ${tenantId} AND "deletedAt" IS NULL FOR UPDATE`;
      const org = rows[0];
      if (!org) throw new AccountsError('org_deleted', 'Organization not found.');
      if (await tx.membership.findUnique({ where: { userId_tenantId: { userId, tenantId } } })) return false;
      const cap = limitsOf(toTenant(org)).maxMembers;
      if (cap !== null && (await tx.membership.count({ where: { tenantId } })) >= cap) throw memberLimit(cap);
      await tx.membership.create({ data: { userId, tenantId, role: 'MEMBER' } });
      return true;
    });
  }

  async listSsoDomains(tenantId: string): Promise<SsoDomain[]> {
    if (!isUuid(tenantId)) return [];
    return (await this.prisma.ssoDomain.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } })).map(toSsoDomain);
  }

  async addSsoDomain(tenantId: string, domain: string, verificationToken: string): Promise<SsoDomain> {
    const row = await this.prisma.ssoDomain.upsert({ where: { tenantId_domain: { tenantId, domain } }, create: { tenantId, domain, verificationToken }, update: {} });
    return toSsoDomain(row);
  }

  async deleteSsoDomain(tenantId: string, id: string): Promise<boolean> {
    if (!isUuid(tenantId) || !isUuid(id)) return false;
    const { count } = await this.prisma.ssoDomain.deleteMany({ where: { id, tenantId } });
    return count === 1;
  }

  async markSsoDomainVerified(tenantId: string, id: string, now: Date): Promise<SsoDomain | null> {
    if (!isUuid(tenantId) || !isUuid(id)) return null;
    try {
      const { count } = await this.prisma.ssoDomain.updateMany({ where: { id, tenantId, verifiedAt: null }, data: { verifiedAt: now } });
      const row = await this.prisma.ssoDomain.findFirst({ where: { id, tenantId } });
      if (!row || (count === 0 && row.verifiedAt === null)) return null;
      return toSsoDomain(row);
    } catch (err) {
      // The partial unique index on verified domains: another org verified it first.
      if (isKnownError(err, 'P2002') || (err instanceof Prisma.PrismaClientKnownRequestError && String(err.message).includes('SsoDomain_verified_domain_key'))) {
        throw new AccountsError('domain_taken', 'Another organization already verified this domain.');
      }
      throw err;
    }
  }

  async findVerifiedSsoDomain(domain: string): Promise<SsoDomain | null> {
    const row = await this.prisma.ssoDomain.findFirst({ where: { domain, verifiedAt: { not: null }, tenant: { deletedAt: null } } });
    return row ? toSsoDomain(row) : null;
  }

  async getSsoConnection(tenantId: string): Promise<SsoConnection | null> {
    if (!isUuid(tenantId)) return null;
    const row = await this.prisma.ssoConnection.findUnique({ where: { tenantId } });
    return row ? toSsoConnection(row) : null;
  }

  async getSsoConnectionByProvider(providerId: string): Promise<SsoConnection | null> {
    const row = await this.prisma.ssoConnection.findUnique({ where: { providerId } });
    return row ? toSsoConnection(row) : null;
  }

  async setSsoConnection(c: Omit<SsoConnection, 'createdAt'>): Promise<SsoConnection> {
    const data = { providerId: c.providerId, type: c.type, displayName: c.displayName, enabled: c.enabled };
    return toSsoConnection(await this.prisma.ssoConnection.upsert({ where: { tenantId: c.tenantId }, create: { tenantId: c.tenantId, ...data }, update: data }));
  }

  async deleteSsoConnection(tenantId: string): Promise<boolean> {
    if (!isUuid(tenantId)) return false;
    const { count } = await this.prisma.ssoConnection.deleteMany({ where: { tenantId } });
    return count === 1;
  }

  // ---------------------------------------------------------------- contact requests

  async createContactRequest(input: NewContactRequest): Promise<ContactRequest> {
    return toContact(await this.prisma.contactRequest.create({ data: input }));
  }

  async listContactRequests(limit: number): Promise<ContactRequest[]> {
    return (await this.prisma.contactRequest.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit })).map(toContact);
  }

  async setContactRequestStatus(id: string, status: ContactRequest['status']): Promise<ContactRequest | null> {
    if (!isUuid(id)) return null;
    const { count } = await this.prisma.contactRequest.updateMany({ where: { id }, data: { status } });
    if (count !== 1) return null;
    const row = await this.prisma.contactRequest.findUnique({ where: { id } });
    return row ? toContact(row) : null;
  }
}
