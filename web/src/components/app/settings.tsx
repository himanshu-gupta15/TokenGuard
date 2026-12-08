"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useMe } from "@/components/app/me-context";
import { useOrg } from "@/components/app/org-context";
import { PiiDetectors } from "@/components/billing/pii-detectors";
import { SsoSettings } from "@/components/billing/sso-settings";
import { ErrorState, LoadingRows, PageHeader } from "@/components/app/states";
import { FormError } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, isApiError } from "@/lib/api";
import { dateTime } from "@/lib/format";
import { signOutEverywhere } from "@/lib/firebase";
import type { AuditEntry, List } from "@/lib/types";

const message = (err: unknown, fallback: string) => (isApiError(err) ? err.message : fallback);

/** A destructive action that needs a typed confirmation. */
function TypeToConfirm({ title, body, expected, action, onConfirm }: { title: string; body: ReactNode; expected: string; action: string; onConfirm: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        setTyped("");
        setError(null);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="destructive">{action}</Button>
      </DialogTrigger>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            try {
              await onConfirm();
            } catch (err) {
              setError(message(err, "That didn't work."));
            } finally {
              setBusy(false);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription asChild>
              <div>{body}</div>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="confirm-text">
              Type <span className="font-mono font-semibold">{expected}</span> to confirm
            </Label>
            <Input id="confirm-text" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </div>
          <FormError message={error} />
          <DialogFooter>
            <Button type="submit" variant="destructive" disabled={typed !== expected || busy}>
              {busy ? "Deleting…" : action}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function OrgSettings() {
  const org = useOrg();
  const qc = useQueryClient();
  const router = useRouter();
  const admin = org.can("ADMIN");
  const [name, setName] = useState(org.name);
  const [budget, setBudget] = useState(org.monthly_budget_usd?.toString() ?? "");
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: object) => api(`/api/app/orgs/${org.id}`, { method: "PATCH", body }),
    onSuccess: async () => {
      toast.success("Organization saved.");
      await qc.invalidateQueries({ queryKey: ["me"] });
      router.refresh();
    },
    onError: (err) => setError(message(err, "Could not save.")),
  });
  return (
    <Card>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          const b = budget.trim() === "" ? null : Number(budget);
          if (b !== null && !(Number.isFinite(b) && b > 0)) return setError("The budget must be a positive number, or empty for none.");
          const body: { name?: string; monthly_budget_usd?: number | null } = {};
          if (name.trim() !== org.name) body.name = name.trim();
          if (b !== org.monthly_budget_usd) body.monthly_budget_usd = b;
          if (Object.keys(body).length === 0) return;
          save.mutate(body);
        }}
      >
        <CardHeader>
          <CardTitle>Organization</CardTitle>
          <CardDescription>When the monthly budget is reached, requests are rejected until the next month (UTC).</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="org-name">Name</Label>
            <Input id="org-name" required maxLength={100} disabled={!admin} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="org-budget">Monthly budget (USD)</Label>
            <Input id="org-budget" inputMode="decimal" placeholder="No budget" disabled={!admin} value={budget} onChange={(e) => setBudget(e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <FormError message={error} />
          </div>
        </CardContent>
        {admin ? (
          <CardFooter>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </CardFooter>
        ) : null}
      </form>
    </Card>
  );
}

function Profile() {
  const me = useMe();
  const qc = useQueryClient();
  const [name, setName] = useState(me.user.name ?? "");
  const save = useMutation({
    mutationFn: () => api(`/api/app/me`, { method: "PATCH", body: { name: name.trim() || null } }),
    onSuccess: async () => {
      toast.success("Profile saved.");
      await qc.invalidateQueries({ queryKey: ["me"] });
    },
    onError: (err) => toast.error(message(err, "Could not save.")),
  });
  return (
    <Card>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <CardHeader>
          <CardTitle>Your profile</CardTitle>
          <CardDescription>
            Signed in as {me.user.email}
            {me.user.email_verified ? "" : " (not verified)"}.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="max-w-sm space-y-1.5">
            <Label htmlFor="profile-name">Display name</Label>
            <Input id="profile-name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
        </CardContent>
        <CardFooter>
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

function AuditLog() {
  const org = useOrg();
  const audit = useQuery({ queryKey: ["audit", org.id], queryFn: () => api<List<AuditEntry>>(`/api/app/orgs/${org.id}/audit`) });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Audit log</CardTitle>
        <CardDescription>The last 200 changes to this organization.</CardDescription>
      </CardHeader>
      <CardContent>
        {audit.isError ? (
          <ErrorState error={audit.error} retry={() => audit.refetch()} />
        ) : audit.isPending ? (
          <LoadingRows rows={3} />
        ) : audit.data.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing yet.</p>
        ) : (
          <ul className="max-h-96 divide-y overflow-y-auto text-sm">
            {audit.data.data.map((a) => (
              <li key={a.id} className="flex flex-wrap justify-between gap-x-4 py-2">
                <span className="font-mono text-xs">{a.action}</span>
                <span className="text-xs text-muted-foreground">
                  {a.actor_type === "user" ? "member" : a.actor_type.replace("_", " ")} · {dateTime(a.created_at)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

export function Settings() {
  const org = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  return (
    <>
      <PageHeader title="Settings" description="Your organization, data protection, sign-in and profile." />
      <div className="space-y-6">
        <OrgSettings />
        <PiiDetectors />
        <SsoSettings />
        <Profile />
        {org.can("ADMIN") ? <AuditLog /> : null}
        <Card className="border-destructive/30">
          <CardHeader className="border-b border-destructive/15">
            <CardTitle className="text-destructive">Danger zone</CardTitle>
            <CardDescription>These can&apos;t be undone.</CardDescription>
          </CardHeader>
          <CardContent className="divide-y [&>*]:py-4 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
            {org.can("OWNER") ? (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <p className="font-medium">Delete this organization</p>
                  <p className="text-sm text-muted-foreground">All API keys stop working, its cache is purged, and members lose access.</p>
                </div>
                <TypeToConfirm
                  title={`Delete ${org.name}?`}
                  body="Every API key is revoked at once. Usage history is kept for billing records."
                  expected={org.name}
                  action="Delete organization"
                  onConfirm={async () => {
                    await api(`/api/app/orgs/${org.id}`, { method: "DELETE", body: { confirm_name: org.name } });
                    toast.success(`${org.name} was deleted.`);
                    await qc.invalidateQueries({ queryKey: ["me"] });
                    router.replace("/app");
                    router.refresh();
                  }}
                />
              </div>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="font-medium">Delete your account</p>
                <p className="text-sm text-muted-foreground">Organizations where you are the only member are deleted too. If you own one with other members, transfer it first.</p>
              </div>
              <TypeToConfirm
                title="Delete your account?"
                body="You are signed out everywhere and your sign-in is removed."
                expected="DELETE"
                action="Delete account"
                onConfirm={async () => {
                  await api(`/api/app/me`, { method: "DELETE", body: { confirm: "DELETE" } });
                  await signOutEverywhere().catch(() => undefined);
                  router.replace("/?account=deleted");
                  router.refresh();
                }}
              />
            </div>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
