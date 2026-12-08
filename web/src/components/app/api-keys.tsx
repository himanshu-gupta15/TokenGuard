"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/code-block";
import { Confirm } from "@/components/app/confirm";
import { useMe } from "@/components/app/me-context";
import { useOrg } from "@/components/app/org-context";
import { EmptyState, ErrorState, LoadingRows, PageHeader, RoleNotice } from "@/components/app/states";
import { FormError } from "@/components/auth/auth-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, isApiError } from "@/lib/api";
import { dateTime, num, usd } from "@/lib/format";
import type { ApiKey, List } from "@/lib/types";

/** "" → null; anything else must be a positive number. */
const optionalNumber = (v: string): number | null | "invalid" => {
  if (v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : "invalid";
};

interface LimitsForm {
  rpm: string;
  tpm: string;
  budget: string;
}

function LimitsFields({ value, onChange }: { value: LimitsForm; onChange: (v: LimitsForm) => void }) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <div className="space-y-1.5">
        <Label htmlFor="k-rpm">Requests / min</Label>
        <Input id="k-rpm" inputMode="numeric" placeholder="default" value={value.rpm} onChange={(e) => onChange({ ...value, rpm: e.target.value })} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="k-tpm">Tokens / min</Label>
        <Input id="k-tpm" inputMode="numeric" placeholder="default" value={value.tpm} onChange={(e) => onChange({ ...value, tpm: e.target.value })} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="k-budget">Budget $ / month</Label>
        <Input id="k-budget" inputMode="decimal" placeholder="none" value={value.budget} onChange={(e) => onChange({ ...value, budget: e.target.value })} />
      </div>
    </div>
  );
}

function parseLimits(v: LimitsForm): { rpm_limit: number | null; tpm_limit: number | null; monthly_budget_usd: number | null } | string {
  const rpm = optionalNumber(v.rpm);
  const tpm = optionalNumber(v.tpm);
  const budget = optionalNumber(v.budget);
  if (rpm === "invalid" || tpm === "invalid" || budget === "invalid") return "Limits must be positive numbers, or empty for none.";
  if ((rpm !== null && !Number.isInteger(rpm)) || (tpm !== null && !Number.isInteger(tpm))) return "Rate limits must be whole numbers.";
  return { rpm_limit: rpm, tpm_limit: tpm, monthly_budget_usd: budget };
}

function CreateKeyDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const org = useOrg();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [models, setModels] = useState("");
  const [limits, setLimits] = useState<LimitsForm>({ rpm: "", tpm: "", budget: "" });
  const [created, setCreated] = useState<ApiKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: (body: object) => api<ApiKey>(`/api/app/orgs/${org.id}/keys`, { method: "POST", body }),
    onSuccess: (k) => {
      setCreated(k);
      void qc.invalidateQueries({ queryKey: ["keys", org.id] });
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not create the key."),
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      // Forget the plaintext as soon as the dialog closes.
      setCreated(null);
      setName("");
      setModels("");
      setLimits({ rpm: "", tpm: "", budget: "" });
      setError(null);
    }
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        {created?.key ? (
          <>
            <DialogHeader>
              <DialogTitle>Copy your new key</DialogTitle>
              <DialogDescription>This is the only time it is shown. Store it in your secret manager now; if you lose it, revoke it and create a new one.</DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2 rounded-lg border bg-surface p-2">
              <code className="flex-1 break-all font-mono text-sm" data-testid="new-key">
                {created.key}
              </code>
              <CopyButton value={created.key} label="Copy API key" />
            </div>
            <DialogFooter>
              <Button onClick={() => close(false)}>I&apos;ve stored it</Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              const parsed = parseLimits(limits);
              if (typeof parsed === "string") return setError(parsed);
              create.mutate({
                name: name.trim(),
                allowed_models: models
                  .split(",")
                  .map((m) => m.trim())
                  .filter(Boolean),
                ...parsed,
              });
            }}
          >
            <DialogHeader>
              <DialogTitle>Create an API key</DialogTitle>
              <DialogDescription>Keys call /v1 as this organization. Leave limits empty to use the defaults.</DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="k-name">Name</Label>
              <Input id="k-name" required maxLength={200} placeholder="production backend" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="k-models">Allowed models</Label>
              <Input id="k-models" placeholder="all models (or e.g. gpt-4o-mini, auto)" value={models} onChange={(e) => setModels(e.target.value)} />
            </div>
            <LimitsFields value={limits} onChange={setLimits} />
            <FormError message={error} />
            <DialogFooter>
              <Button type="submit" disabled={create.isPending || !name.trim()}>
                {create.isPending ? "Creating…" : "Create key"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function EditLimitsDialog({ apiKey, onClose }: { apiKey: ApiKey; onClose: () => void }) {
  const org = useOrg();
  const qc = useQueryClient();
  const [limits, setLimits] = useState<LimitsForm>({ rpm: apiKey.rpm_limit?.toString() ?? "", tpm: apiKey.tpm_limit?.toString() ?? "", budget: apiKey.monthly_budget_usd?.toString() ?? "" });
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: object) => api<ApiKey>(`/api/app/orgs/${org.id}/keys/${apiKey.id}`, { method: "PATCH", body }),
    onSuccess: () => {
      toast.success("Limits saved. They apply on the next request.");
      void qc.invalidateQueries({ queryKey: ["keys", org.id] });
      onClose();
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not save."),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            const parsed = parseLimits(limits);
            if (typeof parsed === "string") return setError(parsed);
            save.mutate(parsed);
          }}
        >
          <DialogHeader>
            <DialogTitle>Limits for {apiKey.name}</DialogTitle>
            <DialogDescription>Empty means the gateway default (rate limits) or no budget.</DialogDescription>
          </DialogHeader>
          <LimitsFields value={limits} onChange={setLimits} />
          <FormError message={error} />
          <DialogFooter>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ApiKeys() {
  const org = useOrg();
  const me = useMe();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<ApiKey | null>(null);
  const keys = useQuery({ queryKey: ["keys", org.id], queryFn: () => api<List<ApiKey>>(`/api/app/orgs/${org.id}/keys`) });
  const admin = org.can("ADMIN");
  const canCreate = admin && me.user.email_verified && org.status === "active";
  const revoke = async (k: ApiKey) => {
    try {
      await api(`/api/app/orgs/${org.id}/keys/${k.id}/revoke`, { method: "POST" });
      toast.success(`Revoked ${k.name}. It stops working immediately.`);
      await qc.invalidateQueries({ queryKey: ["keys", org.id] });
    } catch (err) {
      toast.error(isApiError(err) ? err.message : "Could not revoke the key.");
    }
  };
  const list = keys.data?.data ?? [];
  return (
    <>
      <PageHeader
        title="API keys"
        description="Keys authenticate your apps against /v1. Only a short prefix is stored in readable form."
        actions={
          admin ? (
            <Button onClick={() => setCreating(true)} disabled={!canCreate} title={!me.user.email_verified ? "Verify your email first" : undefined}>
              <Plus aria-hidden /> Create key
            </Button>
          ) : null
        }
      />
      {!admin ? <RoleNotice>Members can see keys. Ask an admin to create or change them.</RoleNotice> : null}
      {admin && !me.user.email_verified ? <RoleNotice>Verify your email address to create API keys.</RoleNotice> : null}
      <div className="mt-5">
        {keys.isError ? (
          <ErrorState error={keys.error} retry={() => keys.refetch()} />
        ) : keys.isPending ? (
          <LoadingRows />
        ) : list.length === 0 ? (
          <EmptyState icon={KeyRound} title="No API keys yet" body="Create a key, then use it as the apiKey of the OpenAI SDK with baseURL pointing at TokenGuard." />
        ) : (
          <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Key</TableHead>
                  <TableHead className="hidden md:table-cell">Limits</TableHead>
                  <TableHead className="text-right">Spend this month</TableHead>
                  <TableHead className="hidden lg:table-cell">Created</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((k) => {
                  const revoked = k.revoked_at !== null;
                  return (
                    <TableRow key={k.id} data-testid={`key-${k.name}`}>
                      <TableCell className="font-medium">
                        <div className="flex items-center gap-2">
                          <span className="flex size-7 shrink-0 items-center justify-center rounded-md border bg-surface text-muted-foreground" aria-hidden><KeyRound className="size-3.5" /></span> {k.name}
                          {revoked ? <Badge variant="destructive">Revoked</Badge> : null}
                        </div>
                        {k.allowed_models.length > 0 ? <p className="mt-0.5 pl-9 text-xs text-muted-foreground">Models: {k.allowed_models.join(", ")}</p> : null}
                      </TableCell>
                      <TableCell><code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">{k.prefix}…</code></TableCell>
                      <TableCell className="hidden text-xs text-muted-foreground md:table-cell">
                        {k.rpm_limit ? `${num(k.rpm_limit)} rpm` : "default rpm"} · {k.tpm_limit ? `${num(k.tpm_limit)} tpm` : "default tpm"}
                        <br />
                        {k.monthly_budget_usd ? `budget ${usd(k.monthly_budget_usd)}` : "no budget"}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{usd(k.spent_usd_this_month ?? null)}</TableCell>
                      <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">{dateTime(k.created_at)}</TableCell>
                      <TableCell className="text-right">
                        {admin && !revoked ? (
                          <div className="flex justify-end gap-1">
                            <Button variant="ghost" size="sm" onClick={() => setEditing(k)}>
                              Limits
                            </Button>
                            <Confirm
                              trigger={
                                <Button variant="ghost" size="sm" className="text-destructive">
                                  Revoke
                                </Button>
                              }
                              title={`Revoke ${k.name}?`}
                              body="Apps using this key will get 401 errors from their next request. This can't be undone."
                              action="Revoke key"
                              onConfirm={() => revoke(k)}
                            />
                          </div>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </div>
      <CreateKeyDialog open={creating} onOpenChange={setCreating} />
      {editing ? <EditLimitsDialog apiKey={editing} onClose={() => setEditing(null)} /> : null}
    </>
  );
}
