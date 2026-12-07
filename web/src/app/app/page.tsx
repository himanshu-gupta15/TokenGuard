import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getMe } from "@/lib/server-api";

/** Sends the user to their last org, their first org, or onboarding. */
export default async function AppIndex() {
  const result = await getMe();
  if (result.kind !== "ok") redirect("/signin?next=/app");
  const { orgs } = result.me;
  if (orgs.length === 0) redirect("/app/onboarding");
  const last = (await cookies()).get("tg_last_org")?.value;
  const target = orgs.find((o) => o.id === last) ?? orgs[0];
  redirect(`/app/${target?.id}`);
}
