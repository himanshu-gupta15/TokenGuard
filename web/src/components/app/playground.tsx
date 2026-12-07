"use client";
import { useQuery } from "@tanstack/react-query";
import { Eraser, Send, Square } from "lucide-react";
import { useRef, useState } from "react";
import { useOrg } from "@/components/app/org-context";
import { PageHeader } from "@/components/app/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api, isApiError } from "@/lib/api";
import { ms, num, usd } from "@/lib/format";
import { streamPlayground, type PlaygroundStream } from "@/lib/playground";
import type { ChatMessage, Inspection, List } from "@/lib/types";

interface Turn {
  role: "user" | "assistant";
  content: string;
  error?: string;
}

const textOf = (c: ChatMessage["content"]) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p.text ?? `[${p.type}]`).join(" ") : "");

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium tabular-nums">{children}</dd>
    </div>
  );
}

function SidePanel({ inspection, busy }: { inspection: Inspection | null; busy: boolean }) {
  const e = inspection?.event;
  if (!inspection || !e) {
    return <p className="text-sm text-muted-foreground">{busy ? "Waiting for the answer…" : "Send a message to see how TokenGuard handled it."}</p>;
  }
  const hit = e.cache_status === "hit-exact" || e.cache_status === "hit-semantic";
  const pii = Object.entries(e.pii_counts);
  return (
    <div className="space-y-4">
      <dl className="divide-y">
        <Row label="Cache">
          <Badge variant={hit ? "default" : "secondary"}>{e.cache_status}</Badge>
          {e.similarity !== null ? <span className="ml-2 text-xs text-muted-foreground">similarity {e.similarity.toFixed(3)}</span> : null}
        </Row>
        <Row label="Answered by">
          <span className="font-mono text-xs">
            {e.provider || "—"}
            {e.final_model ? ` / ${e.final_model}` : ""}
          </span>
        </Row>
        <Row label="Fallback">{e.fallback ? "yes" : "no"}</Row>
        <Row label="Retries">{e.retries}</Row>
        {inspection.route ? (
          <Row label="Tier">
            {inspection.route.tier}
            <span className="block text-xs font-normal text-muted-foreground">{inspection.route.reason}</span>
          </Row>
        ) : null}
        <Row label="Time to first token">{ms(e.ttft_ms)}</Row>
        <Row label="Latency">{ms(e.latency_ms)}</Row>
        <Row label="Gateway overhead">{ms(e.gateway_overhead_ms)}</Row>
        <Row label="Tokens">
          {num(e.prompt_tokens)} in · {num(e.completion_tokens)} out{e.usage_estimated ? " (est.)" : ""}
        </Row>
        <Row label="Cost">{usd(e.cost_usd)}</Row>
        {e.cost_saved_usd > 0 ? <Row label="Saved">{usd(e.cost_saved_usd)}</Row> : null}
        <Row label="Status">{e.status === "ok" ? "ok" : `${e.status}${e.error_code ? ` (${e.error_code})` : ""}`}</Row>
        <Row label="PII redacted">{pii.length === 0 ? "none" : pii.map(([k, v]) => `${k} ×${v}`).join(", ")}</Row>
      </dl>
      {inspection.routes.length > 1 ? (
        <div>
          <h3 className="mb-1 text-sm font-medium">Route attempts</h3>
          <ol className="space-y-1 text-xs">
            {inspection.routes.map((r) => (
              <li key={`${r.position}-${r.upstreamModel}`} className="flex justify-between gap-2 font-mono">
                <span>
                  {r.position + 1}. {r.provider}/{r.upstreamModel}
                </span>
                <span className={r.outcome === "ok" ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}>{r.outcome}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      <div>
        <h3 className="mb-1 text-sm font-medium">What the model saw</h3>
        <p className="mb-2 text-xs text-muted-foreground">After PII redaction: this is exactly what was sent to the provider and the cache.</p>
        <div className="max-h-64 space-y-2 overflow-auto rounded-md border bg-muted/40 p-2 font-mono text-xs" data-testid="model-saw">
          {inspection.messages.map((m, i) => (
            <p key={i} className="whitespace-pre-wrap break-words">
              <span className="text-muted-foreground">{m.role}: </span>
              {textOf(m.content)}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
}

export function Playground() {
  const org = useOrg();
  const models = useQuery({ queryKey: ["models", org.id], queryFn: () => api<List<{ id: string; providers: string[] }>>(`/api/app/orgs/${org.id}/models`) });
  return (
    <>
      <PageHeader title="Playground" description="Try any model through the gateway, with caching, routing and redaction exactly as your API keys get them." />
      <PlaygroundView models={models.data?.data.map((m) => m.id) ?? null} modelsError={models.isError} stream={streamPlayground(org.id)} allowSystemPrompt />
    </>
  );
}

export interface PlaygroundViewProps {
  /** Model ids to choose from (null while loading). */
  models: string[] | null;
  modelsError?: boolean;
  stream: PlaygroundStream;
  allowSystemPrompt?: boolean;
  /** Longest conversation accepted, in characters (shown as a counter). */
  maxChars?: number;
}

/** The chat, model picker and "What happened" panel, shared by the org playground and the public demo. */
export function PlaygroundView({ models, modelsError = false, stream, allowSystemPrompt = false, maxChars }: PlaygroundViewProps) {
  const [model, setModel] = useState<string>("");
  const [system, setSystem] = useState("");
  const [input, setInput] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const chosen = model || models?.[0] || "";
  const used = turns.filter((t) => !t.error).reduce((n, t) => n + t.content.length, 0) + input.trim().length;
  const tooLong = maxChars !== undefined && used > maxChars;

  const send = async () => {
    const text = input.trim();
    if (!text || !chosen || busy || tooLong) return;
    const history: Turn[] = [...turns, { role: "user", content: text }];
    setTurns([...history, { role: "assistant", content: "" }]);
    setInput("");
    setInspection(null);
    setBusy(true);
    controller.current = new AbortController();
    const messages: ChatMessage[] = [...(allowSystemPrompt && system.trim() ? [{ role: "system" as const, content: system.trim() }] : []), ...history.filter((t) => !t.error).map((t) => ({ role: t.role, content: t.content }))];
    const update = (fn: (t: Turn) => Turn) => setTurns((all) => [...all.slice(0, -1), fn(all[all.length - 1] ?? { role: "assistant", content: "" })]);
    try {
      await stream(
        { model: chosen, messages },
        {
          onDelta: (d) => update((t) => ({ ...t, content: t.content + d })),
          onInspection: setInspection,
          onStreamError: (m) => update((t) => ({ ...t, error: m })),
        },
        controller.current.signal,
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) update((t) => ({ ...t, error: isApiError(err) ? err.message : "The request failed." }));
    } finally {
      setBusy(false);
      controller.current = null;
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
      <div className="flex min-h-[28rem] flex-col gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="pg-model">Model</Label>
            <Select value={chosen} onValueChange={setModel} disabled={!models}>
              <SelectTrigger id="pg-model" className="w-full">
                <SelectValue placeholder={modelsError ? "Couldn't load models" : "Loading models…"} />
              </SelectTrigger>
              <SelectContent>
                {models?.map((id) => (
                  <SelectItem key={id} value={id}>
                    {id === "auto" ? "auto (cost-aware routing)" : id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {allowSystemPrompt ? (
            <div className="space-y-2">
              <Label htmlFor="pg-system">System prompt (optional)</Label>
              <Textarea id="pg-system" rows={1} value={system} onChange={(e) => setSystem(e.target.value)} className="min-h-9" />
            </div>
          ) : null}
        </div>
        <div className="flex-1 space-y-3 rounded-xl border p-4" aria-live="polite" aria-busy={busy} data-testid="transcript">
          {turns.length === 0 ? <p className="text-sm text-muted-foreground">Your conversation appears here.</p> : null}
          {turns.map((t, i) => (
            <div key={i} className={t.role === "user" ? "ml-auto max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground" : "max-w-[85%] rounded-lg bg-muted px-3 py-2 text-sm"}>
              <p className="whitespace-pre-wrap break-words">{t.content || (busy && i === turns.length - 1 ? "…" : "")}</p>
              {t.error ? (
                <p role="alert" className="mt-1 text-xs text-destructive">
                  {t.error}
                </p>
              ) : null}
            </div>
          ))}
        </div>
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <Label htmlFor="pg-input" className="sr-only">
            Message
          </Label>
          <Textarea
            id="pg-input"
            rows={2}
            placeholder="Ask something… (Enter to send, Shift+Enter for a new line)"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {busy ? (
            <Button type="button" variant="outline" onClick={() => controller.current?.abort()} aria-label="Stop">
              <Square aria-hidden />
            </Button>
          ) : (
            <Button type="submit" disabled={!input.trim() || !chosen || tooLong} aria-label="Send">
              <Send aria-hidden />
            </Button>
          )}
          <Button type="button" variant="ghost" disabled={busy || turns.length === 0} onClick={() => (setTurns([]), setInspection(null))} aria-label="Clear conversation">
            <Eraser aria-hidden />
          </Button>
        </form>
        {maxChars !== undefined ? (
          <p className={tooLong ? "text-xs text-destructive" : "text-xs text-muted-foreground"} aria-live="polite">
            {used} / {maxChars} characters in this conversation{tooLong ? ": clear it to keep going." : ""}
          </p>
        ) : null}
      </div>
      <Card className="h-fit lg:sticky lg:top-6">
        <CardHeader>
          <CardTitle className="text-base">What happened</CardTitle>
        </CardHeader>
        <CardContent>
          <SidePanel inspection={inspection} busy={busy} />
        </CardContent>
      </Card>
    </div>
  );
}
