import { notFound, redirect } from "next/navigation";
import { OrgProvider } from "@/components/app/org-context";
import { AppShell } from "@/components/app/sidebar";
import { Unavailable } from "@/components/app/unavailable";
import { getOrg } from "@/lib/server-api";

/** Membership is checked by the gateway: another org's id is a 404 here too. */
export default async function OrgLayout({ children, params }: LayoutProps<"/app/[orgId]">) {
  const { orgId } = await params;
  const result = await getOrg(orgId);
  if (result.kind === "not_found") notFound();
  if (result.kind === "signed_out") redirect("/signin?next=/app");
  if (result.kind === "unavailable") return <Unavailable />;
  return (
    <OrgProvider org={result.org}>
      <AppShell>{children}</AppShell>
    </OrgProvider>
  );
}
