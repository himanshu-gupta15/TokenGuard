import type { Metadata } from "next";
import { AdminPrices } from "@/components/admin/prices";

export const metadata: Metadata = { title: "Prices" };

export default function AdminPricesPage() {
  return <AdminPrices />;
}
