import type { Metadata } from "next";
import { PlatformUsage } from "@/components/admin/usage";

export const metadata: Metadata = { title: "Platform usage" };

export default function AdminUsagePage() {
  return <PlatformUsage />;
}
