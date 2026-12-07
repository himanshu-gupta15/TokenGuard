/**
 * The only way to grant or remove super-admin access: a Firebase custom claim (superAdmin: true)
 * set from a trusted machine with the service account. There is deliberately no HTTP endpoint for
 * it. The server re-reads the claim from Firebase on every /api/super request.
 */
import type { Identity } from '../accounts/identity.js';

export const SUPERADMIN_USAGE = 'Usage: npm run accounts:superadmin -- <email> [--revoke]';

export interface CommandResult {
  exitCode: number;
  message: string;
}

export async function superAdminCommand(argv: string[], identity: Pick<Identity, 'findUidByEmail' | 'setSuperAdmin'>): Promise<CommandResult> {
  const flags = argv.filter((a) => a.startsWith('--'));
  const positional = argv.filter((a) => !a.startsWith('--'));
  const unknown = flags.filter((f) => f !== '--revoke');
  const email = positional[0];
  if (positional.length !== 1 || unknown.length > 0 || !email || !/^[^\s@]+@[^\s@]+$/.test(email)) return { exitCode: 2, message: SUPERADMIN_USAGE };
  const revoke = flags.includes('--revoke');
  const uid = await identity.findUidByEmail(email);
  if (!uid) return { exitCode: 1, message: `No Firebase user with the email ${email}. They must sign up first.` };
  await identity.setSuperAdmin(uid, !revoke);
  return revoke
    ? { exitCode: 0, message: `Removed super admin from ${email}; their sessions were ended.` }
    : { exitCode: 0, message: `${email} is now a super admin (takes effect on their next request).` };
}
