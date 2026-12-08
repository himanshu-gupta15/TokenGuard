"use client";
import type { ComponentType, ReactNode } from "react";
import { Activity, AlertCircle, CircleDollarSign, Gauge, PiggyBank, Zap } from "lucide-react";
import { TimeChart } from "@/components/app/charts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { compact, ms, num, pct, usd } from "@/lib/format";
import type { UsageStats } from "@/lib/types";

export function Tile({ label, value, hint, icon: Icon, tone }: { label: string; value: string; hint?: string; icon?: ComponentType<{ className?: string }>; tone?: "brand" }) {
  return (
    <Card className="gap-1 py-5 transition-shadow hover:shadow-sm">
      <CardContent className="px-5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-medium text-muted-foreground">{label}</p>
          {Icon ? (
            <span className={tone === "brand" ? "flex size-7 items-center justify-center rounded-md bg-brand-soft text-brand" : "flex size-7 items-center justify-center rounded-md bg-muted text-muted-foreground"} aria-hidden>
              <Icon className="size-3.5" />
            </span>
          ) : null}
        </div>
        <p className="mt-2 text-[1.625rem] leading-tight font-semibold tracking-tight tabular-nums">{value}</p>
        {hint ? <p className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
      </CardContent>
    </Card>
  );
}

/** Tiles, time charts, errors by provider and top models: the org overview and platform usage. */
export function StatsView({ s, extraTile, empty }: { s: UsageStats & { bucket_seconds: number }; extraTile?: ReactNode; empty: ReactNode }) {
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <Tile icon={CircleDollarSign} label="Spend" value={usd(s.totals.cost_usd)} hint={`${num(s.totals.requests)} requests`} />
        <Tile icon={PiggyBank} tone="brand" label="Saved by the cache" value={usd(s.totals.cost_saved_usd)} hint={`${num(s.totals.cache_hits_exact + s.totals.cache_hits_semantic)} answers from cache`} />
        <Tile icon={Zap} tone="brand" label="Cache hit rate" value={pct(s.totals.cache_hit_rate)} hint={`${num(s.totals.cache_hits_semantic)} semantic`} />
        <Tile icon={Gauge} label="Latency p95" value={ms(s.latency_ms.p95)} hint={`p50 ${ms(s.latency_ms.p50)} · gateway overhead p95 ${ms(s.overhead_ms.p95)}`} />
        <Tile icon={AlertCircle} label="Error rate" value={pct(s.totals.error_rate)} hint={`${num(s.totals.errors)} errors · ${num(s.totals.rejected)} rejected by limits`} />
        {extraTile}
      </div>
      {s.totals.requests === 0 ? (
        empty
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base"><Activity className="size-4 text-muted-foreground" aria-hidden />Requests</CardTitle>
              </CardHeader>
              <CardContent>
                <TimeChart label="Requests" data={s.timeline.map((p) => ({ start: p.start, value: p.requests }))} format={compact} bucketSeconds={s.bucket_seconds} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base"><CircleDollarSign className="size-4 text-muted-foreground" aria-hidden />Spend</CardTitle>
              </CardHeader>
              <CardContent>
                <TimeChart label="Spend" data={s.timeline.map((p) => ({ start: p.start, value: p.cost_usd }))} format={(n) => usd(n)} bucketSeconds={s.bucket_seconds} color="var(--chart-2)" />
              </CardContent>
            </Card>
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Errors by provider</CardTitle>
              </CardHeader>
              <CardContent>
                {s.providers.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No provider calls in this period.</p>
                ) : (
                  <ul className="space-y-3">
                    {s.providers.map((p) => (
                      <li key={p.provider}>
                        <div className="flex justify-between text-sm">
                          <span className="font-medium">{p.provider}</span>
                          <span className="tabular-nums text-muted-foreground">
                            {pct(p.error_rate)} of {num(p.requests)}
                          </span>
                        </div>
                        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
                          <div className="h-1.5 rounded-full bg-destructive" style={{ width: `${Math.min(100, p.error_rate * 100)}%` }} />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Top models by spend</CardTitle>
              </CardHeader>
              <CardContent>
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr>
                      <th className="pb-2 font-normal">Model</th>
                      <th className="pb-2 text-right font-normal">Requests</th>
                      <th className="pb-2 text-right font-normal">Spend</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.models.map((m) => (
                      <tr key={m.model} className="border-t">
                        <td className="py-2.5 font-mono text-xs">{m.model}</td>
                        <td className="py-2.5 text-right tabular-nums">{num(m.requests)}</td>
                        <td className="py-2.5 text-right tabular-nums">{usd(m.cost_usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </CardContent>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
