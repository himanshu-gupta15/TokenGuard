"use client";
import Link from "next/link";
import { useState } from "react";
import { Check } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { inr, type Interval, type PlanInfo, type PlansResponse } from "@/lib/billing";
import { cn } from "@/lib/utils";

function features(p: PlanInfo): string[] {
  const l = p.limits;
  const common = ["Bring your own provider keys", "Exact and semantic caching", "PII redaction (built-in detectors)", "Cost-aware routing", "Budgets, rate limits and usage logs"];
  if (p.id === "free") return [...common, `Up to ${l.max_members} team members`, `${l.retention_days}-day usage log retention`];
  if (p.id === "team") return ["Everything in Free", "Unlimited members", `${l.retention_days}-day usage log retention`, `Custom PII detectors (up to ${l.custom_pii_detectors})`, "SSO (OIDC / SAML)", "Email support"];
  return ["Everything in Team", `${l.retention_days}-day retention or custom`, "Self-hosting support", "Invoiced billing", "SLA"];
}

export function IntervalToggle({ value, onChange, savingPercent }: { value: Interval; onChange: (v: Interval) => void; savingPercent: number | null }) {
  return (
    <div role="radiogroup" aria-label="Billing period" className="inline-flex items-center rounded-xl border bg-surface p-1 shadow-xs">
      {(["monthly", "yearly"] as const).map((i) => (
        <button
          key={i}
          type="button"
          role="radio"
          aria-checked={value === i}
          onClick={() => onChange(i)}
          className={cn("rounded-lg px-4 py-1.5 text-sm font-medium transition-colors", value === i ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}
        >
          {i === "monthly" ? "Monthly" : "Yearly"}
          {i === "yearly" && savingPercent ? <span className="ml-1.5 rounded-full bg-brand-soft px-1.5 py-0.5 text-[0.6875rem] font-medium text-brand">save {savingPercent}%</span> : null}
        </button>
      ))}
    </div>
  );
}

export function PricingPlans({ data }: { data: PlansResponse }) {
  const [interval, setInterval] = useState<Interval>("monthly");
  const team = data.plans.find((p) => p.id === "team");
  return (
    <>
      <div>
        <IntervalToggle value={interval} onChange={setInterval} savingPercent={team?.yearly_saving?.percent ?? null} />
      </div>
      <ul className="mt-10 grid w-full gap-6 md:grid-cols-3">
        {data.plans.map((plan) => {
          const price = plan.prices ? (interval === "monthly" ? plan.prices.monthly_paise : plan.prices.yearly_paise) : null;
          return (
            <li key={plan.id} data-testid={`plan-${plan.id}`} className={cn("relative flex flex-col rounded-2xl border bg-card p-7 shadow-xs", plan.id === "team" && "border-foreground/80 shadow-xl ring-1 ring-foreground/80")}>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-semibold">{plan.name}</h2>
                {plan.id === "team" ? <Badge variant="brand">Most popular</Badge> : null}
              </div>
              {plan.id === "enterprise" ? (
                <>
                  <p className="mt-5 text-4xl font-semibold tracking-tight">Custom</p>
                  <p className="mt-1 text-sm text-muted-foreground">Talk to us about volume, hosting and terms</p>
                </>
              ) : (
                <>
                  <p className="mt-5 text-4xl font-semibold tracking-tight tabular-nums">
                    {inr(price ?? 0)}
                    <span className="text-base font-normal tracking-normal text-muted-foreground">{plan.id === "free" ? "" : interval === "monthly" ? " / month" : " / year"}</span>
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {plan.id === "free"
                      ? "Forever"
                      : interval === "yearly" && plan.yearly_saving && plan.yearly_saving.paise > 0
                        ? `You save ${inr(plan.yearly_saving.paise)} a year`
                        : "Billed monthly, cancel any time"}
                  </p>
                </>
              )}
              <ul className="mt-6 flex-1 space-y-2.5 border-t pt-6 text-sm">
                {features(plan).map((f) => (
                  <li key={f} className="flex gap-2">
                    <Check className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden /> {f}
                  </li>
                ))}
              </ul>
              {plan.id === "free" ? (
                <Button className="mt-8" size="lg" variant="outline" asChild>
                  <Link href="/signup">Start free</Link>
                </Button>
              ) : plan.id === "team" ? (
                <Button className="mt-8" size="lg" asChild>
                  {/* Signed out, /app/* sends the browser to sign-in and back here afterwards. */}
                  <Link href={`/app/upgrade?interval=${interval}`}>Upgrade to Team</Link>
                </Button>
              ) : (
                <Button className="mt-8" size="lg" variant="outline" asChild>
                  <Link href="/contact">Contact sales</Link>
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
