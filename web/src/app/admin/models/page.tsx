import type { Metadata } from "next";
import { AdminModels } from "@/components/admin/models";

export const metadata: Metadata = { title: "Models & routes" };

export default function AdminModelsPage() {
  return <AdminModels />;
}
