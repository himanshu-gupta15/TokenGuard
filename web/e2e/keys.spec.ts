import { expect, test } from "@playwright/test";
import { ownerWithOrg } from "./helpers";

test("an API key is shown once, works against /v1, and stops working when revoked", async ({ page }) => {
  const { orgId } = await ownerWithOrg(page, "Keys Inc");
  await page.goto(`/app/${orgId}/keys`);
  await expect(page.getByText("No API keys yet")).toBeVisible();

  await page.getByRole("button", { name: "Create key" }).click();
  await page.getByLabel("Name").fill("backend");
  await page.getByLabel("Requests / min").fill("100");
  await page.getByRole("button", { name: "Create key" }).last().click();
  const shown = page.getByTestId("new-key");
  await expect(shown).toBeVisible();
  const key = (await shown.textContent())?.trim() ?? "";
  expect(key).toMatch(/^tg_/);
  await page.getByRole("button", { name: "I've stored it" }).click();

  // Only the prefix is shown afterwards, also after a reload.
  const row = page.getByTestId("key-backend");
  await expect(row).toContainText("100 rpm");
  await page.reload();
  await expect(page.getByTestId("key-backend")).toBeVisible();
  await expect(page.getByText(key)).toHaveCount(0);

  const call = () => page.request.post("http://127.0.0.1:8787/v1/chat/completions", { headers: { authorization: `Bearer ${key}` }, data: { model: "mock-small", messages: [{ role: "user", content: "hi" }] } });
  expect((await call()).status()).toBe(200);

  await page.getByTestId("key-backend").getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Revoke key" }).click();
  await expect(page.getByTestId("key-backend")).toContainText("Revoked");
  expect((await call()).status()).toBe(401);
});
