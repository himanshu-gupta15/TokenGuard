"use client";
/**
 * Savings estimate driven by the measured benchmark numbers (README → Benchmarks): the cache-hit
 * rate on the benchmark stream (52.7%) and the cost saved by auto routing (30.3%). The ticker
 * replays simulated requests at those rates; it is a simulation, and says so.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { compact, pct, usd } from "@/lib/format";

const MODELS = {
  "gpt-4o": { label: "GPT-4o", input: 2.5, output: 10 },
  "gpt-4o-mini": { label: "GPT-4o mini", input: 0.15, output: 0.6 },
  "gemini-2.5-flash": { label: "Gemini 2.5 Flash", input: 0.3, output: 2.5 },
} as const;
type ModelId = keyof typeof MODELS;

const VOLUMES = [10_000, 100_000, 1_000_000, 10_000_000];
export const MEASURED_HIT_RATE = 0.527;
export const MEASURED_ROUTING_SAVING = 0.303;

interface Tick {
  id: number;
  hit: boolean;
  saved: number;
}

export function SavingsDemo() {
  const [model, setModel] = useState<ModelId>("gpt-4o");
  const [volume, setVolume] = useState(1_000_000);
  const [routing, setRouting] = useState(true);
  const prompt = 600;
  const answer = 250;

  const price = MODELS[model];
  const perRequest = (prompt * price.input + answer * price.output) / 1_000_000;
  const { before, after, saved } = useMemo(() => {
    const b = volume * perRequest;
    const misses = b * (1 - MEASURED_HIT_RATE);
    const a = routing ? misses * (1 - MEASURED_ROUTING_SAVING) : misses;
    return { before: b, after: a, saved: b - a };
  }, [volume, perRequest, routing]);

  // Ticker: one simulated request every 700 ms, hits at the measured rate.
  const [ticks, setTicks] = useState<Tick[]>([]);
  const [running, setRunning] = useState({ requests: 0, saved: 0 });
  const seq = useRef(0);
  useEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = setInterval(() => {
      const hit = Math.random() < MEASURED_HIT_RATE;
      const value = hit ? perRequest : routing ? perRequest * MEASURED_ROUTING_SAVING : 0;
      seq.current += 1;
      const id = seq.current;
      setTicks((t) => [{ id, hit, saved: value }, ...t].slice(0, 6));
      setRunning((r) => ({ requests: r.requests + 1, saved: r.saved + value }));
    }, reduce ? 2000 : 700);
    return () => clearInterval(timer);
  }, [perRequest, routing]);

  const share = before > 0 ? saved / before : 0;
  return (
    <div className="grid gap-8 rounded-2xl border bg-card p-6 shadow-sm sm:p-8 md:grid-cols-[1fr_1.1fr]">
      <div className="space-y-6">
        <div className="space-y-2">
          <Label htmlFor="demo-model">Model you use today</Label>
          <Select value={model} onValueChange={(v) => setModel(v as ModelId)}>
            <SelectTrigger id="demo-model" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(MODELS) as ModelId[]).map((m) => (
                <SelectItem key={m} value={m}>
                  {MODELS[m].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="demo-volume">Requests per month</Label>
          <Select value={String(volume)} onValueChange={(v) => setVolume(Number(v))}>
            <SelectTrigger id="demo-volume" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {VOLUMES.map((v) => (
                <SelectItem key={v} value={String(v)}>
                  {compact(v)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-center justify-between gap-4 rounded-xl border bg-surface px-4 py-3">
          <Label htmlFor="demo-routing" className="leading-snug">
            Cost-aware routing (<code className="font-mono text-xs">model: &quot;auto&quot;</code>)
          </Label>
          <Switch id="demo-routing" checked={routing} onCheckedChange={setRouting} />
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Assumes {prompt} prompt and {answer} answer tokens per request, a {pct(MEASURED_HIT_RATE)} cache hit rate and {pct(MEASURED_ROUTING_SAVING)} saved by routing:
          the measured results of our benchmarks. Your traffic will differ.
        </p>
      </div>
      <div className="space-y-4">
        <div aria-live="polite" className="relative overflow-hidden rounded-xl border border-brand/20 bg-brand-soft/60 p-5">
          <p className="text-sm text-muted-foreground">Estimated monthly bill</p>
          <p className="mt-1.5 text-4xl font-semibold tracking-tight tabular-nums">
            {usd(after, 0)} <span className="text-base font-normal text-muted-foreground line-through">{usd(before, 0)}</span>
          </p>
          <p className="mt-2 inline-flex items-center rounded-full bg-background/80 px-2.5 py-0.5 text-sm font-medium text-success">
            {usd(saved, 0)} saved ({pct(share, 0)})
          </p>
        </div>
        <div className="overflow-hidden rounded-xl border">
          <div className="flex items-center justify-between border-b bg-surface px-4 py-2.5 text-xs text-muted-foreground">
            <span className="flex items-center gap-2"><span className="size-1.5 animate-pulse rounded-full bg-success" aria-hidden />Simulated traffic</span>
            <span className="tabular-nums">
              {running.requests} requests · {usd(running.saved, 4)} saved
            </span>
          </div>
          <ul className="divide-y text-sm" aria-label="Simulated requests">
            {ticks.map((t) => (
              <li key={t.id} className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-4 py-2 font-mono text-xs">
                <span>req #{t.id}</span>
                <span className={t.hit ? "rounded-full bg-success-soft px-2 py-0.5 text-success" : "rounded-full bg-muted px-2 py-0.5 text-muted-foreground"}>
                  {t.hit ? "cache hit" : routing ? "routed" : "provider"}
                </span>
                <span className="text-right tabular-nums">{t.saved > 0 ? `−${usd(t.saved, 5)}` : usd(0, 5)}</span>
              </li>
            ))}
            {ticks.length === 0 ? <li className="px-4 py-2 text-xs text-muted-foreground">Starting…</li> : null}
          </ul>
        </div>
      </div>
    </div>
  );
}
