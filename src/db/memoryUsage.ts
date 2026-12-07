import type { BudgetScopeKind } from '../accounting/budget.js';
import { computeStats, filterLogs, type StatsQuery, type StatsSource, type UsageLogPage, type UsageLogQuery, type UsageStats } from '../accounting/stats.js';
import type { UsageBatch, UsageEvent } from '../accounting/usageEvent.js';
import type { SpendSource, UsageSink } from './clickhouse.js';

/**
 * In-memory stand-in for ClickHouse (fast tests, local runs without ClickHouse). Deduplicates
 * by batch id like insert_deduplication_token does; `failing` simulates an outage.
 */
export class MemoryUsageStore implements UsageSink, SpendSource, StatsSource {
  readonly events: UsageEvent[] = [];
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
    const usd = this.events
      .filter((e) => (kind === 'key' ? e.key_id : e.tenant_id) === id)
      .filter((e) => {
        const t = Date.parse(e.timestamp);
        return t >= start && t < end;
      })
      .reduce((sum, e) => sum + e.cost_usd, 0);
    return Math.max(0, Math.ceil(usd * 1_000_000 - 1e-6));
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
