import { expect, test } from "./fixtures";

test("the public demo works without signing in, with redaction and caching", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Try it live" }).click();
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByRole("heading", { name: "Try TokenGuard live" })).toBeVisible();
  // No system prompt in the demo.
  await expect(page.getByLabel("System prompt (optional)")).toHaveCount(0);

  // Unique per run: the dev gateway (and its demo org's cache) is reused between runs.
  const question = `Write to asha@example.com about ticket ${Date.now().toString(36)}`;
  await page.getByLabel("Message").fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("transcript")).toContainText(question);
  await expect(page.getByText("miss", { exact: true })).toBeVisible();
  await expect(page.getByTestId("model-saw")).toContainText("[[PII_EMAIL_1]]");
  await expect(page.getByTestId("model-saw")).not.toContainText("asha@example.com");

  await page.getByRole("button", { name: "Clear conversation" }).click();
  await page.getByLabel("Message").fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("hit-exact")).toBeVisible();
});

test("the demo blocks a conversation over the length cap before sending", async ({ page }) => {
  await page.goto("/demo");
  await page.getByLabel("Message").fill("x".repeat(2001));
  await expect(page.getByText(/clear it to keep going/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
});
