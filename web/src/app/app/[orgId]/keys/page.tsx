import type { Metadata } from "next";
import { ApiKeys } from "@/components/app/api-keys";

export const metadata: Metadata = { title: "API keys" };

export default function KeysPage() {
  return <ApiKeys />;
}
