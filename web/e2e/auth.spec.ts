import { expect, test } from "@playwright/test";
import { createOrg, createUser, PASSWORD, signIn, uniqueEmail, verifyFromEmail } from "./helpers";

test("sign up, verify the email, then onboard", async ({ page }) => {
  const email = uniqueEmail("signup");
  await page.goto("/signup");
  await page.getByLabel("Name").fill("Sam Signup");
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();

  // Unverified accounts land on the verify page and stay there until the link is opened.
  await page.waitForURL(/\/verify-email/);
  await expect(page.getByText(email)).toBeVisible();
  await page.getByRole("button", { name: "I've verified my email" }).click();
  await expect(page.getByText("Not verified yet")).toBeVisible();

  await verifyFromEmail(email);
  await page.getByRole("button", { name: "I've verified my email" }).click();

  await page.waitForURL(/\/app\/onboarding/);
  const orgId = await createOrg(page, "Signup Co");
  await expect(page).toHaveURL(new RegExp(`/app/${orgId}$`));
  await expect(page.getByRole("button", { name: /Organization: Signup Co/ })).toBeVisible();
});

test("protected pages redirect to sign in; bad passwords get a friendly error", async ({ page }) => {
  await page.goto("/app/whatever/keys");
  await page.waitForURL(/\/signin\?next=/);
  await page.getByLabel("Email").fill(uniqueEmail("nobody"));
  await page.getByLabel("Password", { exact: true }).fill("wrong-password-1");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("That email and password don't match.")).toBeVisible();
});

test("an open redirect in ?next= is ignored", async ({ page }) => {
  const user = await createUser();
  await signIn(page, user.email, "/..//evil.example");
  await page.waitForURL(/localhost:3000\/app/);
});
