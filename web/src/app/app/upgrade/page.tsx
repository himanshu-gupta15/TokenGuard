import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { PLAN_NAMES } from "@/lib/billing";
import { getMe } from "@/lib/server-api";

export const metadata: Metadata = { title: "Upgrade" };

/** "Upgrade to Team" from the pricing page: picks the org to upgrade, then opens its billing page. */
export default async function UpgradePage({ searchParams }: PageProps<"/app/upgrade">) {
  const q = await searchParams;
  const interval = q.interval === "yearly" ? "yearly" : "monthly";
  const result = await getMe();
  if (result.kind !== "ok") redirect(`/signin?next=${encodeURIComponent(`/app/upgrade?interval=${interval}`)}`);
  const { orgs } = result.me;
  if (orgs.length === 0) redirect("/app/onboarding");
  const owned = orgs.filter((o) => o.role === "OWNER" && o.plan !== "enterprise");
  const last = (await cookies()).get("tg_last_org")?.value;
  if (owned.length === 1 || owned.some((o) => o.id === last)) {
    const target = owned.find((o) => o.id === last) ?? owned[0];
    redirect(`/app/${target?.id}/billing?interval=${interval}`);
  }
  return (
    <main id="main" className="mx-auto max-w-xl px-4 py-16">
      <h1 className="text-2xl font-semibold tracking-tight">Upgrade to Team</h1>
      {owned.length === 0 ? (
        <p className="mt-3 text-muted-foreground">Only an organization&apos;s owner can change its plan. Ask the owner of your organization to upgrade it, or create an organization of your own.</p>
      ) : (
        <>
          <p className="mt-3 text-muted-foreground">Which organization do you want to upgrade?</p>
          <ul className="mt-6 space-y-2">
            {owned.map((o) => (
              <li key={o.id} className="flex items-center justify-between rounded-lg border p-3">
                <span>
                  <span className="font-medium">{o.name}</span> <span className="text-sm text-muted-foreground">({PLAN_NAMES[o.plan]})</span>
                </span>
                <Button size="sm" asChild>
                  <Link href={`/app/${o.id}/billing?interval=${interval}`}>Choose</Link>
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="mt-8 text-sm">
        <Link href="/app" className="underline underline-offset-4">
          Back to the app
        </Link>
      </p>
    </main>
  );
}
