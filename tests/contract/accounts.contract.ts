/**
 * AccountsStore behaviour both MemoryAccountsStore and PrismaAccountsStore must have. The
 * concurrent cases (racing first sign-ins, owners demoting each other, double invite accepts)
 * are the point of running this against Postgres: there they exercise the unique indexes and the
 * row lock, not JavaScript's run-to-completion.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { generateApiKey } from '../../src/crypto/apiKeys.js';
import { AccountsError, deletedEmail, type AccountsErrorCode, type AccountsStore, type User } from '../../src/accounts/store.js';
import type { Store } from '../../src/db/store.js';

export interface AccountsFixture {
  accounts: AccountsStore;
  store: Store;
}

const DAY = 86_400_000;
const MISSING = '00000000-0000-4000-8000-000000000000';

async function code(p: Promise<unknown>): Promise<AccountsErrorCode | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof AccountsError) return err.code;
    throw err;
  }
}

export function defineAccountsContract(name: string, setup: () => Promise<AccountsFixture>) {
  describe(`accounts store contract (${name})`, () => {
    let accounts: AccountsStore;
    let store: Store;
    let seq = 0;
    const user = (uid = `uid-${++seq}`, email = `${uid}@example.com`) => accounts.upsertUser({ firebaseUid: uid, email, name: null, emailVerified: true });
    const invite = (tenantId: string, email: string, tokenHash: string, expiresAt = new Date(Date.now() + 7 * DAY), role: 'ADMIN' | 'MEMBER' = 'MEMBER') =>
      accounts.createInvite({ tenantId, email, role, tokenHash, expiresAt, invitedById: null });

    beforeEach(async () => {
      ({ accounts, store } = await setup());
    });

    describe('users', () => {
      it('creates a user on first sign-in and refreshes it on later ones, keeping a name set in the app', async () => {
        const first = await accounts.upsertUser({ firebaseUid: 'u1', email: 'a@example.com', name: 'From Google', emailVerified: false });
        expect(first).toMatchObject({ firebaseUid: 'u1', email: 'a@example.com', name: 'From Google', emailVerified: false, disabledAt: null, deletedAt: null });
        await accounts.updateUserName(first.id, 'Chosen');
        const again = await accounts.upsertUser({ firebaseUid: 'u1', email: 'b@example.com', name: 'From GitHub', emailVerified: true });
        expect(again).toMatchObject({ id: first.id, email: 'b@example.com', name: 'Chosen', emailVerified: true });
        expect(await accounts.getUserByUid('u1')).toMatchObject({ id: first.id });
        expect(await accounts.getUser(first.id)).toMatchObject({ firebaseUid: 'u1' });
        expect(await accounts.getUserByUid('nobody')).toBeNull();
        expect(await accounts.getUser(MISSING)).toBeNull();
        expect(await accounts.getUser('not-a-uuid')).toBeNull();
      });

      it('racing first sign-ins for one uid create exactly one user', async () => {
        const results = await Promise.all(Array.from({ length: 10 }, () => accounts.upsertUser({ firebaseUid: 'racer', email: 'racer@example.com', name: null, emailVerified: true })));
        expect(new Set(results.map((u) => u.id)).size).toBe(1);
      });

      it('refuses a second active user with the same email, in any case', async () => {
        await user('google-uid', 'Same@Example.com');
        expect(await code(user('password-uid', 'same@example.com'))).toBe('email_in_use');
        // Even when both race: one wins, the other is refused.
        const raced = await Promise.all([code(user('r1', 'race@example.com')), code(user('r2', 'RACE@example.com'))]);
        expect(raced.sort()).toEqual(['email_in_use', 'ok']);
      });

      it('sets verification and names; a deleted user cannot be renamed', async () => {
        const u = await accounts.upsertUser({ firebaseUid: 'v', email: 'v@example.com', name: null, emailVerified: false });
        await accounts.setEmailVerified(u.id, true);
        expect((await accounts.getUser(u.id))?.emailVerified).toBe(true);
        expect(await accounts.updateUserName(u.id, null)).toMatchObject({ name: null });
        await accounts.softDeleteUser(u.id);
        expect(await accounts.updateUserName(u.id, 'x')).toBeNull();
        expect(await accounts.updateUserName(MISSING, 'x')).toBeNull();
      });

      it('soft deletion anonymises the email, frees it for a new account and removes memberships', async () => {
        const u = await user('gone', 'gone@example.com');
        const owner = await user();
        const org = await accounts.createOrg(owner.id, 'Org');
        await invite(org.tenantId, 'gone@example.com', 'h-gone');
        await accounts.acceptInvite('h-gone', u, new Date());
        await accounts.softDeleteUser(u.id);
        const after = await accounts.getUser(u.id);
        expect(after).toMatchObject({ email: deletedEmail(u.id), name: null });
        expect(after?.deletedAt).toBeInstanceOf(Date);
        expect(await accounts.getMembership(u.id, org.tenantId)).toBeNull();
        const fresh = await user('gone-again', 'gone@example.com');
        expect(fresh.id).not.toBe(u.id);
      });
    });

    describe('organizations and roles', () => {
      it('creating an org makes the creator OWNER; orgs are listed oldest first', async () => {
        const u = await user();
        const a = await accounts.createOrg(u.id, 'First');
        const b = await accounts.createOrg(u.id, 'Second');
        expect(a).toMatchObject({ userId: u.id, role: 'OWNER', org: { name: 'First', status: 'active', deletedAt: null } });
        expect((await accounts.listOrgs(u.id)).map((m) => m.org.name)).toEqual(['First', 'Second']);
        expect(await accounts.getMembership(u.id, b.tenantId)).toMatchObject({ role: 'OWNER', org: { id: b.tenantId } });
      });

      it("a non-member, a missing org and a malformed id all read as no membership", async () => {
        const owner = await user();
        const stranger = await user();
        const org = await accounts.createOrg(owner.id, 'Org');
        expect(await accounts.getMembership(stranger.id, org.tenantId)).toBeNull();
        expect(await accounts.getMembership(owner.id, MISSING)).toBeNull();
        expect(await accounts.getMembership(owner.id, 'not-a-uuid')).toBeNull();
        expect(await accounts.listOrgs(stranger.id)).toEqual([]);
      });

      it('changes roles, but never removes or demotes the last owner', async () => {
        const owner = await user();
        const other = await user();
        const org = await accounts.createOrg(owner.id, 'Org');
        await invite(org.tenantId, other.email, 'h1');
        await accounts.acceptInvite('h1', other, new Date());
        expect(await code(accounts.setRole(org.tenantId, owner.id, 'ADMIN'))).toBe('last_owner');
        expect(await code(accounts.removeMember(org.tenantId, owner.id))).toBe('last_owner');
        expect(await accounts.setRole(org.tenantId, other.id, 'ADMIN')).toMatchObject({ role: 'ADMIN' });
        await accounts.setRole(org.tenantId, other.id, 'OWNER');
        // Two owners now: one may step down.
        await accounts.setRole(org.tenantId, owner.id, 'MEMBER');
        expect(await code(accounts.setRole(org.tenantId, other.id, 'MEMBER'))).toBe('last_owner');
        expect((await accounts.listMembers(org.tenantId)).map((m) => [m.user.email, m.role])).toEqual([
          [owner.email, 'MEMBER'],
          [other.email, 'OWNER'],
        ]);
        expect(await code(accounts.setRole(org.tenantId, MISSING, 'ADMIN'))).toBe('not_member');
        expect(await code(accounts.removeMember(org.tenantId, MISSING))).toBe('not_member');
      });

      it('two owners demoting or removing each other at the same time leave exactly one owner', async () => {
        for (const op of ['demote', 'remove'] as const) {
          const a = await user();
          const b = await user();
          const org = await accounts.createOrg(a.id, `Race ${op}`);
          await invite(org.tenantId, b.email, `h-${op}`);
          await accounts.acceptInvite(`h-${op}`, b, new Date());
          await accounts.setRole(org.tenantId, b.id, 'OWNER');
          const act = (id: string) => (op === 'demote' ? accounts.setRole(org.tenantId, id, 'ADMIN') : accounts.removeMember(org.tenantId, id));
          const results = await Promise.all([code(act(a.id)), code(act(b.id))]);
          expect(results.sort()).toEqual(['last_owner', 'ok']);
          expect((await accounts.listMembers(org.tenantId)).filter((m) => m.role === 'OWNER')).toHaveLength(1);
        }
      });

      it('transfers ownership to a member; only an owner can, and only to a member', async () => {
        const owner = await user();
        const admin = await user();
        const outsider = await user();
        const org = await accounts.createOrg(owner.id, 'Org');
        await invite(org.tenantId, admin.email, 'h2', undefined, 'ADMIN');
        await accounts.acceptInvite('h2', admin, new Date());
        expect(await code(accounts.transferOwnership(org.tenantId, admin.id, owner.id))).toBe('owner_required');
        expect(await code(accounts.transferOwnership(org.tenantId, owner.id, outsider.id))).toBe('not_member');
        await accounts.transferOwnership(org.tenantId, owner.id, admin.id);
        expect((await accounts.getMembership(owner.id, org.tenantId))?.role).toBe('ADMIN');
        expect((await accounts.getMembership(admin.id, org.tenantId))?.role).toBe('OWNER');
      });

      it('deleting an org revokes its keys and invites and ends every membership', async () => {
        const owner = await user();
        const org = await accounts.createOrg(owner.id, 'Doomed');
        const k1 = generateApiKey();
        const k2 = generateApiKey();
        await store.createApiKey({ tenantId: org.tenantId, name: 'a', prefix: k1.prefix, keyHash: k1.hash, allowedModels: [], expiresAt: null });
        const revoked = await store.createApiKey({ tenantId: org.tenantId, name: 'b', prefix: k2.prefix, keyHash: k2.hash, allowedModels: [], expiresAt: null });
        await store.revokeApiKey(revoked.id);
        await invite(org.tenantId, 'pending@example.com', 'h-doomed');
        const { revokedKeyHashes } = await accounts.deleteOrg(org.tenantId);
        expect(revokedKeyHashes).toEqual([k1.hash]);
        expect((await store.listApiKeys(org.tenantId)).every((k) => k.revokedAt !== null)).toBe(true);
        expect(await accounts.getMembership(owner.id, org.tenantId)).toBeNull();
        expect(await accounts.listOrgs(owner.id)).toEqual([]);
        expect(await accounts.listPendingInvites(org.tenantId, new Date())).toEqual([]);
        expect(await store.getTenant(org.tenantId)).toMatchObject({ status: 'disabled', deletedAt: expect.any(Date) });
        expect(await code(accounts.deleteOrg(org.tenantId))).toBe('org_deleted');
        expect(await code(accounts.setRole(org.tenantId, owner.id, 'OWNER'))).toBe('not_member');
      });
    });

    describe('invites', () => {
      let owner: User;
      let tenantId: string;
      beforeEach(async () => {
        owner = await user();
        tenantId = (await accounts.createOrg(owner.id, 'Inviting')).tenantId;
      });

      it('stores the email lowercased; re-inviting the same email replaces the pending invite', async () => {
        const first = await invite(tenantId, 'New@Example.com', 'old-hash');
        expect(first).toMatchObject({ email: 'new@example.com', role: 'MEMBER', acceptedAt: null, revokedAt: null });
        expect(first).not.toHaveProperty('tokenHash');
        const second = await invite(tenantId, 'new@example.com', 'new-hash', undefined, 'ADMIN');
        expect((await accounts.listPendingInvites(tenantId, new Date())).map((i) => i.id)).toEqual([second.id]);
        const invitee = await user('invitee', 'new@example.com');
        expect(await code(accounts.acceptInvite('old-hash', invitee, new Date()))).toBe('invite_invalid');
        expect((await accounts.acceptInvite('new-hash', invitee, new Date())).membership.role).toBe('ADMIN');
      });

      it('is single use, even when accepted twice at the same time', async () => {
        await invite(tenantId, 'twice@example.com', 'h-twice');
        const u = await user('twice', 'twice@example.com');
        const results = await Promise.all([code(accounts.acceptInvite('h-twice', u, new Date())), code(accounts.acceptInvite('h-twice', u, new Date()))]);
        // Exactly one wins. The loser is refused as invite_invalid (it saw the invite used) or, if
        // it read the invite just before the winner committed, as already_member.
        expect(results.filter((r) => r === 'ok')).toHaveLength(1);
        expect(['invite_invalid', 'already_member']).toContain(results.find((r) => r !== 'ok'));
        expect((await accounts.listMembers(tenantId)).filter((m) => m.userId === u.id)).toHaveLength(1);
        expect(await code(accounts.acceptInvite('h-twice', u, new Date()))).toBe('invite_invalid');
      });

      it('is accepted only by the invited email, before it expires, and not by a member', async () => {
        await invite(tenantId, 'right@example.com', 'h-right', new Date(Date.now() + DAY));
        const wrong = await user('wrong', 'wrong@example.com');
        expect(await code(accounts.acceptInvite('h-right', wrong, new Date()))).toBe('invite_email_mismatch');
        const right = await user('right', 'RIGHT@example.com');
        expect(await code(accounts.acceptInvite('h-right', right, new Date(Date.now() + 2 * DAY)))).toBe('invite_invalid');
        expect(await accounts.listPendingInvites(tenantId, new Date(Date.now() + 2 * DAY))).toEqual([]);
        expect(await code(accounts.acceptInvite('no-such-hash', right, new Date()))).toBe('invite_invalid');
        await invite(tenantId, owner.email, 'h-self');
        expect(await code(accounts.acceptInvite('h-self', owner, new Date()))).toBe('already_member');
      });

      it('can be revoked once, only within its org', async () => {
        const i = await invite(tenantId, 'rev@example.com', 'h-rev');
        const otherOrg = (await accounts.createOrg(owner.id, 'Other')).tenantId;
        expect(await accounts.revokeInvite(otherOrg, i.id)).toBe(false);
        expect(await accounts.revokeInvite(tenantId, 'not-a-uuid')).toBe(false);
        expect(await accounts.revokeInvite(tenantId, i.id)).toBe(true);
        expect(await accounts.revokeInvite(tenantId, i.id)).toBe(false);
        const u = await user('rev', 'rev@example.com');
        expect(await code(accounts.acceptInvite('h-rev', u, new Date()))).toBe('invite_invalid');
      });

      it('an invite to a deleted org cannot be accepted', async () => {
        await invite(tenantId, 'late@example.com', 'h-late');
        await accounts.deleteOrg(tenantId);
        const u = await user('late', 'late@example.com');
        expect(await code(accounts.acceptInvite('h-late', u, new Date()))).toBe('invite_invalid');
      });
    });

    describe('account deletion', () => {
      it('plans which orgs are deleted, left, or block the deletion', async () => {
        const me = await user();
        const other = await user();
        const alone = await accounts.createOrg(me.id, 'Alone');
        const lastOwner = await accounts.createOrg(me.id, 'Last owner');
        const coOwned = await accounts.createOrg(me.id, 'Co-owned');
        const theirs = await accounts.createOrg(other.id, 'Theirs');
        for (const [org, hash] of [
          [lastOwner.tenantId, 'p1'],
          [coOwned.tenantId, 'p2'],
        ] as const) {
          await invite(org, other.email, hash);
          await accounts.acceptInvite(hash, other, new Date());
        }
        await accounts.setRole(coOwned.tenantId, other.id, 'OWNER');
        await invite(theirs.tenantId, me.email, 'p3');
        await accounts.acceptInvite('p3', me, new Date());

        expect(await accounts.planAccountDeletion(me.id)).toEqual({
          deleteOrgs: [alone.tenantId],
          blockedBy: [lastOwner.tenantId],
          leaveOrgs: expect.arrayContaining([coOwned.tenantId, theirs.tenantId]),
        });
        expect(await code(accounts.softDeleteUser(me.id))).toBe('last_owner');
        expect((await accounts.getUser(me.id))?.deletedAt).toBeNull();

        await accounts.transferOwnership(lastOwner.tenantId, me.id, other.id);
        await accounts.deleteOrg(alone.tenantId);
        await accounts.softDeleteUser(me.id);
        expect(await accounts.listOrgs(me.id)).toEqual([]);
        expect((await accounts.listMembers(theirs.tenantId)).map((m) => m.userId)).toEqual([other.id]);
      });
    });

    describe('audit log', () => {
      it('records actors and lists one org newest first', async () => {
        const u = await user();
        const org = await accounts.createOrg(u.id, 'Audited');
        await accounts.audit({ actor: { type: 'user', userId: u.id }, tenantId: org.tenantId, action: 'key.create', targetType: 'api_key', targetId: 'k1', ip: '203.0.113.9', metadata: { prefix: 'tg_abc' } });
        await accounts.audit({ actor: { type: 'admin_token' }, tenantId: org.tenantId, action: 'org.budget_change', metadata: { monthly_budget_usd: 5 } });
        await accounts.audit({ actor: { type: 'system' }, tenantId: null, action: 'noise' });
        const log = await accounts.listAudit(org.tenantId, 10);
        expect(log.map((e) => [e.action, e.actorType, e.actorUserId])).toEqual([
          ['org.budget_change', 'admin_token', null],
          ['key.create', 'user', u.id],
        ]);
        expect(log[1]).toMatchObject({ targetType: 'api_key', targetId: 'k1', ip: '203.0.113.9', metadata: { prefix: 'tg_abc' } });
        expect(await accounts.listAudit(org.tenantId, 1)).toHaveLength(1);
      });
    });
  });
}
