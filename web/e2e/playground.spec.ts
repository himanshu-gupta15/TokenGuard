import { expect, test } from "@playwright/test";
import { ownerWithOrg } from "./helpers";

test("the playground streams an answer and explains what happened", async ({ page }) => {
  const { orgId } = await ownerWithOrg(page, "Play Co");
  await page.goto(`/app/${orgId}/playground`);
  await page.getByLabel("Message").fill("Email me at asha@example.com about the invoice");
  await page.getByRole("button", { name: "Send" }).click();

  const transcript = page.getByTestId("transcript");
  await expect(transcript).toContainText("Email me at asha@example.com");
  // The side panel fills in from the final tokenguard event.
  await expect(page.getByText("miss", { exact: true })).toBeVisible();
  await expect(page.getByTestId("model-saw")).toContainText("[[PII_EMAIL_1]]");
  await expect(page.getByTestId("model-saw")).not.toContainText("asha@example.com");

  // The same question again, in a new conversation, is answered from the cache.
  await page.getByRole("button", { name: "Clear conversation" }).click();
  await page.getByLabel("Message").fill("Email me at asha@example.com about the invoice");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("hit-exact")).toBeVisible();

  // And it shows up in the usage logs, without the prompt.
  // Usage is written in the background (flushed about every second).
  await page.goto(`/app/${orgId}/usage`);
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByTestId("usage-row")).toHaveCount(2, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.locator("body")).not.toContainText("asha@example.com");
});
