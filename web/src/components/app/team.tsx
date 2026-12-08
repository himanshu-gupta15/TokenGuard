"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, isApiError } from "@/lib/api";
import { dateTime, relative, ROLE_LABEL } from "@/lib/format";
import type { Invite, List, Member, Role } from "@/lib/types";

const ROLES: Role[] = ["MEMBER", "ADMIN", "OWNER"];
const fail = (fallback: string) => (err: unknown): void => {
  toast.error(isApiError(err) ? err.message : fallback);
};

function InviteForm() {
  const org = useOrg();
  const me = useMe();
  const qc = useQueryClient();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("MEMBER");
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<Invite | null>(null);
  const create = useMutation({
    mutationFn: () => api<Invite>(`/api/app/orgs/${org.id}/invites`, { method: "POST", body: { email: email.trim(), role } }),
    onSuccess: async (inv) => {
      setLink(inv);
      setEmail("");
      await qc.invalidateQueries({ queryKey: ["invites", org.id] });
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not create the invite."),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Invite someone</CardTitle>
        <CardDescription>Invites last 7 days and can only be accepted by a verified account with this email address.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            setError(null);
            setLink(null);
            create.mutate();
          }}
        >
          <div className="flex-1 space-y-1.5">
            <Label htmlFor="inv-email">Email</Label>
            <Input id="inv-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teammate@company.com" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="inv-role">Role</Label>
            <Select value={role} onValueChange={(v) => setRole(v as Role)}>
              <SelectTrigger id="inv-role" className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ROLES.filter((r) => r !== "OWNER" || org.can("OWNER")).map((r) => (
                  <SelectItem key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button type="submit" disabled={create.isPending || !me.user.email_verified}>
            {create.isPending ? "Inviting…" : "Invite"}
          </Button>
        </form>
        <FormError message={error} />
        {link?.invite_url ? (
          <div className="space-y-1.5 rounded-lg border bg-surface p-3 text-sm" role="status">
            <p>{link.emailed ? `We emailed ${link.email}. You can also share this link:` : `Send this link to ${link.email}. It is shown only now:`}</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 break-all font-mono text-xs" data-testid="invite-link">
                {link.invite_url}
              </code>
              <CopyButton value={link.invite_url} label="Copy invite link" />
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function PendingInvites() {
  const org = useOrg();
  const qc = useQueryClient();
  const invites = useQuery({ queryKey: ["invites", org.id], queryFn: () => api<List<Invite>>(`/api/app/orgs/${org.id}/invites`) });
  if (invites.isError) return <ErrorState error={invites.error} retry={() => invites.refetch()} />;
  if (invites.isPending) return <LoadingRows rows={2} />;
  if (invites.data.data.length === 0) return <p className="text-sm text-muted-foreground">No pending invites.</p>;
  return (
    <ul className="divide-y rounded-xl border">
      {invites.data.data.map((i) => (
        <li key={i.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
          <div className="min-w-0">
            <p className="truncate font-medium">{i.email}</p>
            <p className="text-xs text-muted-foreground">
              {ROLE_LABEL[i.role]} · expires {relative(i.expires_at)}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              api(`/api/app/orgs/${org.id}/invites/${i.id}`, { method: "DELETE" })
                .then(() => qc.invalidateQueries({ queryKey: ["invites", org.id] }))
                .then(() => toast.success(`Invite for ${i.email} revoked.`), fail("Could not revoke the invite."))
            }
          >
            Revoke
          </Button>
        </li>
      ))}
    </ul>
  );
}

function TransferOwnership({ members }: { members: Member[] }) {
  const org = useOrg();
  const me = useMe();
  const router = useRouter();
  const qc = useQueryClient();
  const others = members.filter((m) => m.user_id !== me.user.id);
  const [target, setTarget] = useState("");
  const chosen = others.find((m) => m.user_id === target);
  if (others.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Transfer ownership</CardTitle>
        <CardDescription>The new owner gets full control. You become an admin.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 sm:flex-row">
        <Select value={target} onValueChange={setTarget}>
          <SelectTrigger className="sm:w-72" aria-label="New owner">
            <SelectValue placeholder="Choose a member" />
          </SelectTrigger>
          <SelectContent>
            {others.map((m) => (
              <SelectItem key={m.user_id} value={m.user_id}>
                {m.name ?? m.email}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Confirm
          trigger={
            <Button variant="outline" disabled={!chosen}>
              Transfer
            </Button>
          }
          title={`Make ${chosen?.name ?? chosen?.email ?? "them"} the owner?`}
          body="You will become an admin, and only the new owner can make you an owner again."
          action="Transfer ownership"
          onConfirm={async () => {
            try {
              await api(`/api/app/orgs/${org.id}/transfer-ownership`, { method: "POST", body: { user_id: target } });
              toast.success("Ownership transferred.");
              await qc.invalidateQueries();
              router.refresh();
            } catch (err) {
              fail("Could not transfer ownership.")(err);
            }
          }}
        />
      </CardContent>
    </Card>
  );
}

export function Team() {
  const org = useOrg();
  const me = useMe();
  const router = useRouter();
  const qc = useQueryClient();
  const members = useQuery({ queryKey: ["members", org.id], queryFn: () => api<List<Member>>(`/api/app/orgs/${org.id}/members`) });
  const admin = org.can("ADMIN");
  const owner = org.can("OWNER");
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["members", org.id] });
    await qc.invalidateQueries({ queryKey: ["me"] });
    router.refresh();
  };
  const setRole = (m: Member, role: Role) =>
    api(`/api/app/orgs/${org.id}/members/${m.user_id}`, { method: "PATCH", body: { role } })
      .then(refresh)
      .then(() => toast.success(`${m.name ?? m.email} is now ${ROLE_LABEL[role].toLowerCase()}.`), fail("Could not change the role."));
  const remove = async (m: Member) => {
    const self = m.user_id === me.user.id;
    try {
      await api(`/api/app/orgs/${org.id}/members/${m.user_id}`, { method: "DELETE" });
    } catch (err) {
      return fail("Could not remove the member.")(err);
    }
    if (self) {
      toast.success(`You left ${org.name}.`);
      await qc.invalidateQueries({ queryKey: ["me"] });
      router.replace("/app");
      router.refresh();
      return;
    }
    toast.success(`${m.name ?? m.email} was removed.`);
    await refresh();
  };
  const list = members.data?.data ?? [];
  return (
    <>
      <PageHeader title="Team" description="People in this organization and what they can do." />
      {!admin ? <RoleNotice>Only admins can invite people or change roles.</RoleNotice> : null}
      <div className="mt-4 space-y-6">
        {members.isError ? (
          <ErrorState error={members.error} retry={() => members.refetch()} />
        ) : members.isPending ? (
          <LoadingRows />
        ) : list.length === 0 ? (
          <EmptyState title="No members" />
        ) : (
          <div className="overflow-x-auto rounded-xl border bg-card shadow-xs">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead className="hidden md:table-cell">Joined</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((m) => {
                  const self = m.user_id === me.user.id;
                  // Owners manage everyone; admins manage non-owners.
                  const manageable = !self && admin && (owner || m.role !== "OWNER");
                  return (
                    <TableRow key={m.user_id} data-testid={`member-${m.email}`}>
                      <TableCell>
                        <p className="font-medium">
                          {m.name ?? m.email} {self ? <Badge variant="outline">You</Badge> : null}
                        </p>
                        {m.name ? <p className="text-xs text-muted-foreground">{m.email}</p> : null}
                      </TableCell>
                      <TableCell>
                        {manageable ? (
                          <Select value={m.role} onValueChange={(v) => void setRole(m, v as Role)}>
                            <SelectTrigger className="w-28" aria-label={`Role of ${m.email}`}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ROLES.filter((r) => r !== "OWNER" || owner).map((r) => (
                                <SelectItem key={r} value={r}>
                                  {ROLE_LABEL[r]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Badge variant={m.role === "OWNER" ? "default" : "secondary"}>{ROLE_LABEL[m.role]}</Badge>
                        )}
                      </TableCell>
                      <TableCell className="hidden text-xs text-muted-foreground md:table-cell">{dateTime(m.joined_at)}</TableCell>
                      <TableCell className="text-right">
                        {manageable || self ? (
                          <Confirm
                            trigger={
                              <Button variant="ghost" size="sm" className="text-destructive">
                                {self ? "Leave" : "Remove"}
                              </Button>
                            }
                            title={self ? `Leave ${org.name}?` : `Remove ${m.name ?? m.email}?`}
                            body={self ? "You lose access to this organization until someone invites you again." : "They lose access immediately. API keys they created keep working until revoked."}
                            action={self ? "Leave" : "Remove"}
                            onConfirm={() => remove(m)}
                          />
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
        {admin ? (
          <>
            <InviteForm />
            <section aria-labelledby="pending-invites" className="space-y-2">
              <h2 id="pending-invites" className="text-base font-semibold tracking-tight">
                Pending invites
              </h2>
              <PendingInvites />
            </section>
          </>
        ) : null}
        {owner && list.length > 1 ? <TransferOwnership members={list} /> : null}
      </div>
    </>
  );
}
