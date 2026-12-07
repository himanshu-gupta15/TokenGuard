import type { Metadata } from "next";
import { AdminContactRequests } from "@/components/admin/contact-requests";

export const metadata: Metadata = { title: "Contact requests" };

export default function AdminContactPage() {
  return <AdminContactRequests />;
}
