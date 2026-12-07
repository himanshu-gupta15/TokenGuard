"use client";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { useOrg } from "@/components/app/org-context";
import { EmptyState, ErrorState, PageHeader } from "@/components/app/states";
import { StatsView, Tile } from "@/components/app/stats-view";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import { pct, usd } from "@/lib/format";
import type { OrgStats } from "@/lib/types";

const RANGES = ["24h", "7d", "30d"] as const;
type Range = (typeof RANGES)[number];

export function Overview() {
  const org = useOrg();
  const [range, setRange] = useState<Range>("24h");
  const query = useQuery({ queryKey: ["stats", org.id, range], queryFn: () => api<OrgStats>(`/api/app/orgs/${org.id}/stats?range=${range}`), refetchInterval: 30_000 });
  const s = query.data;
  const budget = s?.budget;
  const budgetShare = budget && budget.monthly_budget_usd && budget.spent_usd !== null ? budget.spent_usd / budget.monthly_budget_usd : null;
  return (
    <>
      <PageHeader
        title="Overview"
        description={`Usage of ${org.name}`}
        actions={
          <Tabs value={range} onValueChange={(v) => setRange(v as Range)}>
            <TabsList aria-label="Time range">
              {RANGES.map((r) => (
                <TabsTrigger key={r} value={r}>
                  {r}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />
      {query.isError ? (
        <ErrorState error={query.error} retry={() => query.refetch()} />
      ) : !s ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true" aria-label="Loading">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : (
        <StatsView
          s={s}
          extraTile={
            <Tile
              label={`Budget used (${budget?.month ?? "this month"})`}
              value={budgetShare === null ? usd(budget?.spent_usd ?? null) : pct(budgetShare, 0)}
              hint={budget?.monthly_budget_usd ? `${usd(budget.spent_usd)} of ${usd(budget.monthly_budget_usd)}` : "No monthly budget set"}
            />
          }
          empty={
            <EmptyState
              title="No requests in this period"
              body="Create an API key and point the OpenAI SDK at TokenGuard, or try a model in the playground."
              action={
                <div className="flex gap-2">
                  <Button asChild>
                    <Link href={`${org.base}/playground`}>Open the playground</Link>
                  </Button>
                  <Button variant="outline" asChild>
                    <Link href={`${org.base}/keys`}>Create an API key</Link>
                  </Button>
                </div>
              }
            />
          }
        />
      )}
    </>
  );
}
