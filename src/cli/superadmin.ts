/**
 * Grants or removes super-admin access. Needs FIREBASE_PROJECT_ID and, against real Firebase,
 * FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_AUTH_EMULATOR_HOST for the emulator).
 * Run: npm run accounts:superadmin -- someone@example.com [--revoke]
 * (or node dist/cli/superadmin.js … in the container).
 */
import { FirebaseIdentity } from '../accounts/identity.js';
import { superAdminCommand } from './superAdminCommand.js';

const out = (line: string) => process.stdout.write(`${line}\n`);
const fail = (line: string) => process.stderr.write(`${line}\n`);

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  fail('FIREBASE_PROJECT_ID is required.');
  process.exit(2);
}
if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON && !process.env.FIREBASE_AUTH_EMULATOR_HOST && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  fail('Set FIREBASE_SERVICE_ACCOUNT_JSON (or FIREBASE_AUTH_EMULATOR_HOST for local development).');
  process.exit(2);
}
try {
  const identity = new FirebaseIdentity({ projectId, serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON });
  const result = await superAdminCommand(process.argv.slice(2), identity);
  (result.exitCode === 0 ? out : fail)(result.message);
  process.exitCode = result.exitCode;
} catch (err) {
  fail(`Failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
