/**
 * Accounts persistence: users, memberships, invites and the audit log. An organization is a
 * Tenant (src/db/store.ts). PrismaAccountsStore is the real implementation; MemoryAccountsStore
 * backs the fast suite. Both run the same contract tests (tests/contract/accounts.contract.ts).
 *
 * Every rule that must hold under concurrency (one user per Firebase uid, at least one owner,
 * single-use invites) is enforced here, inside one transaction, not in the route handlers.
 */
import type { Tenant } from '../db/store.js';
import type { CustomPiiDetector, NewCustomPiiDetector } from '../pii/custom.js';

export const ROLES = ['OWNER', 'ADMIN', 'MEMBER'] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { MEMBER: 0, ADMIN: 1, OWNER: 2 };
export const atLeast = (role: Role, needed: Role): boolean => RANK[role] >= RANK[needed];

export interface User {
  id: string;
  firebaseUid: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
  disabledAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
}

export interface IdentityProfile {
  firebaseUid: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
}

export interface Membership {
  userId: string;
  tenantId: string;
  role: Role;
  createdAt: Date;
}

export interface OrgMembership extends Membership {
  org: Tenant;
}

export interface Member extends Membership {
  user: Pick<User, 'id' | 'email' | 'name' | 'emailVerified'>;
}

export interface Invite {
  id: string;
  tenantId: string;
  email: string;
  role: Role;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
  invitedById: string | null;
  createdAt: Date;
}

export type AuditActor = { type: 'user'; userId: string } | { type: 'admin_token' } | { type: 'system' };

export interface AuditEntry {
  actor: AuditActor;
  tenantId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  ip?: string | null;
  /** Ids, counts and settings only. Never secrets, tokens, prompts or PII values. */
  metadata?: Record<string, string | number | boolean | null>;
}

export interface AuditRecord extends Omit<AuditEntry, 'actor'> {
  id: string;
  actorType: AuditActor['type'];
  actorUserId: string | null;
  createdAt: Date;
}

/** Why an account-store operation was refused. Routes map each to an HTTP status. */
export type AccountsErrorCode =
  | 'email_in_use'
  | 'last_owner'
  | 'not_member'
  | 'already_member'
  | 'invite_invalid'
  | 'invite_email_mismatch'
  | 'owner_required'
  | 'org_deleted'
  | 'member_limit'
  | 'detector_limit'
  | 'detector_name_taken'
  | 'domain_taken';

export class AccountsError extends Error {
  constructor(
    readonly code: AccountsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AccountsError';
  }
}

export interface AcceptResult {
  membership: Membership;
  invite: Invite;
}

export interface DeleteAccountPlan {
  /** Orgs the user is the only member of: deleted with the account. */
  deleteOrgs: string[];
  /** Orgs where the user is the last owner but others remain: the deletion is blocked. */
  blockedBy: string[];
  /** Orgs the user just leaves. */
  leaveOrgs: string[];
}

export interface AccountsStore {
  /**
   * Creates the user on first sign-in or refreshes email/name/verified on later ones (upsert on
   * firebaseUid, so two racing first requests create one row). Throws AccountsError
   * 'email_in_use' when another active user already has this email.
   */
  upsertUser(profile: IdentityProfile): Promise<User>;
  getUserByUid(firebaseUid: string): Promise<User | null>;
  getUser(id: string): Promise<User | null>;
  setEmailVerified(id: string, verified: boolean): Promise<void>;
  updateUserName(id: string, name: string | null): Promise<User | null>;

  /** Creates a tenant and makes the user its OWNER, atomically. */
  createOrg(userId: string, name: string): Promise<OrgMembership>;
  /** Memberships of non-deleted orgs, oldest first. */
  listOrgs(userId: string): Promise<OrgMembership[]>;
  /** The user's membership in a non-deleted org, or null (the caller answers 404). */
  getMembership(userId: string, tenantId: string): Promise<OrgMembership | null>;
  listMembers(tenantId: string): Promise<Member[]>;
  /** Changes a role. Throws 'last_owner' if it would leave the org without an owner. */
  setRole(tenantId: string, userId: string, role: Role): Promise<Membership>;
  /** Removes a member (or a member leaving). Throws 'last_owner' for the last owner. */
  removeMember(tenantId: string, userId: string): Promise<void>;
  /** Makes `toUserId` (already a member) an OWNER and `fromUserId` an ADMIN. */
  transferOwnership(tenantId: string, fromUserId: string, toUserId: string): Promise<void>;

  /**
   * Replaces any pending invite for (org, email) and stores a new one. Throws 'member_limit' when
   * the org's plan caps members and members + other pending invites already reach the cap
   * (counted with the org locked, so concurrent invites cannot pass it).
   */
  createInvite(input: { tenantId: string; email: string; role: Role; tokenHash: string; expiresAt: Date; invitedById: string | null }): Promise<Invite>;
  listPendingInvites(tenantId: string, now: Date): Promise<Invite[]>;
  /** Returns false if no pending invite with that id exists in the org. */
  revokeInvite(tenantId: string, inviteId: string): Promise<boolean>;
  /**
   * Accepts a pending, unexpired invite whose email equals the user's (single use). Throws
   * 'invite_invalid', 'invite_email_mismatch', 'already_member', or 'member_limit' when the org
   * is at its plan's member cap (checked with the org locked: concurrent accepts cannot pass it;
   * the invite stays pending).
   */
  acceptInvite(tokenHash: string, user: User, now: Date): Promise<AcceptResult>;

  /** Disables the tenant, sets deletedAt, revokes its keys and invites, removes memberships. */
  deleteOrg(tenantId: string): Promise<{ revokedKeyHashes: string[] }>;
  /** What deleting the account would do, read in one consistent snapshot. */
  planAccountDeletion(userId: string): Promise<DeleteAccountPlan>;
  /** Soft-deletes the user (email anonymised) and removes their memberships. */
  softDeleteUser(userId: string): Promise<void>;

  audit(entry: AuditEntry): Promise<void>;
  listAudit(tenantId: string, limit: number): Promise<AuditRecord[]>;

  // ---- Custom PII detectors (Phase 11). Limits are checked with the org locked.
  listPiiDetectors(tenantId: string): Promise<CustomPiiDetector[]>;
  /** Throws 'detector_limit' at `max`, 'detector_name_taken' for a name that differs only by `_`. */
  createPiiDetector(tenantId: string, detector: NewCustomPiiDetector, max: number): Promise<CustomPiiDetector>;
  /** Null if no such detector in the org. A renamed detector is checked like a new one. */
  updatePiiDetector(tenantId: string, id: string, patch: Partial<NewCustomPiiDetector>): Promise<CustomPiiDetector | null>;
  deletePiiDetector(tenantId: string, id: string): Promise<boolean>;

  // ---- SSO (Phase 11)
  /**
   * Adds the user as a MEMBER (SSO sign-in for the org's verified domain). Returns false if they
   * already belong to it. Throws 'member_limit' at the plan's cap and 'org_deleted'.
   */
  joinViaSso(tenantId: string, userId: string): Promise<boolean>;
  listSsoDomains(tenantId: string): Promise<SsoDomain[]>;
  /** Adds (or returns the existing) unverified domain claim for the org. */
  addSsoDomain(tenantId: string, domain: string, verificationToken: string): Promise<SsoDomain>;
  deleteSsoDomain(tenantId: string, id: string): Promise<boolean>;
  /** Throws 'domain_taken' if another org verified this domain first. */
  markSsoDomainVerified(tenantId: string, id: string, now: Date): Promise<SsoDomain | null>;
  /** The org that verified `domain` (lower case), or null. */
  findVerifiedSsoDomain(domain: string): Promise<SsoDomain | null>;
  getSsoConnection(tenantId: string): Promise<SsoConnection | null>;
  getSsoConnectionByProvider(providerId: string): Promise<SsoConnection | null>;
  setSsoConnection(connection: Omit<SsoConnection, 'createdAt'>): Promise<SsoConnection>;
  deleteSsoConnection(tenantId: string): Promise<boolean>;

  // ---- Enterprise contact requests (Phase 11)
  createContactRequest(input: NewContactRequest): Promise<ContactRequest>;
  /** Newest first. */
  listContactRequests(limit: number): Promise<ContactRequest[]>;
  setContactRequestStatus(id: string, status: ContactRequest['status']): Promise<ContactRequest | null>;
}

export interface SsoDomain {
  id: string;
  tenantId: string;
  domain: string;
  verificationToken: string;
  verifiedAt: Date | null;
  createdAt: Date;
}

export interface SsoConnection {
  tenantId: string;
  providerId: string;
  type: 'oidc' | 'saml';
  displayName: string;
  enabled: boolean;
  createdAt: Date;
}

export interface ContactRequest {
  id: string;
  name: string;
  email: string;
  company: string;
  teamSize: string;
  monthlyRequests: string;
  message: string;
  ipHash: string | null;
  status: 'new' | 'handled';
  createdAt: Date;
}

export type NewContactRequest = Omit<ContactRequest, 'id' | 'status' | 'createdAt'>;

/** The anonymised email of a soft-deleted user (frees the address, keeps the row unique). */
export const deletedEmail = (userId: string): string => `deleted+${userId}@deleted.invalid`;
