import type { Metadata } from "next";
import Link from "next/link";
import { Check } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Pricing" };

const PLANS = [
  {
    name: "Free",
    price: "$0",
    note: "forever",
    cta: { href: "/signup", label: "Start free" },
    features: ["Bring your own provider keys", "Exact and semantic caching", "PII redaction", "Cost-aware routing", "Budgets, rate limits and usage logs", "Up to 5 team members"],
  },
  {
    name: "Team",
    price: "Coming soon",
    note: "",
    soon: true,
    features: ["Everything in Free", "Unlimited members", "SSO", "Longer usage retention", "Email support"],
  },
  {
    name: "Enterprise",
    price: "Coming soon",
    note: "",
    soon: true,
    features: ["Everything in Team", "Self-hosting support", "Custom PII detectors", "SLA"],
  },
];

export default function PricingPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Pricing</h1>
      <p className="mt-2 text-muted-foreground">Provider usage is billed by your provider, on your own keys. TokenGuard is free while in beta.</p>
      <ul className="mt-10 grid gap-6 md:grid-cols-3">
        {PLANS.map((plan) => (
          <li key={plan.name} className="flex flex-col rounded-xl border bg-card p-6">
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold">{plan.name}</h2>
              {plan.soon ? <Badge variant="secondary">Coming soon</Badge> : null}
            </div>
            <p className="mt-3 text-3xl font-semibold">{plan.price}</p>
            {plan.note ? <p className="text-sm text-muted-foreground">{plan.note}</p> : null}
            <ul className="mt-6 flex-1 space-y-2 text-sm">
              {plan.features.map((f) => (
                <li key={f} className="flex gap-2">
                  <Check className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden /> {f}
                </li>
              ))}
            </ul>
            {plan.cta ? (
              <Button className="mt-6" asChild>
                <Link href={plan.cta.href}>{plan.cta.label}</Link>
              </Button>
            ) : (
              <Button className="mt-6" variant="outline" disabled>
                Not available yet
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
