import type { Metadata } from "next";
import { UsageLogs } from "@/components/app/usage-logs";

export const metadata: Metadata = { title: "Usage logs" };

export default function UsagePage() {
  return <UsageLogs />;
}
