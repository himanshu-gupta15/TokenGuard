import type { BudgetScopeKind } from '../accounting/budget.js';
import { computeStats, filterLogs, type StatsQuery, type StatsSource, type UsageLogPage, type UsageLogQuery, type UsageStats } from '../accounting/stats.js';
import type { UsageBatch, UsageEvent } from '../accounting/usageEvent.js';
import { retentionCutoff, type RetentionPlan, type RetentionTarget, type SpendSource, type UsageSink } from './clickhouse.js';

/**
 * In-memory stand-in for ClickHouse (fast tests, local runs without ClickHouse). Deduplicates
 * by batch id like insert_deduplication_token does; `failing` simulates an outage.
 */
const dayOf = (iso: string) => iso.slice(0, 10);

export class MemoryUsageStore implements UsageSink, SpendSource, StatsSource, RetentionTarget {
  readonly events: UsageEvent[] = [];
  /** usage_spend_daily: `${tenant}|${key}|${day}` → the fullest rollup of that day. */
  readonly rollups = new Map<string, { tenant_id: string; key_id: string; day: string; cost_usd: number; requests: number }>();
  private readonly seen = new Set<string>();
  failing = false;
  inserts = 0;

  async insert(batch: UsageBatch): Promise<void> {
    this.inserts++;
    if (this.failing) throw new Error('connect ECONNREFUSED (memory usage store failing)');
    if (this.seen.has(batch.id)) return;
    this.seen.add(batch.id);
    this.events.push(...batch.events);
  }

  async spendMicros(kind: BudgetScopeKind, id: string, start: number, end: number): Promise<number> {
    if (this.failing) throw new Error('connect ECONNREFUSED (memory usage store failing)');
    const mine = (e: { key_id: string; tenant_id: string }) => (kind === 'key' ? e.key_id : e.tenant_id) === id;
    const scoped = this.events.filter(mine);
    const fromEvents = scoped
      .filter((e) => {
        const t = Date.parse(e.timestamp);
        return t >= start && t < end;
      })
      .reduce((sum, e) => sum + e.cost_usd, 0);
    // Same rule as ClickHouse: rolled-up days before the oldest remaining event of the scope.
    const oldest = scoped.reduce<string | null>((min, e) => (min === null || dayOf(e.timestamp) < min ? dayOf(e.timestamp) : min), null);
    const [startDay, endDay] = [new Date(start).toISOString().slice(0, 10), new Date(end).toISOString().slice(0, 10)];
    const fromRollups = [...this.rollups.values()]
      .filter((r) => mine(r) && r.day >= startDay && r.day < endDay && (oldest === null || r.day < oldest))
      .reduce((sum, r) => sum + r.cost_usd, 0);
    return Math.max(0, Math.ceil((fromEvents + fromRollups) * 1_000_000 - 1e-6));
  }

  async applyRetention(plan: RetentionPlan, now: number): Promise<void> {
    if (this.failing) throw new Error('connect ECONNREFUSED (memory usage store failing)');
    const days = new Map(plan.overrides.map((o) => [o.tenantId, o.days]));
    const expired = (e: UsageEvent) => Date.parse(e.timestamp) < retentionCutoff(now, days.get(e.tenant_id) ?? plan.defaultDays);
    const groups = new Map<string, { tenant_id: string; key_id: string; day: string; cost_usd: number; requests: number }>();
    for (const e of this.events.filter(expired)) {
      const k = `${e.tenant_id}|${e.key_id}|${dayOf(e.timestamp)}`;
      const g = groups.get(k) ?? { tenant_id: e.tenant_id, key_id: e.key_id, day: dayOf(e.timestamp), cost_usd: 0, requests: 0 };
      g.cost_usd += e.cost_usd;
      g.requests += 1;
      groups.set(k, g);
    }
    for (const [k, g] of groups) {
      const existing = this.rollups.get(k);
      if (!existing || g.requests >= existing.requests) this.rollups.set(k, g);
    }
    const keep = this.events.filter((e) => !expired(e));
    this.events.length = 0;
    this.events.push(...keep);
  }

  async stats(query: StatsQuery): Promise<UsageStats> {
    if (this.failing) throw new Error('connect ECONNREFUSED (memory usage store failing)');
    return computeStats(this.events, query);
  }

  async logs(query: UsageLogQuery): Promise<UsageLogPage> {
    if (this.failing) throw new Error('connect ECONNREFUSED (memory usage store failing)');
    return filterLogs(this.events, query);
  }
}
