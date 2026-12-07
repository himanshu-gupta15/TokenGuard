"use client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { EmptyState, ErrorState, PageHeader } from "@/components/app/states";
import { StatsView } from "@/components/app/stats-view";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import type { UsageStats } from "@/lib/types";

const RANGES = { "24h": 24 * 3600_000, "7d": 7 * 24 * 3600_000, "30d": 30 * 24 * 3600_000 } as const;
type Range = keyof typeof RANGES;

export function PlatformUsage() {
  const [range, setRange] = useState<Range>("24h");
  const query = useQuery({
    queryKey: ["super", "stats", range],
    queryFn: () => api<UsageStats>(`/api/super/stats?from=${Date.now() - RANGES[range]}`),
    refetchInterval: 30_000,
  });
  return (
    <>
      <PageHeader
        title="Platform usage"
        description="Every organization together."
        actions={
          <Tabs value={range} onValueChange={(v) => setRange(v as Range)}>
            <TabsList aria-label="Time range">
              {Object.keys(RANGES).map((r) => (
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
      ) : !query.data ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-busy="true" aria-label="Loading">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : (
        <StatsView s={query.data} empty={<EmptyState title="No requests in this period" />} />
      )}
    </>
  );
}
