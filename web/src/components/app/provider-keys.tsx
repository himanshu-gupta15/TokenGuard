"use client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, CircleX } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Confirm } from "@/components/app/confirm";
import { useMe } from "@/components/app/me-context";
import { useOrg } from "@/components/app/org-context";
import { ErrorState, LoadingRows, PageHeader, RoleNotice } from "@/components/app/states";
import { FormError } from "@/components/auth/auth-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, isApiError } from "@/lib/api";
import { ms } from "@/lib/format";
import type { List, ProviderKey } from "@/lib/types";

const PROVIDER_LABEL: Record<string, string> = { openai: "OpenAI", groq: "Groq", openrouter: "OpenRouter", gemini: "Google Gemini" };

interface TestResult {
  status: "ok" | "invalid_key" | "error" | "unreachable";
  http_status: number | null;
  latency_ms: number;
}

const TEST_TEXT: Record<TestResult["status"], string> = {
  ok: "The key works.",
  invalid_key: "The provider rejected this key.",
  error: "The provider returned an error.",
  unreachable: "The provider could not be reached.",
};

function ProviderCard({ pk }: { pk: ProviderKey }) {
  const org = useOrg();
  const me = useMe();
  const qc = useQueryClient();
  const admin = org.can("ADMIN");
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const label = PROVIDER_LABEL[pk.provider] ?? pk.provider;
  const refresh = () => qc.invalidateQueries({ queryKey: ["provider-keys", org.id] });
  const save = useMutation({
    mutationFn: (apiKey: string) => api(`/api/app/orgs/${org.id}/provider-keys/${pk.provider}`, { method: "PUT", body: { api_key: apiKey } }),
    onSuccess: async () => {
      setValue("");
      setResult(null);
      toast.success(`${label} key saved. Requests for ${label} models now use it.`);
      await refresh();
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not save the key."),
  });
  const test = useMutation({
    mutationFn: () => api<TestResult>(`/api/app/orgs/${org.id}/provider-keys/${pk.provider}/test`, { method: "POST" }),
    onSuccess: setResult,
    onError: (err) => toast.error(isApiError(err) ? err.message : "The test could not run."),
  });
  return (
    <Card data-testid={`provider-${pk.provider}`}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2.5">
          <span className="flex size-8 items-center justify-center rounded-lg border bg-surface font-mono text-xs font-semibold uppercase" aria-hidden>
            {label.slice(0, 2)}
          </span>
          {label} {pk.configured ? <Badge variant="brand">Your key</Badge> : <Badge variant="outline">Platform key</Badge>}
        </CardTitle>
        <CardDescription>{pk.configured ? <span className="font-mono">{pk.masked_key}</span> : "Not set: requests use the platform's key, if it has one."}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {result ? (
          <p role="status" className="flex items-center gap-2 text-sm">
            {result.status === "ok" ? <CheckCircle2 className="size-4 text-success" aria-hidden /> : result.status === "invalid_key" ? <CircleX className="size-4 text-destructive" aria-hidden /> : <CircleAlert className="size-4 text-warning" aria-hidden />}
            {TEST_TEXT[result.status]}
            <span className="text-muted-foreground">
              {result.http_status ? `HTTP ${result.http_status} · ` : ""}
              {ms(result.latency_ms)}
            </span>
          </p>
        ) : null}
        {admin ? (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              save.mutate(value.trim());
            }}
          >
            <Label htmlFor={`pk-${pk.provider}`}>{pk.configured ? "Replace key" : "Add your key"}</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input id={`pk-${pk.provider}`} type="password" autoComplete="off" spellCheck={false} placeholder="Paste the API key" value={value} onChange={(e) => setValue(e.target.value)} />
              <Button type="submit" disabled={save.isPending || value.trim().length < 8 || !me.user.email_verified}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
            </div>
            <FormError message={error} />
          </form>
        ) : null}
        {admin && pk.configured ? (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => test.mutate()} disabled={test.isPending}>
              {test.isPending ? "Testing…" : "Test key"}
            </Button>
            <Confirm
              trigger={
                <Button variant="ghost" size="sm" className="text-destructive">
                  Remove
                </Button>
              }
              title={`Remove your ${label} key?`}
              body={`Requests for ${label} models go back to the platform key, or fail if there is none.`}
              action="Remove key"
              onConfirm={async () => {
                try {
                  await api(`/api/app/orgs/${org.id}/provider-keys/${pk.provider}`, { method: "DELETE" });
                  setResult(null);
                  toast.success(`${label} key removed.`);
                  await refresh();
                } catch (err) {
                  toast.error(isApiError(err) ? err.message : "Could not remove the key.");
                }
              }}
            />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ProviderKeys() {
  const org = useOrg();
  const me = useMe();
  const keys = useQuery({ queryKey: ["provider-keys", org.id], queryFn: () => api<List<ProviderKey>>(`/api/app/orgs/${org.id}/provider-keys`) });
  return (
    <>
      <PageHeader title="Provider keys" description="Bring your own OpenAI, Groq, OpenRouter or Gemini key. Keys are encrypted at rest, shown masked, and never returned in full." />
      {!org.can("ADMIN") ? <RoleNotice>Only admins can change provider keys.</RoleNotice> : null}
      {org.can("ADMIN") && !me.user.email_verified ? <RoleNotice>Verify your email address to add provider keys.</RoleNotice> : null}
      <div className="mt-5 grid gap-4 lg:grid-cols-2">
        {keys.isError ? (
          <div className="lg:col-span-2">
            <ErrorState error={keys.error} retry={() => keys.refetch()} />
          </div>
        ) : keys.isPending ? (
          <div className="lg:col-span-2">
            <LoadingRows rows={3} />
          </div>
        ) : (
          keys.data.data.map((pk) => <ProviderCard key={pk.provider} pk={pk} />)
        )}
      </div>
    </>
  );
}
