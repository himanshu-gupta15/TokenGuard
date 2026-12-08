"use client";
/**
 * SSO (Team plan, when the gateway runs with SSO_ENABLED): claim and verify an email domain with a
 * DNS TXT record, then connect an OIDC or SAML identity provider. Hidden when SSO is off.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { useOrg } from "@/components/app/org-context";
import { Confirm } from "@/components/app/confirm";
import { FormError } from "@/components/auth/auth-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api, isApiError } from "@/lib/api";
import type { SsoSettings as Sso } from "@/lib/billing";

const msg = (err: unknown, fallback: string) => (isApiError(err) ? err.message : fallback);

function Copy({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs">{value}</code>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-label={`Copy ${label}`}
        onClick={() => {
          void navigator.clipboard.writeText(value).then(() => toast.success("Copied."));
        }}
      >
        Copy
      </Button>
    </div>
  );
}

function ConnectionForm({ sso, onDone }: { sso: Sso; onDone: () => void }) {
  const org = useOrg();
  const qc = useQueryClient();
  const [type, setType] = useState<"oidc" | "saml">(sso.connection?.type ?? "oidc");
  const [f, setF] = useState({ display_name: sso.connection?.display_name ?? "", issuer: "", client_id: "", client_secret: "", idp_entity_id: "", sso_url: "", cert: "" });
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = useMutation({
    mutationFn: () =>
      api(`/api/app/orgs/${org.id}/sso/connection`, {
        method: "PUT",
        body:
          type === "oidc"
            ? { type, display_name: f.display_name, issuer: f.issuer, client_id: f.client_id, client_secret: f.client_secret }
            : { type, display_name: f.display_name, idp_entity_id: f.idp_entity_id, sso_url: f.sso_url, x509_certificates: [f.cert] },
      }),
    onSuccess: async () => {
      toast.success("SSO connection saved.");
      await qc.invalidateQueries({ queryKey: ["sso", org.id] });
      onDone();
    },
    onError: (err) => setError(msg(err, "Could not save the connection.")),
  });
  return (
    <form
      className="space-y-3 rounded-xl border bg-card p-5 shadow-xs"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        save.mutate();
      }}
    >
      <div role="radiogroup" aria-label="Protocol" className="flex gap-2">
        {(["oidc", "saml"] as const).map((t) => (
          <Button key={t} type="button" size="sm" role="radio" aria-checked={type === t} variant={type === t ? "default" : "outline"} onClick={() => setType(t)}>
            {t.toUpperCase()}
          </Button>
        ))}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="sso-name">Button label</Label>
        <Input id="sso-name" required maxLength={100} value={f.display_name} onChange={set("display_name")} placeholder="Acme Okta" />
      </div>
      {type === "oidc" ? (
        <>
          <div className="space-y-1.5">
            <Label htmlFor="sso-issuer">Issuer URL</Label>
            <Input id="sso-issuer" required type="url" value={f.issuer} onChange={set("issuer")} placeholder="https://acme.okta.com" />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="sso-client">Client ID</Label>
              <Input id="sso-client" required value={f.client_id} onChange={set("client_id")} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="sso-secret">Client secret</Label>
              <Input id="sso-secret" required type="password" autoComplete="off" value={f.client_secret} onChange={set("client_secret")} />
            </div>
          </div>
        </>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">In your identity provider, use these service provider settings:</p>
          <Copy value={sso.saml.acs_url} label="ACS URL" />
          <Copy value={sso.saml.entity_id} label="entity ID" />
          <div className="space-y-1.5">
            <Label htmlFor="sso-entity">IdP entity ID</Label>
            <Input id="sso-entity" required value={f.idp_entity_id} onChange={set("idp_entity_id")} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sso-url">IdP sign-in URL</Label>
            <Input id="sso-url" required type="url" value={f.sso_url} onChange={set("sso_url")} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sso-cert">Signing certificate (PEM)</Label>
            <Textarea id="sso-cert" required rows={4} className="font-mono text-xs" value={f.cert} onChange={set("cert")} placeholder="-----BEGIN CERTIFICATE-----" />
          </div>
        </>
      )}
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? "Saving…" : "Save connection"}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function SsoSettings() {
  const org = useOrg();
  const qc = useQueryClient();
  const owner = org.can("OWNER");
  const [domain, setDomain] = useState("");
  const [editing, setEditing] = useState(false);
  const sso = useQuery({
    queryKey: ["sso", org.id],
    queryFn: async () => {
      try {
        return await api<Sso>(`/api/app/orgs/${org.id}/sso`);
      } catch (err) {
        if (isApiError(err, 404)) return null; // SSO is not enabled on this deployment
        throw err;
      }
    },
    enabled: org.can("ADMIN"),
  });
  if (!org.can("ADMIN") || !sso.data) return null;
  const s = sso.data;
  const refresh = () => qc.invalidateQueries({ queryKey: ["sso", org.id] });
  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      toast.success(done);
      await refresh();
    } catch (err) {
      toast.error(msg(err, "That didn't work."));
    }
  };
  const verified = s.domains.some((d) => d.verified);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Single sign-on <Badge variant="outline">Team</Badge>
        </CardTitle>
        <CardDescription>People with an email at your verified domains sign in through your identity provider and join this organization as members.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {!s.available ? <p className="rounded-lg border bg-surface px-3 py-2 text-sm text-muted-foreground">SSO is part of the Team plan.</p> : null}
        <div className="space-y-2">
          <h3 className="text-sm font-medium">1. Verify your email domain</h3>
          {s.domains.map((d) => (
            <div key={d.id} className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center gap-2">
                <span className="font-medium">{d.domain}</span>
                {d.verified ? <Badge variant="success">Verified</Badge> : <Badge variant="outline">Not verified</Badge>}
                {owner ? (
                  <div className="ml-auto flex gap-1">
                    {!d.verified ? (
                      <Button size="sm" variant="outline" disabled={!s.available} onClick={() => void act(() => api(`/api/app/orgs/${org.id}/sso/domains/${d.id}/verify`, { method: "POST" }), `${d.domain} is verified.`)}>
                        Verify
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void act(() => api(`/api/app/orgs/${org.id}/sso/domains/${d.id}`, { method: "DELETE" }), "Domain removed.")}>
                      Remove
                    </Button>
                  </div>
                ) : null}
              </div>
              {!d.verified ? (
                <div className="space-y-1 text-xs text-muted-foreground">
                  <p>Add this TXT record at your DNS provider, then press Verify:</p>
                  <Copy value={d.txt_name} label="record name" />
                  <Copy value={d.txt_value} label="record value" />
                </div>
              ) : null}
            </div>
          ))}
          {owner && s.available ? (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void act(() => api(`/api/app/orgs/${org.id}/sso/domains`, { method: "POST", body: { domain } }), "Domain added. Now add the TXT record.").then(() => setDomain(""));
              }}
            >
              <Input aria-label="Email domain" placeholder="example.com" value={domain} onChange={(e) => setDomain(e.target.value)} className="max-w-xs" />
              <Button type="submit" variant="outline" disabled={domain.trim() === ""}>
                Add domain
              </Button>
            </form>
          ) : null}
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">2. Connect your identity provider</h3>
          {s.connection && !editing ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
              <span className="font-medium">{s.connection.display_name}</span>
              <Badge variant="outline">{s.connection.type.toUpperCase()}</Badge>
              {s.connection.enabled ? <Badge variant="success">On</Badge> : <Badge variant="outline">Off</Badge>}
              {owner ? (
                <div className="ml-auto flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
                    Edit
                  </Button>
                  <Confirm
                    trigger={
                      <Button size="sm" variant="ghost" className="text-destructive">
                        Remove
                      </Button>
                    }
                    title="Remove the SSO connection?"
                    body="People can no longer sign in through your identity provider. Their accounts and memberships stay."
                    action="Remove"
                    onConfirm={() => act(() => api(`/api/app/orgs/${org.id}/sso/connection`, { method: "DELETE" }), "SSO connection removed.")}
                  />
                </div>
              ) : null}
            </div>
          ) : editing ? (
            <ConnectionForm sso={s} onDone={() => setEditing(false)} />
          ) : owner && s.available ? (
            <Button variant="outline" disabled={!verified} onClick={() => setEditing(true)}>
              {verified ? "Connect identity provider" : "Verify a domain first"}
            </Button>
          ) : (
            <p className="text-sm text-muted-foreground">Not connected.</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
