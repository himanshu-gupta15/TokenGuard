import { expect, test } from "@playwright/test";
import { createUser, ownerWithOrg, signIn } from "./helpers";

test("invite, accept as another user, role limits and the last-owner rule", async ({ browser }) => {
  const ownerCtx = await browser.newContext();
  const owner = await ownerCtx.newPage();
  const { orgId } = await ownerWithOrg(owner, "Team Co");
  const member = await createUser({ name: "Max Member" });

  await owner.goto(`/app/${orgId}/team`);
  await owner.getByLabel("Email").fill(member.email);
  await owner.getByRole("button", { name: "Invite" }).click();
  const link = (await owner.getByTestId("invite-link").textContent())?.trim() ?? "";
  expect(link).toContain("/invite#token=");
  await expect(owner.getByText(member.email, { exact: true })).toBeVisible();

  // The invitee signs in and accepts.
  const memberCtx = await browser.newContext();
  const page = await memberCtx.newPage();
  await signIn(page, member.email, "/app");
  await page.waitForURL(/\/app\/onboarding/);
  await page.goto(link);
  await page.getByRole("button", { name: /Join|Accept/ }).click();
  await page.waitForURL(new RegExp(`/app/${orgId}`));

  // Members can look but not change keys, provider keys or the team.
  await page.goto(`/app/${orgId}/keys`);
  await expect(page.getByText("Members can see keys")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create key" })).toHaveCount(0);
  const forbidden = await page.evaluate(async (id) => {
    const csrf = document.cookie.match(/__Host-tg_csrf=([^;]+)/)?.[1] ?? "";
    const res = await fetch(`/api/app/orgs/${id}/keys`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": decodeURIComponent(csrf) }, body: JSON.stringify({ name: "sneaky" }) });
    return res.status;
  }, orgId);
  expect(forbidden).toBe(403);
  await page.goto(`/app/${orgId}/settings`);
  await expect(page.getByLabel("Name", { exact: true })).toBeDisabled();

  // The only owner cannot leave while others remain.
  await owner.goto(`/app/${orgId}/team`);
  await expect(owner.getByTestId(`member-${member.email}`)).toBeVisible();
  await owner.getByRole("button", { name: "Leave" }).click();
  await owner.getByRole("button", { name: "Leave" }).last().click();
  await expect(owner.getByText(/needs at least one owner/i)).toBeVisible();

  // Promote, then the member (now admin) sees the create button.
  await owner.getByLabel(`Role of ${member.email}`).click();
  await owner.getByRole("option", { name: "Admin" }).click();
  await expect(owner.getByText(/is now admin/)).toBeVisible();
  await page.goto(`/app/${orgId}/keys`);
  await expect(page.getByRole("button", { name: "Create key" })).toBeVisible();

  await ownerCtx.close();
  await memberCtx.close();
});
