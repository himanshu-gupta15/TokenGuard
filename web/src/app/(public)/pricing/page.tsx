import type { Metadata } from "next";
import { connection } from "next/server";
import { PageHero } from "@/components/page-hero";
import { PricingPlans } from "@/components/billing/pricing-plans";
import { FALLBACK_PLANS, type PlansResponse } from "@/lib/billing";
import { gatewayUrl } from "@/lib/gateway";

export const metadata: Metadata = { title: "Pricing" };

/** Plans and prices come from the gateway's config (one source of truth); defaults if it is down. */
async function loadPlans(): Promise<PlansResponse> {
  try {
    const res = await fetch(`${gatewayUrl()}/api/plans`, { cache: "no-store", signal: AbortSignal.timeout(3000) });
    if (!res.ok) return FALLBACK_PLANS;
    return (await res.json()) as PlansResponse;
  } catch {
    return FALLBACK_PLANS;
  }
}

export default async function PricingPage() {
  await connection();
  const plans = await loadPlans();
  return (
    <>
      <PageHero eyebrow="Plans" title="Pricing" center>
        TokenGuard plans cover the gateway. Provider usage is billed by your provider, on your own keys: we never mark it up.
      </PageHero>
      <div className="container-page flex flex-col items-center py-12 md:py-16">
        <PricingPlans data={plans} />
        <p className="mt-10 text-center text-xs text-muted-foreground">Prices in Indian rupees, including GST. Cancel any time: you keep Team until the end of the period you paid for.</p>
      </div>
    </>
  );
}
