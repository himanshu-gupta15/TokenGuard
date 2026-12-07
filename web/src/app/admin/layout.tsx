import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AdminShell } from "@/components/admin/admin-shell";
import { MeProvider } from "@/components/app/me-context";
import { Unavailable } from "@/components/app/unavailable";
import { getMe } from "@/lib/server-api";

export const metadata: Metadata = { title: { template: "%s · Super admin · TokenGuard", default: "Super admin · TokenGuard" }, robots: { index: false } };

/**
 * Super admins only. Others get the normal 404 page: the area does not advertise itself. The
 * flag comes from the gateway, which reads the Firebase custom claim live; every /api/super call
 * is checked again there.
 */
export default async function AdminLayout({ children }: LayoutProps<"/admin">) {
  const result = await getMe();
  if (result.kind === "signed_out") redirect("/signin?next=/admin");
  if (result.kind === "unavailable") return <Unavailable />;
  if (!result.me.super_admin) notFound();
  return (
    <MeProvider initial={result.me}>
      <AdminShell>{children}</AdminShell>
    </MeProvider>
  );
}
