import { describe, expect, it } from 'vitest';
import { SUPERADMIN_USAGE, superAdminCommand } from '../../src/cli/superAdminCommand.js';
import { FakeIdentity } from '../helpers/fakeIdentity.js';

describe('accounts:superadmin command', () => {
  it('grants and revokes the claim by email', async () => {
    const identity = new FakeIdentity();
    identity.addUser('u1', { email: 'Root@Example.com' });
    expect(await superAdminCommand(['root@example.com'], identity)).toMatchObject({ exitCode: 0 });
    expect(identity.users.get('u1')?.superAdmin).toBe(true);
    expect(await superAdminCommand(['root@example.com', '--revoke'], identity)).toMatchObject({ exitCode: 0, message: expect.stringContaining('sessions were ended') });
    expect(identity.users.get('u1')?.superAdmin).toBe(false);
  });

  it('refuses unknown users and malformed arguments without touching anyone', async () => {
    const identity = new FakeIdentity();
    identity.addUser('u1', { email: 'a@example.com' });
    expect(await superAdminCommand(['nobody@example.com'], identity)).toMatchObject({ exitCode: 1 });
    for (const argv of [[], ['not-an-email'], ['a@example.com', 'b@example.com'], ['a@example.com', '--force'], ['--revoke']]) {
      expect(await superAdminCommand(argv, identity)).toEqual({ exitCode: 2, message: SUPERADMIN_USAGE });
    }
    expect(identity.users.get('u1')?.superAdmin).toBe(false);
  });
});
