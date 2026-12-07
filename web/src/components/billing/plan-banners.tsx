"use client";
/** Banners every member sees when the plan needs attention: failed payment, downgrade effects. */
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useOrg } from "@/components/app/org-context";
import { api } from "@/lib/api";
import type { OrgPlan } from "@/lib/billing";

const day = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

export function PlanBanners() {
  const org = useOrg();
  const plan = useQuery({ queryKey: ["plan", org.id], queryFn: () => api<OrgPlan>(`/api/app/orgs/${org.id}/plan`), staleTime: 60_000, retry: false });
  const p = plan.data;
  if (!p) return null;
  const owner = org.can("OWNER");
  const billing = (
    <Link href={`${org.base}/billing`} className="font-medium underline underline-offset-4">
      {owner ? "Update billing" : "Billing"}
    </Link>
  );
  const banners: { key: string; tone: "alert" | "warn"; body: React.ReactNode }[] = [];
  if (p.grace_until) {
    banners.push({
      key: "grace",
      tone: "alert",
      body: (
        <>
          The last payment for Team failed. Team stays on until {day(p.grace_until)}, then this organization moves to Free{owner ? "" : " (ask the owner to update the payment method)"}. {billing}
        </>
      ),
    });
  }
  if (p.retention.keep_until && p.retention.days > p.limits.retention_days) {
    banners.push({
      key: "retention",
      tone: "warn",
      body: (
        <>
          This organization is now on a plan with {p.limits.retention_days}-day usage log retention. Logs older than that will be deleted from {day(p.retention.keep_until)}. Export anything you need before then.
        </>
      ),
    });
  }
  if (p.over_member_limit) {
    banners.push({
      key: "members",
      tone: "warn",
      body: (
        <>
          This organization has {p.usage.members} members, more than the {p.limits.max_members} the Free plan allows. Everyone keeps access, but new invites are paused. {owner ? <>Upgrade to add people. {billing}</> : null}
        </>
      ),
    });
  }
  return (
    <>
      {banners.map((b) => (
        <div
          key={b.key}
          role={b.tone === "alert" ? "alert" : "status"}
          data-testid={`banner-${b.key}`}
          className={
            b.tone === "alert"
              ? "border-b bg-destructive/10 px-4 py-2 text-sm text-destructive"
              : "border-b bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
          }
        >
          {b.body}
        </div>
      ))}
    </>
  );
}
