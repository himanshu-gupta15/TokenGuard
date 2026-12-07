/**
 * Screenshots of every page for the README: npm run screenshots (writes ../docs/screenshots/).
 * Builds a small realistic org first (keys, traffic, a provider key, an invite).
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createUser, ownerWithOrg, setSuperAdmin, signIn } from "./helpers";

const OUT = "../docs/screenshots";
test.use({ viewport: { width: 1280, height: 800 } });
test.setTimeout(240_000);

async function shot(page: Page, name: string, opts: { dark?: boolean; full?: boolean } = {}) {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: opts.full ?? true });
  if (opts.dark) {
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${OUT}/${name}-dark.png`, fullPage: opts.full ?? true });
    await page.emulateMedia({ colorScheme: "light" });
  }
}

async function ask(page: Page, text: string) {
  const clear = page.getByRole("button", { name: "Clear conversation" });
  if (await clear.isEnabled()) await clear.click();
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("model-saw")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
}

test("every page", async ({ page, browser }) => {
  for (const [path, name] of [
    ["/", "landing"],
    ["/pricing", "pricing"],
    ["/docs", "docs"],
    ["/privacy", "privacy"],
    ["/terms", "terms"],
    ["/signin", "signin"],
    ["/signup", "signup"],
    ["/forgot-password", "forgot-password"],
  ] as const) {
    await page.goto(path);
    await shot(page, name, { dark: name === "landing" || name === "signin" });
  }

  // The public demo, signed out.
  await page.goto("/demo");
  await ask(page, "Ping priya@example.com that the build is green");
  await shot(page, "demo", { full: false });

  // Verify-email, as an unverified user.
  const unverified = await createUser({ verified: false });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p2 = await ctx.newPage();
  await signIn(p2, unverified.email);
  await p2.waitForURL(/verify-email/);
  await shot(p2, "verify-email", { full: false });
  await ctx.close();

  const { uid, orgId } = await ownerWithOrg(page, "Acme Analytics");
  const base = `/app/${orgId}`;

  // Traffic: a few playground requests, some repeated so the cache answers them.
  await page.goto(`${base}/playground`);
  for (const q of ["Summarise our refund policy in two sentences.", "What is the capital of France?", "Email jane.doe@acme.com the Q3 numbers"]) {
    await ask(page, q);
  }
  await ask(page, "What is the capital of France?");
  await ask(page, "Email jane.doe@acme.com the Q3 numbers");
  await shot(page, "playground", { dark: true, full: false });

  // Keys: one shown once, then a few more.
  await page.goto(`${base}/keys`);
  for (const [name, budget] of [["production backend", "250"], ["staging", "25"], ["data pipeline", ""]] as const) {
    await page.getByRole("button", { name: "Create key" }).click();
    await page.getByLabel("Name").fill(name);
    if (budget) await page.getByLabel("Budget $ / month").fill(budget);
    await page.getByRole("button", { name: "Create key" }).last().click();
    await expect(page.getByTestId("new-key")).toBeVisible();
    if (name === "production backend") await shot(page, "key-created", { full: false });
    await page.getByRole("button", { name: "I've stored it" }).click();
  }
  await page.getByTestId("key-staging").getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByTestId("key-staging")).toContainText("Revoked");
  await shot(page, "keys", { dark: true });

  await page.goto(`${base}/settings`);
  await page.getByLabel("Monthly budget (USD)").fill("500");
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect(page.getByText("Organization saved.")).toBeVisible();

  await page.goto(base);
  await expect(page.getByText("Saved by the cache")).toBeVisible();
  await shot(page, "overview", { dark: true });

  await page.goto(`${base}/usage`);
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByTestId("usage-row").first()).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await shot(page, "usage", { dark: true });

  await page.goto(`${base}/provider-keys`);
  await page.getByLabel("Add your key").first().fill("sk-demo-key-for-screenshots-1234");
  await page.getByRole("button", { name: "Save" }).first().click();
  await page.getByRole("button", { name: "Test key" }).click();
  await expect(page.getByText("The key works.")).toBeVisible();
  await shot(page, "provider-keys");

  await page.goto(`${base}/team`);
  await page.getByLabel("Email").fill("new.engineer@acme.com");
  await page.getByRole("button", { name: "Invite" }).click();
  await expect(page.getByTestId("invite-link")).toBeVisible();
  await shot(page, "team");

  await page.goto(`${base}/settings`);
  await shot(page, "settings");

  // The invite page as the invitee sees it before signing in.
  const inviteCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const p3 = await inviteCtx.newPage();
  await p3.goto("/invite#token=example");
  await shot(p3, "invite", { full: false });
  await inviteCtx.close();

  await setSuperAdmin(uid, true);
  for (const [path, name] of [
    ["/admin", "admin-orgs"],
    ["/admin/models", "admin-models"],
    ["/admin/prices", "admin-prices"],
    ["/admin/usage", "admin-usage"],
  ] as const) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await shot(page, name, { dark: name === "admin-models" });
  }

  // Mobile layout of the overview.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await expect(page.getByText("Saved by the cache")).toBeVisible();
  await shot(page, "overview-mobile", { full: false });
});
