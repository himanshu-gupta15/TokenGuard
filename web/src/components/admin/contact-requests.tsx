"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingRows, PageHeader } from "@/components/app/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { api, isApiError } from "@/lib/api";
import type { ContactRequest } from "@/lib/billing";
import { dateTime } from "@/lib/format";
import type { List } from "@/lib/types";

export function AdminContactRequests() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["super", "contact"], queryFn: () => api<List<ContactRequest>>("/api/super/contact-requests") });
  const mark = async (r: ContactRequest, status: ContactRequest["status"]) => {
    try {
      await api(`/api/super/contact-requests/${r.id}`, { method: "PATCH", body: { status } });
      await qc.invalidateQueries({ queryKey: ["super", "contact"] });
    } catch (err) {
      toast.error(isApiError(err) ? err.message : "Could not update the request.");
    }
  };
  return (
    <>
      <PageHeader title="Contact requests" description="Enterprise enquiries from the Contact sales form, newest first." />
      {list.isError ? (
        <ErrorState error={list.error} retry={() => list.refetch()} />
      ) : list.isPending ? (
        <LoadingRows />
      ) : list.data.data.length === 0 ? (
        <EmptyState title="No contact requests yet" />
      ) : (
        <ul className="space-y-3">
          {list.data.data.map((r) => (
            <li key={r.id} data-testid={`contact-${r.email}`} className="rounded-xl border p-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.company}</span>
                <span className="text-sm text-muted-foreground">
                  {r.name} · <a href={`mailto:${r.email}`} className="underline underline-offset-4">{r.email}</a>
                </span>
                {r.status === "new" ? <Badge variant="info">New</Badge> : <Badge variant="secondary">Handled</Badge>}
                <span className="ml-auto text-xs text-muted-foreground">{dateTime(r.created_at)}</span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                Team {r.team_size} · {r.monthly_requests} requests / month
              </p>
              <p className="mt-2 whitespace-pre-wrap text-sm">{r.message}</p>
              <div className="mt-3">
                <Button size="sm" variant="outline" onClick={() => void mark(r, r.status === "new" ? "handled" : "new")}>
                  {r.status === "new" ? "Mark handled" : "Mark as new"}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
