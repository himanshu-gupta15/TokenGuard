"use client";
/**
 * Custom PII detectors (Team plan): a name, an RE2 regex and examples. The pattern is tested
 * live by the gateway (the same RE2 engine that redacts requests) while typing; saving is only
 * possible when every example behaves as declared.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";

/** `value`, once it has stopped changing for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
import { toast } from "sonner";
import { useOrg } from "@/components/app/org-context";
import { Confirm } from "@/components/app/confirm";
import { ErrorState, LoadingRows } from "@/components/app/states";
import { FormError } from "@/components/auth/auth-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api, isApiError } from "@/lib/api";
import type { Detector, DetectorList, DetectorTest } from "@/lib/billing";

const lines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 10);
const placeholderName = (name: string) => name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "NAME";

/** One example with its matches highlighted. */
function Example({ e }: { e: DetectorTest["examples"][number] }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  e.matches.forEach((m, i) => {
    if (m.start > at) parts.push(e.text.slice(at, m.start));
    parts.push(
      <mark key={i} className="rounded bg-primary/20 px-0.5 text-foreground">
        {e.text.slice(m.start, m.end)}
      </mark>,
    );
    at = m.end;
  });
  parts.push(e.text.slice(at));
  return (
    <li className="flex items-start gap-2 text-sm">
      <span aria-label={e.ok ? "passes" : "fails"} className={e.ok ? "text-green-600 dark:text-green-400" : "text-destructive"}>
        {e.ok ? "✓" : "✗"}
      </span>
      <span className="min-w-0 break-all font-mono">{parts}</span>
      <span className="ml-auto shrink-0 text-xs text-muted-foreground">{e.expected === "match" ? "should match" : "should not match"}</span>
    </li>
  );
}

function DetectorForm({ initial, onDone }: { initial?: Detector; onDone: () => void }) {
  const org = useOrg();
  const qc = useQueryClient();
  const [name, setName] = useState(initial?.name ?? "");
  const [pattern, setPattern] = useState(initial?.pattern ?? "");
  const [ci, setCi] = useState(initial?.case_insensitive ?? false);
  const [should, setShould] = useState((initial?.should_match ?? []).join("\n"));
  const [shouldNot, setShouldNot] = useState((initial?.should_not_match ?? []).join("\n"));
  const [error, setError] = useState<string | null>(null);
  // Live test (debounced) through the gateway: the same RE2 engine that redacts requests.
  const input = useDebounced(JSON.stringify({ pattern, case_insensitive: ci, should_match: lines(should), should_not_match: lines(shouldNot) }), 350);
  const live = useQuery({
    queryKey: ["pii-test", org.id, input],
    enabled: JSON.parse(input).pattern.trim() !== "",
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        return await api<DetectorTest>(`/api/app/orgs/${org.id}/pii-detectors/test`, { method: "POST", body: JSON.parse(input) as object, signal });
      } catch (err) {
        return { valid: false, error: isApiError(err) ? err.message : "Could not test the pattern.", passed: false, examples: [] } satisfies DetectorTest;
      }
    },
  });
  const settled = input === JSON.stringify({ pattern, case_insensitive: ci, should_match: lines(should), should_not_match: lines(shouldNot) });
  const test = pattern.trim() === "" ? null : (live.data ?? null);
  const testing = pattern.trim() !== "" && (!settled || live.isFetching);

  const save = useMutation({
    mutationFn: () => {
      const body = { name, pattern, case_insensitive: ci, should_match: lines(should), should_not_match: lines(shouldNot) };
      return initial ? api(`/api/app/orgs/${org.id}/pii-detectors/${initial.id}`, { method: "PATCH", body }) : api(`/api/app/orgs/${org.id}/pii-detectors`, { method: "POST", body });
    },
    onSuccess: async () => {
      toast.success(initial ? "Detector saved." : "Detector added. It applies to new requests right away.");
      await qc.invalidateQueries({ queryKey: ["pii-detectors", org.id] });
      onDone();
    },
    onError: (err) => setError(isApiError(err) ? err.message : "Could not save the detector."),
  });

  const canSave = name.trim() !== "" && lines(should).length > 0 && test?.passed === true && !testing;
  return (
    <form
      className="space-y-4 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        save.mutate();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="det-name">Name</Label>
          <Input id="det-name" required maxLength={32} value={name} onChange={(e) => setName(e.target.value)} placeholder="Employee ID" />
          <p className="text-xs text-muted-foreground">
            Placeholder: <code className="font-mono">[[PII_CUSTOM_{placeholderName(name)}_1]]</code>
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="det-pattern">Pattern (RE2 regular expression)</Label>
          <Input id="det-pattern" required maxLength={500} className="font-mono" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="EMP-\d{5}" />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={ci} onChange={(e) => setCi(e.target.checked)} /> Ignore case
          </label>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="det-should">Should match (one per line)</Label>
          <Textarea id="det-should" rows={3} value={should} onChange={(e) => setShould(e.target.value)} placeholder="Badge EMP-12345" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="det-should-not">Should not match (one per line)</Label>
          <Textarea id="det-should-not" rows={3} value={shouldNot} onChange={(e) => setShouldNot(e.target.value)} placeholder="EMP-12" />
        </div>
      </div>
      <div aria-live="polite" data-testid="detector-test">
        {testing && !test ? <p className="text-sm text-muted-foreground">Testing…</p> : null}
        {test && !test.valid ? <p className="text-sm text-destructive">{test.error}</p> : null}
        {test && test.valid ? (
          <>
            <p className={test.passed ? "text-sm text-green-700 dark:text-green-400" : "text-sm text-destructive"}>
              {test.passed ? "All examples pass." : lines(should).length === 0 ? "Add at least one example that should match." : "Some examples do not behave as expected."}
            </p>
            <ul className="mt-2 space-y-1">
              {test.examples.map((e, i) => (
                <Example key={i} e={e} />
              ))}
            </ul>
          </>
        ) : null}
      </div>
      <FormError message={error} />
      <div className="flex gap-2">
        <Button type="submit" disabled={!canSave || save.isPending}>
          {save.isPending ? "Saving…" : initial ? "Save detector" : "Add detector"}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function PiiDetectors() {
  const org = useOrg();
  const qc = useQueryClient();
  const admin = org.can("ADMIN");
  const [editing, setEditing] = useState<Detector | "new" | null>(null);
  const list = useQuery({ queryKey: ["pii-detectors", org.id], queryFn: () => api<DetectorList>(`/api/app/orgs/${org.id}/pii-detectors`) });
  const act = async (fn: () => Promise<unknown>, done: string) => {
    try {
      await fn();
      toast.success(done);
      await qc.invalidateQueries({ queryKey: ["pii-detectors", org.id] });
    } catch (err) {
      toast.error(isApiError(err) ? err.message : "That didn't work.");
    }
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          Custom PII detectors <Badge variant="outline">Team</Badge>
        </CardTitle>
        <CardDescription>
          Your own patterns (employee IDs, account numbers…) redacted like the built-in detectors, after them. They run on RE2, which runs in linear time, so no pattern can slow requests down.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {list.isError ? (
          <ErrorState error={list.error} retry={() => list.refetch()} />
        ) : list.isPending ? (
          <LoadingRows rows={2} />
        ) : (
          <>
            {!list.data.applied ? (
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
                Custom detectors are part of the Team plan.{list.data.data.length > 0 ? " The ones below are kept but not applied." : ""}{" "}
                {org.can("OWNER") ? (
                  <Link href={`${org.base}/billing`} className="font-medium underline underline-offset-4">
                    Upgrade
                  </Link>
                ) : null}
              </p>
            ) : null}
            {list.data.data.length > 0 ? (
              <ul className="divide-y rounded-lg border">
                {list.data.data.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-3 p-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">
                        {d.name} {d.enabled ? null : <Badge variant="outline">Off</Badge>}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">{d.pattern}</p>
                    </div>
                    {admin ? (
                      <div className="flex gap-1">
                        {list.data.applied ? (
                          <Button size="sm" variant="ghost" onClick={() => setEditing(d)}>
                            Edit
                          </Button>
                        ) : null}
                        {list.data.applied || d.enabled ? (
                          <Button size="sm" variant="ghost" onClick={() => void act(() => api(`/api/app/orgs/${org.id}/pii-detectors/${d.id}`, { method: "PATCH", body: { enabled: !d.enabled } }), d.enabled ? "Detector turned off." : "Detector turned on.")}>
                            {d.enabled ? "Turn off" : "Turn on"}
                          </Button>
                        ) : null}
                        <Confirm
                          trigger={
                            <Button size="sm" variant="ghost" className="text-destructive">
                              Delete
                            </Button>
                          }
                          title={`Delete ${d.name}?`}
                          body="Requests stop being redacted with this pattern at once."
                          action="Delete"
                          onConfirm={() => act(() => api(`/api/app/orgs/${org.id}/pii-detectors/${d.id}`, { method: "DELETE" }), "Detector deleted.")}
                        />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {editing ? (
              <DetectorForm key={editing === "new" ? "new" : editing.id} initial={editing === "new" ? undefined : editing} onDone={() => setEditing(null)} />
            ) : admin && list.data.applied && list.data.data.length < list.data.limit ? (
              <Button variant="outline" onClick={() => setEditing("new")}>
                Add detector
              </Button>
            ) : admin && list.data.applied ? (
              <p className="text-sm text-muted-foreground">You have reached the limit of {list.data.limit} detectors.</p>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
