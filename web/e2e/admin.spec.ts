import { expect, test } from "@playwright/test";
import { ownerWithOrg, setSuperAdmin } from "./helpers";

test("the super-admin area is a 404 until the claim is set", async ({ page }) => {
  const orgName = `Admin Target ${Date.now().toString(36)}`;
  const { uid, orgId } = await ownerWithOrg(page, orgName);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  expect(await page.evaluate(async () => (await fetch("/api/super/orgs")).status)).toBe(404);

  await setSuperAdmin(uid, true);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Organizations" })).toBeVisible();
  const row = page.getByTestId(`org-${orgName}`);
  await row.getByRole("button", { name: "Disable" }).click();
  await page.getByRole("button", { name: "Disable" }).last().click();
  await expect(row).toContainText("Disabled");

  // The org's own pages show it as disabled.
  await page.goto(`/app/${orgId}/playground`);
  await expect(page.getByText(/disabled/i).first()).toBeVisible();

  await page.goto("/admin/models");
  await expect(page.getByTestId("model-mock-fallback").getByTestId("route-row")).toHaveCount(2);
  await page.goto("/admin/prices");
  await expect(page.getByText("mock/mock-small")).toBeVisible();
  await page.goto("/admin/usage");
  await expect(page.getByRole("heading", { name: "Platform usage" })).toBeVisible();

  await setSuperAdmin(uid, false);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});
