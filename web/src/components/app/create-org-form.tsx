"use client";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { FormError } from "@/components/auth/auth-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, isApiError } from "@/lib/api";
import type { OrgSummary } from "@/lib/types";

export function CreateOrgForm({ onCreated }: { onCreated?: () => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          const org = await api<OrgSummary>("/api/app/orgs", { method: "POST", body: { name } });
          await qc.invalidateQueries({ queryKey: ["me"] });
          onCreated?.();
          router.push(`/app/${org.id}`);
        } catch (err) {
          setError(isApiError(err) ? err.message : "Something went wrong.");
          setBusy(false);
        }
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="org-name">Organization name</Label>
        <Input id="org-name" className="h-10" required maxLength={100} placeholder="Acme Inc." value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <FormError message={error} />
      <Button type="submit" size="lg" className="w-full" disabled={busy || !name.trim()}>
        {busy ? "Creating…" : "Create organization"}
      </Button>
    </form>
  );
}
