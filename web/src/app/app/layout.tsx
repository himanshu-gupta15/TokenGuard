import { redirect } from "next/navigation";
import { MeProvider } from "@/components/app/me-context";
import { Unavailable } from "@/components/app/unavailable";
import { getMe } from "@/lib/server-api";

/** The real session check: the gateway verifies the cookie with Firebase on every load. */
export default async function AppLayout({ children }: LayoutProps<"/app">) {
  const result = await getMe();
  if (result.kind === "signed_out") redirect("/signin?next=/app");
  if (result.kind === "unavailable") return <Unavailable />;
  return <MeProvider initial={result.me}>{children}</MeProvider>;
}
