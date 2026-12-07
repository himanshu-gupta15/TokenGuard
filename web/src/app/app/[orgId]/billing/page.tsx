import type { Metadata } from "next";
import { Billing } from "@/components/billing/billing";

export const metadata: Metadata = { title: "Billing" };

export default async function BillingPage({ searchParams }: PageProps<"/app/[orgId]/billing">) {
  const q = await searchParams;
  return <Billing initialInterval={q.interval === "yearly" ? "yearly" : "monthly"} />;
}
