"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingRows, PageHeader } from "@/components/app/states";
import { FormError } from "@/components/auth/auth-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, isApiError } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { PROVIDERS, type List, type ModelPrice } from "@/lib/types";

const perM = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;

function AddPrice() {
  const qc = useQueryClient();
  const [form, setForm] = useState({ provider: "openai", upstream_model: "", input: "", output: "", effective_from: "" });
  const [error, setError] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: (body: object) => api<ModelPrice>("/api/super/prices", { method: "POST", body }),
    onSuccess: async (p) => {
      toast.success(`New price for ${p.upstream_model} from ${dateTime(p.effective_from)}.`);
      setForm({ ...form, upstream_model: "", input: "", output: "", effective_from: "" });
      await qc.invalidateQueries({ queryKey: ["super", "prices"] });
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not add the price."),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a price</CardTitle>
        <CardDescription>Prices are append-only: a new row takes effect from its start time, and costs already recorded never change.</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 lg:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            const input = Number(form.input);
            const output = Number(form.output);
            if (!(form.input.trim() && form.output.trim() && input >= 0 && output >= 0 && Number.isFinite(input) && Number.isFinite(output))) return setError("Prices must be numbers of dollars per million tokens.");
            add.mutate({
              provider: form.provider,
              upstream_model: form.upstream_model.trim(),
              input_per_mtok: input,
              output_per_mtok: output,
              ...(form.effective_from ? { effective_from: new Date(form.effective_from).toISOString() } : {}),
            });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="p-provider">Provider</Label>
            <Select value={form.provider} onValueChange={(v) => setForm({ ...form, provider: v })}>
              <SelectTrigger id="p-provider" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PROVIDERS.map((p) => (
                  <SelectItem key={p} value={p}>
                    {p}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="p-model">Upstream model</Label>
            <Input id="p-model" required value={form.upstream_model} onChange={(e) => setForm({ ...form, upstream_model: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="p-in">Input $ / 1M tokens</Label>
            <Input id="p-in" inputMode="decimal" required value={form.input} onChange={(e) => setForm({ ...form, input: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="p-out">Output $ / 1M tokens</Label>
            <Input id="p-out" inputMode="decimal" required value={form.output} onChange={(e) => setForm({ ...form, output: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="p-from">Effective from</Label>
            <Input id="p-from" type="datetime-local" value={form.effective_from} onChange={(e) => setForm({ ...form, effective_from: e.target.value })} />
          </div>
          <div className="flex items-center gap-3 sm:col-span-2 lg:col-span-5">
            <Button type="submit" disabled={add.isPending}>
              {add.isPending ? "Adding…" : "Add price"}
            </Button>
            <span className="text-xs text-muted-foreground">Empty start time means now.</span>
          </div>
          <div className="sm:col-span-2 lg:col-span-5">
            <FormError message={error} />
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

export function AdminPrices() {
  const prices = useQuery({ queryKey: ["super", "prices"], queryFn: () => api<List<ModelPrice>>("/api/super/prices") });
  // Fixed at mount, so "current" does not change between renders.
  const [now] = useState(() => Date.now());
  // Group the history per model: newest first; the current price is the newest one already in effect.
  const groups = new Map<string, ModelPrice[]>();
  for (const p of prices.data?.data ?? []) {
    const k = `${p.provider}/${p.upstream_model}`;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const sorted = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([k, list]) => [k, list.sort((a, b) => Date.parse(b.effective_from) - Date.parse(a.effective_from))] as const);
  return (
    <>
      <PageHeader title="Prices" description="What each upstream model costs. Used to compute the cost and savings of every request." />
      <div className="space-y-6">
        <AddPrice />
        {prices.isError ? (
          <ErrorState error={prices.error} retry={() => prices.refetch()} />
        ) : prices.isPending ? (
          <LoadingRows />
        ) : sorted.length === 0 ? (
          <EmptyState title="No prices yet" body="Requests to models without a price are recorded with a cost of zero and flagged." />
        ) : (
          <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead className="text-right">Input / 1M</TableHead>
                  <TableHead className="text-right">Output / 1M</TableHead>
                  <TableHead>Effective from</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.map(([key, list]) => {
                  const current = list.find((p) => Date.parse(p.effective_from) <= now);
                  return list.map((p, i) => (
                    <TableRow key={p.id} className={i > 0 ? "text-muted-foreground" : undefined}>
                      <TableCell className="font-mono text-xs">
                        {i === 0 ? key : <span className="pl-4">↳ earlier</span>}
                        {p === current ? (
                          <Badge variant="secondary" className="ml-2">
                            current
                          </Badge>
                        ) : Date.parse(p.effective_from) > now ? (
                          <Badge variant="outline" className="ml-2">
                            scheduled
                          </Badge>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{perM(p.input_per_mtok)}</TableCell>
                      <TableCell className="text-right tabular-nums">{perM(p.output_per_mtok)}</TableCell>
                      <TableCell className="text-xs">{dateTime(p.effective_from)}</TableCell>
                    </TableRow>
                  ));
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
    </>
  );
}
