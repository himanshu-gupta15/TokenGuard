import type { Metadata } from "next";
import { AdminOrgs } from "@/components/admin/orgs";

export const metadata: Metadata = { title: "Organizations" };

export default function AdminOrgsPage() {
  return <AdminOrgs />;
}
