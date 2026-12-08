"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { Confirm } from "@/components/app/confirm";
import { EmptyState, ErrorState, LoadingRows, PageHeader } from "@/components/app/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, isApiError } from "@/lib/api";
import { dateTime, usd } from "@/lib/format";
import { PLAN_NAMES, type PlanId } from "@/lib/billing";
import type { AdminOrg, List } from "@/lib/types";
import { cn, nativeSelectClass } from "@/lib/utils";

export function AdminOrgs() {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  const orgs = useQuery({ queryKey: ["super", "orgs"], queryFn: () => api<List<AdminOrg>>("/api/super/orgs") });
  const setStatus = async (o: AdminOrg, status: AdminOrg["status"]) => {
    try {
      await api(`/api/super/orgs/${o.id}`, { method: "PATCH", body: { status } });
      toast.success(`${o.name} is ${status === "active" ? "enabled" : "disabled"}.`);
      await qc.invalidateQueries({ queryKey: ["super", "orgs"] });
    } catch (err) {
      toast.error(isApiError(err) ? err.message : "Could not change the status.");
    }
  };
  const setPlan = async (o: AdminOrg, plan: PlanId | null) => {
    try {
      await api(`/api/super/orgs/${o.id}/plan`, { method: "PATCH", body: { plan } });
      toast.success(`${o.name}: ${plan ? PLAN_NAMES[plan] : "plan from billing"}.`);
      await qc.invalidateQueries({ queryKey: ["super", "orgs"] });
    } catch (err) {
      toast.error(isApiError(err) ? err.message : "Could not change the plan.");
    }
  };
  const needle = q.trim().toLowerCase();
  const list = (orgs.data?.data ?? []).filter((o) => !needle || o.name.toLowerCase().includes(needle) || o.id.includes(needle));
  return (
    <>
      <PageHeader
        title="Organizations"
        description="Every organization on the platform. Disabling one rejects its API keys and playground at once."
        actions={<Input aria-label="Search organizations" placeholder="Search by name or id" value={q} onChange={(e) => setQ(e.target.value)} className="w-64" />}
      />
      {orgs.isError ? (
        <ErrorState error={orgs.error} retry={() => orgs.refetch()} />
      ) : orgs.isPending ? (
        <LoadingRows />
      ) : list.length === 0 ? (
        <EmptyState title={needle ? "No organization matches" : "No organizations yet"} />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Organization</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead className="hidden md:table-cell">Budget</TableHead>
                <TableHead className="hidden md:table-cell">Created</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((o) => (
                <TableRow key={o.id} data-testid={`org-${o.name}`}>
                  <TableCell>
                    <p className="font-medium">{o.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">{o.id}</p>
                  </TableCell>
                  <TableCell>
                    {o.deleted_at ? <Badge variant="outline">Deleted</Badge> : o.status === "active" ? <Badge variant="success">Active</Badge> : <Badge variant="destructive">Disabled</Badge>}
                  </TableCell>
                  <TableCell>
                    {o.deleted_at ? (
                      PLAN_NAMES[o.plan]
                    ) : (
                      <select
                        aria-label={`Plan for ${o.name}`}
                        className={cn(nativeSelectClass, "h-8 w-auto px-2")}
                        value={o.plan_override ?? ""}
                        onChange={(e) => void setPlan(o, e.target.value === "" ? null : (e.target.value as PlanId))}
                      >
                        <option value="">Billing ({PLAN_NAMES[o.billing_plan]})</option>
                        <option value="free">Free (override)</option>
                        <option value="team">Team (override)</option>
                        <option value="enterprise">Enterprise</option>
                      </select>
                    )}
                  </TableCell>
                  <TableCell className="hidden md:table-cell">{o.monthly_budget_usd ? usd(o.monthly_budget_usd) : "—"}</TableCell>
                  <TableCell className="hidden text-xs text-muted-foreground md:table-cell">{dateTime(o.created_at)}</TableCell>
                  <TableCell className="text-right">
                    {o.deleted_at ? null : o.status === "active" ? (
                      <Confirm
                        trigger={
                          <Button variant="ghost" size="sm" className="text-destructive">
                            Disable
                          </Button>
                        }
                        title={`Disable ${o.name}?`}
                        body="Its API keys and playground are rejected until you enable it again. Its members can still sign in and see their data."
                        action="Disable"
                        onConfirm={() => setStatus(o, "disabled")}
                      />
                    ) : (
                      <Button variant="outline" size="sm" onClick={() => void setStatus(o, "active")}>
                        Enable
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </>
  );
}
