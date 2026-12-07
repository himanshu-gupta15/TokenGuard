import { expect, test } from "@playwright/test";
import { ownerWithOrg, signIn } from "./helpers";

test("deleting the account signs out and the sign-in is gone", async ({ page }) => {
  const { email, orgId } = await ownerWithOrg(page, "Short Lived");
  await page.goto(`/app/${orgId}/settings`);
  await page.getByRole("button", { name: "Delete account" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm.getByRole("button", { name: "Delete account" })).toBeDisabled();
  await confirm.getByLabel(/Type DELETE/).fill("DELETE");
  await confirm.getByRole("button", { name: "Delete account" }).click();
  await page.waitForURL((url) => url.pathname === "/");

  await page.goto(`/app/${orgId}`);
  await page.waitForURL(/\/signin/);
  await signIn(page, email);
  await expect(page.getByText("That email and password don't match.")).toBeVisible();
});

test("deleting an org needs its exact name", async ({ page }) => {
  const { orgId } = await ownerWithOrg(page, "Doomed Org");
  await page.goto(`/app/${orgId}/settings`);
  await page.getByRole("button", { name: "Delete organization" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/Type Doomed Org/).fill("doomed org");
  await expect(dialog.getByRole("button", { name: "Delete organization" })).toBeDisabled();
  await dialog.getByLabel(/Type Doomed Org/).fill("Doomed Org");
  await dialog.getByRole("button", { name: "Delete organization" }).click();
  await page.waitForURL(/\/app\/onboarding/);
});
