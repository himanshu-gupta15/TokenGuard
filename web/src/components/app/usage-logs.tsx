"use client";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { useOrg } from "@/components/app/org-context";
import { EmptyState, ErrorState, LoadingRows, PageHeader } from "@/components/app/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { dateTime, ms, num, usd } from "@/lib/format";
import type { ApiKey, List, UsagePage, UsageRow } from "@/lib/types";

const ANY = "any";

interface Filters {
  range: "24h" | "7d" | "30d";
  status: string;
  cache: string;
  key: string;
  model: string;
  provider: string;
}

const STATUS_BADGE: Record<UsageRow["status"], { label: string; variant: "success" | "destructive" | "outline" }> = {
  ok: { label: "ok", variant: "success" },
  error: { label: "error", variant: "destructive" },
  upstream_failed_midstream: { label: "failed mid-stream", variant: "destructive" },
  server_shutdown: { label: "shutdown", variant: "destructive" },
  rejected: { label: "rejected", variant: "outline" },
  client_cancelled: { label: "cancelled", variant: "outline" },
};

function FilterSelect({ id, label, value, onChange, options }: { id: string; label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([v, l]) => (
            <SelectItem key={v} value={v}>
              {l}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function toParams(f: Filters, cursor: string | null): string {
  const p = new URLSearchParams({ range: f.range, limit: "50" });
  if (f.status !== ANY) p.set("status", f.status);
  if (f.cache !== ANY) p.set("cache", f.cache);
  if (f.key !== ANY) p.set("key_id", f.key);
  if (f.model.trim()) p.set("model", f.model.trim());
  if (f.provider.trim()) p.set("provider", f.provider.trim());
  if (cursor) p.set("cursor", cursor);
  return p.toString();
}

export function UsageLogs() {
  const org = useOrg();
  const [filters, setFilters] = useState<Filters>({ range: "24h", status: ANY, cache: ANY, key: ANY, model: "", provider: "" });
  // Text filters apply on submit, not on every keystroke.
  const [draft, setDraft] = useState({ model: "", provider: "" });
  const keys = useQuery({ queryKey: ["keys", org.id], queryFn: () => api<List<ApiKey>>(`/api/app/orgs/${org.id}/keys`) });
  const logs = useInfiniteQuery({
    queryKey: ["usage", org.id, filters],
    queryFn: ({ pageParam }) => api<UsagePage>(`/api/app/orgs/${org.id}/usage?${toParams(filters, pageParam)}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = logs.data?.pages.flatMap((p) => p.data) ?? [];
  const keyName = new Map((keys.data?.data ?? []).map((k) => [k.id, k.name]));
  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  return (
    <>
      <PageHeader
        title="Usage logs"
        description="Every request, newest first. Logs hold counts, timings and costs; prompts and responses are never stored."
        actions={
          <Button variant="outline" onClick={() => logs.refetch()} disabled={logs.isFetching}>
            <RefreshCw className={logs.isFetching ? "animate-spin" : undefined} aria-hidden /> Refresh
          </Button>
        }
      />
      <div className="mb-5 grid gap-3 rounded-xl border bg-surface p-4 sm:grid-cols-3 lg:grid-cols-6">
        <FilterSelect id="f-range" label="Range" value={filters.range} onChange={(v) => set({ range: v as Filters["range"] })} options={[["24h", "Last 24 hours"], ["7d", "Last 7 days"], ["30d", "Last 30 days"]]} />
        <FilterSelect id="f-status" label="Status" value={filters.status} onChange={(v) => set({ status: v })} options={[[ANY, "Any status"], ["ok", "OK"], ["errors", "Errors"], ["rejected", "Rejected"], ["cancelled", "Cancelled"]]} />
        <FilterSelect id="f-cache" label="Cache" value={filters.cache} onChange={(v) => set({ cache: v })} options={[[ANY, "Any"], ["hit-exact", "Exact hit"], ["hit-semantic", "Semantic hit"], ["miss", "Miss"], ["bypass", "Bypass"], ["none", "Not used"]]} />
        <FilterSelect id="f-key" label="Key" value={filters.key} onChange={(v) => set({ key: v })} options={[[ANY, "Any key"], ...(keys.data?.data ?? []).map((k): [string, string] => [k.id, k.name])]} />
        <form
          className="contents"
          onSubmit={(e) => {
            e.preventDefault();
            set(draft);
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="f-model">Model</Label>
            <Input id="f-model" placeholder="e.g. auto" value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} onBlur={() => set(draft)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="f-provider">Provider</Label>
            <Input id="f-provider" placeholder="e.g. openai" value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value })} onBlur={() => set(draft)} />
          </div>
          <button type="submit" className="sr-only">
            Apply filters
          </button>
        </form>
      </div>
      {logs.isError ? (
        <ErrorState error={logs.error} retry={() => logs.refetch()} />
      ) : logs.isPending ? (
        <LoadingRows rows={6} />
      ) : rows.length === 0 ? (
        <EmptyState title="No requests match" body="Send a request with one of your API keys or from the playground, or widen the filters." />
      ) : (
        <>
          <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead className="hidden md:table-cell">Key</TableHead>
                  <TableHead>Cache</TableHead>
                  <TableHead className="text-right">Tokens</TableHead>
                  <TableHead className="text-right">Latency</TableHead>
                  <TableHead className="text-right">Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const badge = STATUS_BADGE[r.status];
                  return (
                    <TableRow key={r.request_id} data-testid="usage-row">
                      <TableCell className="whitespace-nowrap text-xs">
                        <span title={r.request_id}>{dateTime(r.timestamp)}</span>
                      </TableCell>
                      <TableCell>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {r.error_code ? <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">{r.error_code}</p> : null}
                      </TableCell>
                      <TableCell className="text-xs">
                        <span className="font-medium">{r.requested_model}</span>
                        {r.final_model && r.final_model !== r.requested_model ? <span className="text-muted-foreground"> → {r.final_model}</span> : null}
                        <p className="text-muted-foreground">
                          {r.provider || "—"}
                          {r.route_tier ? ` · ${r.route_tier}` : ""}
                          {r.fallback ? " · fallback" : ""}
                          {r.retries > 0 ? ` · ${r.retries} retr${r.retries === 1 ? "y" : "ies"}` : ""}
                        </p>
                      </TableCell>
                      <TableCell className="hidden text-xs md:table-cell">{keyName.get(r.key_id) ?? <span className="font-mono">{r.key_prefix}</span>}</TableCell>
                      <TableCell className="text-xs">
                        <span className={r.cache_status.startsWith("hit") ? "rounded-full bg-brand-soft px-2 py-0.5 font-medium text-brand" : "text-muted-foreground"}>{r.cache_status}</span>
                        {r.similarity !== null ? <span className="text-muted-foreground"> ({r.similarity.toFixed(3)})</span> : null}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {num(r.prompt_tokens)} / {num(r.completion_tokens)}
                        {r.usage_estimated ? <span title="Estimated"> ~</span> : null}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{ms(r.latency_ms)}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {usd(r.cost_usd)}
                        {r.cost_saved_usd > 0 ? <p className="text-success">saved {usd(r.cost_saved_usd)}</p> : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
            <span aria-live="polite">{num(rows.length)} shown</span>
            {logs.hasNextPage ? (
              <Button variant="outline" onClick={() => logs.fetchNextPage()} disabled={logs.isFetchingNextPage}>
                {logs.isFetchingNextPage ? "Loading…" : "Load older"}
              </Button>
            ) : (
              <span>End of results</span>
            )}
          </div>
        </>
      )}
    </>
  );
}
