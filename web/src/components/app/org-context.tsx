"use client";
import { createContext, use, useEffect, type ReactNode } from "react";
import type { OrgSummary, Role } from "@/lib/types";

const OrgContext = createContext<OrgSummary | null>(null);

const RANK: Record<Role, number> = { MEMBER: 0, ADMIN: 1, OWNER: 2 };
export const atLeast = (role: Role, needed: Role) => RANK[role] >= RANK[needed];

export function OrgProvider({ org, children }: { org: OrgSummary; children: ReactNode }) {
  useEffect(() => {
    document.cookie = `tg_last_org=${org.id}; path=/; max-age=31536000; samesite=lax`;
  }, [org.id]);
  return <OrgContext value={org}>{children}</OrgContext>;
}

export function useOrg(): OrgSummary & { can: (role: Role) => boolean; base: string } {
  const org = use(OrgContext);
  if (!org) throw new Error("useOrg outside OrgProvider");
  return { ...org, can: (r) => atLeast(org.role, r), base: `/app/${org.id}` };
}
