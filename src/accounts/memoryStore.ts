/**
 * In-memory AccountsStore over a MemoryStore (organizations are its tenants). Mirrors
 * PrismaAccountsStore, including the uniqueness and last-owner rules. JavaScript runs each
 * method to completion between awaits, which gives the same atomicity a transaction gives.
 */
import { randomUUID } from 'node:crypto';
import type { MemoryStore } from '../db/memoryStore.js';
import {
  AccountsError,
  deletedEmail,
  type AcceptResult,
  type AccountsStore,
  type AuditEntry,
  type AuditRecord,
  type DeleteAccountPlan,
  type IdentityProfile,
  type Invite,
  type Member,
  type Membership,
  type OrgMembership,
  type Role,
  type User,
} from './store.js';

interface InviteRow extends Invite {
  tokenHash: string;
}

export class MemoryAccountsStore implements AccountsStore {
  readonly users = new Map<string, User>();
  readonly memberships: Membership[] = [];
  readonly invites: InviteRow[] = [];
  readonly auditLog: AuditRecord[] = [];

  constructor(private readonly store: MemoryStore) {}

  private check(): void {
    if (this.store.failing) throw new Error('connect ECONNREFUSED (memory store failing)');
  }

  private activeByEmail(email: string): User | undefined {
    return [...this.users.values()].find((u) => u.deletedAt === null && u.email.toLowerCase() === email.toLowerCase());
  }

  private liveOrg(tenantId: string) {
    const t = this.store.tenants.get(tenantId);
    return t && t.deletedAt === null ? t : undefined;
  }

  async upsertUser(profile: IdentityProfile): Promise<User> {
    this.check();
    const existing = [...this.users.values()].find((u) => u.firebaseUid === profile.firebaseUid);
    const other = this.activeByEmail(profile.email);
    if (other && other.firebaseUid !== profile.firebaseUid) throw new AccountsError('email_in_use', 'Another account already uses this email.');
    if (existing) {
      existing.email = profile.email;
      // The name from the identity provider only fills a gap; a name set in the app is kept.
      existing.name = existing.name ?? profile.name;
      existing.emailVerified = profile.emailVerified;
      return { ...existing };
    }
    const user: User = { id: randomUUID(), ...profile, disabledAt: null, deletedAt: null, createdAt: new Date() };
    this.users.set(user.id, user);
    return { ...user };
  }

  async getUserByUid(firebaseUid: string): Promise<User | null> {
    this.check();
    const u = [...this.users.values()].find((x) => x.firebaseUid === firebaseUid);
    return u ? { ...u } : null;
  }

  async getUser(id: string): Promise<User | null> {
    this.check();
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }

  async setEmailVerified(id: string, verified: boolean): Promise<void> {
    this.check();
    const u = this.users.get(id);
    if (u) u.emailVerified = verified;
  }

  async updateUserName(id: string, name: string | null): Promise<User | null> {
    this.check();
    const u = this.users.get(id);
    if (!u || u.deletedAt) return null;
    u.name = name;
    return { ...u };
  }

  async createOrg(userId: string, name: string): Promise<OrgMembership> {
    this.check();
    const org = await this.store.createTenant(name);
    const membership: Membership = { userId, tenantId: org.id, role: 'OWNER', createdAt: new Date() };
    this.memberships.push(membership);
    return { ...membership, org };
  }

  async listOrgs(userId: string): Promise<OrgMembership[]> {
    this.check();
    return this.memberships
      .filter((m) => m.userId === userId)
      .flatMap((m) => {
        const org = this.liveOrg(m.tenantId);
        return org ? [{ ...m, org: { ...org } }] : [];
      })
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async getMembership(userId: string, tenantId: string): Promise<OrgMembership | null> {
    this.check();
    const m = this.memberships.find((x) => x.userId === userId && x.tenantId === tenantId);
    const org = this.liveOrg(tenantId);
    return m && org ? { ...m, org: { ...org } } : null;
  }

  async listMembers(tenantId: string): Promise<Member[]> {
    this.check();
    return this.memberships
      .filter((m) => m.tenantId === tenantId)
      .flatMap((m) => {
        const u = this.users.get(m.userId);
        return u ? [{ ...m, user: { id: u.id, email: u.email, name: u.name, emailVerified: u.emailVerified } }] : [];
      })
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  private owners(tenantId: string): number {
    return this.memberships.filter((m) => m.tenantId === tenantId && m.role === 'OWNER').length;
  }

  async setRole(tenantId: string, userId: string, role: Role): Promise<Membership> {
    this.check();
    const m = this.memberships.find((x) => x.userId === userId && x.tenantId === tenantId);
    if (!m || !this.liveOrg(tenantId)) throw new AccountsError('not_member', 'Not a member of this organization.');
    if (m.role === 'OWNER' && role !== 'OWNER' && this.owners(tenantId) <= 1) throw new AccountsError('last_owner', 'An organization needs at least one owner.');
    m.role = role;
    return { ...m };
  }

  async removeMember(tenantId: string, userId: string): Promise<void> {
    this.check();
    const i = this.memberships.findIndex((x) => x.userId === userId && x.tenantId === tenantId);
    const m = this.memberships[i];
    if (!m || !this.liveOrg(tenantId)) throw new AccountsError('not_member', 'Not a member of this organization.');
    if (m.role === 'OWNER' && this.owners(tenantId) <= 1) throw new AccountsError('last_owner', 'An organization needs at least one owner.');
    this.memberships.splice(i, 1);
  }

  async transferOwnership(tenantId: string, fromUserId: string, toUserId: string): Promise<void> {
    this.check();
    const from = this.memberships.find((x) => x.userId === fromUserId && x.tenantId === tenantId);
    const to = this.memberships.find((x) => x.userId === toUserId && x.tenantId === tenantId);
    if (!from || !to || !this.liveOrg(tenantId)) throw new AccountsError('not_member', 'Not a member of this organization.');
    if (from.role !== 'OWNER') throw new AccountsError('owner_required', 'Only an owner can transfer ownership.');
    to.role = 'OWNER';
    if (fromUserId !== toUserId) from.role = 'ADMIN';
  }

  async createInvite(input: { tenantId: string; email: string; role: Role; tokenHash: string; expiresAt: Date; invitedById: string | null }): Promise<Invite> {
    this.check();
    const email = input.email.toLowerCase();
    const now = new Date();
    for (const old of this.invites) if (old.tenantId === input.tenantId && old.email === email && !old.acceptedAt && !old.revokedAt) old.revokedAt = now;
    const row: InviteRow = { id: randomUUID(), ...input, email, acceptedAt: null, revokedAt: null, createdAt: now };
    this.invites.push(row);
    const { tokenHash: _hash, ...invite } = row;
    return invite;
  }

  async listPendingInvites(tenantId: string, now: Date): Promise<Invite[]> {
    this.check();
    return this.invites
      .filter((i) => i.tenantId === tenantId && !i.acceptedAt && !i.revokedAt && i.expiresAt > now)
      .map(({ tokenHash: _hash, ...invite }) => invite);
  }

  async revokeInvite(tenantId: string, inviteId: string): Promise<boolean> {
    this.check();
    const i = this.invites.find((x) => x.id === inviteId && x.tenantId === tenantId && !x.acceptedAt && !x.revokedAt);
    if (!i) return false;
    i.revokedAt = new Date();
    return true;
  }

  async acceptInvite(tokenHash: string, user: User, now: Date): Promise<AcceptResult> {
    this.check();
    const row = this.invites.find((x) => x.tokenHash === tokenHash);
    if (!row || row.acceptedAt || row.revokedAt || row.expiresAt <= now || !this.liveOrg(row.tenantId)) {
      throw new AccountsError('invite_invalid', 'This invitation is invalid, expired or already used.');
    }
    if (row.email !== user.email.toLowerCase()) throw new AccountsError('invite_email_mismatch', 'This invitation was sent to a different email address.');
    if (this.memberships.some((m) => m.userId === user.id && m.tenantId === row.tenantId)) throw new AccountsError('already_member', 'You are already a member of this organization.');
    row.acceptedAt = now;
    const membership: Membership = { userId: user.id, tenantId: row.tenantId, role: row.role, createdAt: now };
    this.memberships.push(membership);
    const { tokenHash: _hash, ...invite } = row;
    return { membership: { ...membership }, invite };
  }

  async deleteOrg(tenantId: string): Promise<{ revokedKeyHashes: string[] }> {
    this.check();
    const t = this.store.tenants.get(tenantId);
    if (!t || t.deletedAt) throw new AccountsError('org_deleted', 'Organization not found.');
    const now = new Date();
    t.status = 'disabled';
    t.deletedAt = now;
    const revokedKeyHashes: string[] = [];
    for (const k of this.store.keys.values()) {
      if (k.tenantId !== tenantId || k.revokedAt) continue;
      k.revokedAt = now;
      revokedKeyHashes.push(k.keyHash);
    }
    for (const i of this.invites) if (i.tenantId === tenantId && !i.acceptedAt && !i.revokedAt) i.revokedAt = now;
    for (let i = this.memberships.length - 1; i >= 0; i--) if (this.memberships[i]?.tenantId === tenantId) this.memberships.splice(i, 1);
    return { revokedKeyHashes };
  }

  async planAccountDeletion(userId: string): Promise<DeleteAccountPlan> {
    this.check();
    const plan: DeleteAccountPlan = { deleteOrgs: [], blockedBy: [], leaveOrgs: [] };
    for (const m of this.memberships.filter((x) => x.userId === userId && this.liveOrg(x.tenantId))) {
      const all = this.memberships.filter((x) => x.tenantId === m.tenantId);
      if (all.length === 1) plan.deleteOrgs.push(m.tenantId);
      else if (m.role === 'OWNER' && this.owners(m.tenantId) === 1) plan.blockedBy.push(m.tenantId);
      else plan.leaveOrgs.push(m.tenantId);
    }
    return plan;
  }

  async softDeleteUser(userId: string): Promise<void> {
    this.check();
    const u = this.users.get(userId);
    if (!u) return;
    for (const m of this.memberships.filter((x) => x.userId === userId)) {
      const others = this.memberships.filter((x) => x.tenantId === m.tenantId).length > 1;
      if (m.role === 'OWNER' && others && this.owners(m.tenantId) <= 1) throw new AccountsError('last_owner', 'An organization needs at least one owner.');
    }
    u.deletedAt ??= new Date();
    u.email = deletedEmail(userId);
    u.name = null;
    for (let i = this.memberships.length - 1; i >= 0; i--) if (this.memberships[i]?.userId === userId) this.memberships.splice(i, 1);
  }

  async audit(entry: AuditEntry): Promise<void> {
    this.check();
    const { actor, ...rest } = entry;
    this.auditLog.push({ ...rest, id: randomUUID(), actorType: actor.type, actorUserId: actor.type === 'user' ? actor.userId : null, createdAt: new Date() });
  }

  async listAudit(tenantId: string, limit: number): Promise<AuditRecord[]> {
    this.check();
    return this.auditLog
      .filter((a) => a.tenantId === tenantId)
      .reverse()
      .slice(0, limit);
  }
}
