/**
 * Phase 11 in the browser: pricing toggle, upgrade through (a stand-in for) Razorpay Checkout with
 * the gateway's mock Razorpay sending the signed webhooks, invoices, custom PII detectors with the
 * live regex test, and the Enterprise contact form reaching the super-admin inbox.
 *
 * checkout.razorpay.com is never contacted: the test serves a stub checkout.js that records the
 * options it was opened with. "Paying" asks the mock Razorpay (npm run dev:memory) to move the
 * subscription along, which posts signed webhooks to the gateway, as Razorpay would.
 */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { createUser, ownerWithOrg, setSuperAdmin, signIn, uniqueEmail } from "./helpers";

const MOCK_RAZORPAY = "http://127.0.0.1:9092";

const STUB_CHECKOUT = `
window.Razorpay = function (options) {
  this.open = function () { window.__rzp = options; window.__rzpOpened = true; };
};`;

async function stubCheckout(page: Page): Promise<void> {
  await page.route("https://checkout.razorpay.com/**", (route) => route.fulfill({ status: 200, contentType: "application/javascript", body: STUB_CHECKOUT }));
}

/** Opens checkout from the billing page, pays at the mock, then fires Checkout's success callback. */
async function upgrade(page: Page, orgId: string, interval: "monthly" | "yearly"): Promise<void> {
  await stubCheckout(page);
  await page.goto(`/app/${orgId}/billing?interval=${interval}`);
  await expect(page.getByText("Razorpay test mode")).toBeVisible();
  await page.getByRole("button", { name: /Upgrade to Team/ }).click();
  await page.waitForFunction(() => (window as unknown as { __rzpOpened?: boolean }).__rzpOpened === true);
  const subId = await page.evaluate(() => (window as unknown as { __rzp: { subscription_id: string } }).__rzp.subscription_id);
  expect(subId).toMatch(/^sub_/);
  // Until the webhook arrives the org is still Free, whatever the browser says.
  const res = await fetch(`${MOCK_RAZORPAY}/__mock/subscriptions/${subId}/pay`, { method: "POST" });
  expect(res.ok).toBe(true);
  await page.evaluate((id) => {
    const w = window as unknown as { __rzp: { handler: (r: object) => void } };
    w.__rzp.handler({ razorpay_payment_id: "pay_stub", razorpay_subscription_id: id, razorpay_signature: "not-checked" });
  }, subId);
}

test("pricing: monthly/yearly toggle with the saving, Team and Enterprise calls to action", async ({ page }) => {
  await page.goto("/pricing");
  const team = page.getByTestId("plan-team");
  await expect(team).toContainText("₹1,499");
  await expect(team).toContainText("/ month");
  await expect(page.getByText("Coming soon")).toHaveCount(0);
  await expect(page.getByText(/billed by your provider, on your own keys/)).toBeVisible();
  await page.getByRole("radio", { name: /Yearly/ }).click();
  await expect(team).toContainText("₹14,990");
  await expect(team).toContainText("You save ₹2,998 a year");
  await expect(page.getByRole("radio", { name: /Yearly/ })).toContainText("save 16%");
  await expect(page.getByTestId("plan-enterprise")).toContainText("Custom");
  await expect(page.getByTestId("plan-enterprise").getByRole("link", { name: "Contact sales" })).toHaveAttribute("href", "/contact");
  // Signed out, "Upgrade to Team" goes to sign-in and remembers where to go next.
  await team.getByRole("link", { name: "Upgrade to Team" }).click();
  await page.waitForURL(/\/signin\?next=/);
  expect(decodeURIComponent(new URL(page.url()).searchParams.get("next") ?? "")).toBe("/app/upgrade?interval=yearly");
});

test("upgrade: sign in from pricing, pay in checkout, Team after the webhook, invoice, cancel", async ({ page }) => {
  const { orgId } = await ownerWithOrg(page, "Billing Co");
  await page.goto("/pricing");
  await page.getByTestId("plan-team").getByRole("link", { name: "Upgrade to Team" }).click();
  await page.waitForURL(new RegExp(`/app/${orgId}/billing\\?interval=monthly`));

  await upgrade(page, orgId, "monthly");
  await expect(page.getByText("Your organization is now on Team.")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("current-plan")).toContainText("Team plan");
  await expect(page.getByText(/Renews on .* for ₹1,499 \(monthly\)/)).toBeVisible();

  // Invoice download.
  const invoice = page.getByRole("link", { name: /^TG-\d{4}-\d{6}$/ });
  await expect(invoice).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), invoice.click()]);
  expect(download.suggestedFilename()).toMatch(/^TG-\d{4}-\d{6}\.pdf$/);

  // Switch to yearly at renewal, then undo.
  await page.getByRole("button", { name: "Switch to yearly at renewal" }).click();
  await expect(page.getByText(/Switching to yearly billing at the next renewal/)).toBeVisible();
  await page.getByRole("button", { name: "Keep monthly billing" }).click();
  await expect(page.getByText(/Switching to yearly/)).toHaveCount(0);

  // Cancel at period end: still Team.
  await page.getByRole("button", { name: "Cancel subscription" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel subscription" }).click();
  await expect(page.getByText(/Cancelled\. You keep Team until .*, then move to Free\./)).toBeVisible();
});

test("custom PII detectors: live RE2 test before saving (Team)", async ({ page }) => {
  const { orgId } = await ownerWithOrg(page, "Detector Co");
  await page.goto(`/app/${orgId}/settings`);
  await expect(page.getByText("Custom detectors are part of the Team plan.")).toBeVisible();
  await upgrade(page, orgId, "yearly");
  await expect(page.getByText("Your organization is now on Team.")).toBeVisible({ timeout: 20_000 });

  await page.goto(`/app/${orgId}/settings`);
  await page.getByRole("button", { name: "Add detector" }).click();
  await page.locator("#det-name").fill("Employee ID");
  await expect(page.getByText("[[PII_CUSTOM_EMPLOYEE_ID_1]]")).toBeVisible();
  await page.getByLabel("Should match (one per line)").fill("Badge EMP-12345");
  await page.getByLabel("Should not match (one per line)").fill("EMP-12");
  const result = page.getByTestId("detector-test");
  // RE2 rejects lookarounds: the error shows and saving stays off.
  await page.getByLabel("Pattern (RE2 regular expression)").fill("EMP-(?=\\d)");
  await expect(result).toContainText(/invalid|not supported|RE2/i);
  await expect(page.getByRole("button", { name: "Add detector" })).toBeDisabled();
  // A pattern that also matches the negative example fails.
  await page.getByLabel("Pattern (RE2 regular expression)").fill("EMP-\\d+");
  await expect(result).toContainText("Some examples do not behave as expected.");
  await page.getByLabel("Pattern (RE2 regular expression)").fill("EMP-\\d{5}");
  await expect(result).toContainText("All examples pass.");
  await page.getByRole("button", { name: "Add detector" }).click();
  await expect(page.getByText("Detector added.")).toBeVisible();
  await expect(page.getByText("EMPLOYEE_ID", { exact: true })).toBeVisible();
});

test("contact sales: the request reaches the super-admin inbox; the honeypot stays hidden", async ({ page, browser }) => {
  const email = uniqueEmail("buyer");
  await page.goto("/contact");
  await expect(page.locator("#c-website")).not.toBeInViewport();
  await page.getByLabel("Name").fill("Asha Buyer");
  await page.getByLabel("Work email").fill(email);
  await page.getByLabel("Company").fill("Big Buyer Ltd");
  await page.getByLabel("Team size").selectOption("201-1000");
  await page.getByLabel("Expected monthly requests").selectOption("10M-100M");
  await page.getByLabel("Message").fill("We need SSO and on-prem.");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Thanks, we got your message.")).toBeVisible();

  const admin = await createUser({ name: "Root" });
  await setSuperAdmin(admin.uid, true);
  const ctx = await browser.newContext();
  const adminPage = await ctx.newPage();
  await signIn(adminPage, admin.email, "/admin/contact");
  await adminPage.waitForURL(/\/admin\/contact/);
  const row = adminPage.getByTestId(`contact-${email}`);
  await expect(row).toContainText("Big Buyer Ltd");
  await expect(row).toContainText("We need SSO and on-prem.");
  await row.getByRole("button", { name: "Mark handled" }).click();
  await expect(row).toContainText("Handled");
  await ctx.close();
});
