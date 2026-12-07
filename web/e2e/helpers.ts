import { expect, type Page } from "@playwright/test";

const EMULATOR = "http://127.0.0.1:9099";
const PROJECT = "demo-tokenguard";
const IDT = `${EMULATOR}/identitytoolkit.googleapis.com/v1`;
export const PASSWORD = "correct-horse-42";

/** A unique address per call, so tests never share users (the emulator is not reset). */
export function uniqueEmail(tag: string): string {
  return `${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@example.com`;
}

/** Admin calls carry the emulator's "owner" token; client calls (like applying an email code) do not. */
async function emulator<T>(path: string, body: object, admin = true): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (admin) headers.authorization = "Bearer owner";
  const res = await fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`emulator ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** Creates an email/password user in the emulator (verified unless told otherwise). */
export async function createUser(opts: { email?: string; name?: string; verified?: boolean } = {}): Promise<{ uid: string; email: string }> {
  const email = opts.email ?? uniqueEmail("user");
  const { localId } = await emulator<{ localId: string }>(`${IDT}/accounts:signUp?key=demo-api-key`, { email, password: PASSWORD, displayName: opts.name ?? "Test User" });
  if (opts.verified !== false) await emulator(`${IDT}/projects/${PROJECT}/accounts:update`, { localId, emailVerified: true });
  return { uid: localId, email };
}

/** Sets or clears the superAdmin custom claim (the gateway reads it live). */
export async function setSuperAdmin(uid: string, on: boolean): Promise<void> {
  await emulator(`${IDT}/projects/${PROJECT}/accounts:update`, { localId: uid, customAttributes: JSON.stringify(on ? { superAdmin: true } : {}) });
}

/** Opens the newest verification email the emulator "sent" to this address (applies its code). */
export async function verifyFromEmail(email: string): Promise<void> {
  const res = await fetch(`${EMULATOR}/emulator/v1/projects/${PROJECT}/oobCodes`);
  const { oobCodes } = (await res.json()) as { oobCodes: { email: string; requestType: string; oobCode: string }[] };
  const code = oobCodes.filter((c) => c.email === email && c.requestType === "VERIFY_EMAIL").at(-1)?.oobCode;
  if (!code) throw new Error(`no verification email for ${email}`);
  await emulator(`${IDT}/accounts:update?key=demo-api-key`, { oobCode: code }, false);
}

export async function signIn(page: Page, email: string, next = "/app"): Promise<void> {
  await page.goto(`/signin?next=${encodeURIComponent(next)}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** Creates the org from onboarding (or the switcher) and returns its id. */
export async function createOrg(page: Page, name: string): Promise<string> {
  await page.goto("/app/onboarding");
  await page.getByLabel("Organization name").fill(name);
  await page.getByRole("button", { name: "Create organization" }).click();
  await page.waitForURL(/\/app\/[^/]+$/);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  const id = new URL(page.url()).pathname.split("/")[2];
  if (!id) throw new Error("no org id in URL");
  return id;
}

/** A verified, signed-in user with an org of their own. */
export async function ownerWithOrg(page: Page, orgName = "Acme"): Promise<{ uid: string; email: string; orgId: string }> {
  const user = await createUser({ name: "Olivia Owner" });
  await signIn(page, user.email);
  await page.waitForURL(/\/app\/onboarding/);
  const orgId = await createOrg(page, orgName);
  return { ...user, orgId };
}
