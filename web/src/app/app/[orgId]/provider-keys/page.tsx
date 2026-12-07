import type { Metadata } from "next";
import { ProviderKeys } from "@/components/app/provider-keys";

export const metadata: Metadata = { title: "Provider keys" };

export default function ProviderKeysPage() {
  return <ProviderKeys />;
}
