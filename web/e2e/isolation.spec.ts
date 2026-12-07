import { expect, test } from "@playwright/test";
import { createUser, ownerWithOrg, signIn } from "./helpers";

test("another org's pages and API are a 404", async ({ browser }) => {
  const a = await browser.newContext();
  const { orgId } = await ownerWithOrg(await a.newPage(), "Org A");

  const b = await browser.newContext();
  const page = await b.newPage();
  const other = await createUser();
  await signIn(page, other.email);
  await page.waitForURL(/\/app\/onboarding/);
  for (const path of ["", "/keys", "/settings"]) {
    await page.goto(`/app/${orgId}${path}`);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  }
  const status = await page.evaluate(async (id) => (await fetch(`/api/app/orgs/${id}/keys`)).status, orgId);
  expect(status).toBe(404);
  await a.close();
  await b.close();
});
