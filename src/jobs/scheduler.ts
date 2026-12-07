/**
 * Background jobs (billing reconcile, usage retention). Every instance runs the scheduler; a
 * lock with the job's interval as TTL (Redis SET NX PX) lets one instance run each job once per
 * interval across the cluster. A crashed run is simply retried at the next interval.
 */
import type { Redis } from 'ioredis';
import { PLAN_LIMITS, retentionDaysOf } from '../billing/plans.js';
import type { RetentionTarget } from '../db/clickhouse.js';
import type { Store } from '../db/store.js';
import type { Logger } from '../logger.js';

export interface Job {
  name: string;
  intervalMs: number;
  run: () => Promise<unknown>;
}

export interface JobLock {
  /** True if this caller may run `name` now (no one ran it within `ttlMs`). */
  claim(name: string, ttlMs: number): Promise<boolean>;
}

export class RedisJobLock implements JobLock {
  constructor(private readonly redis: Redis) {}

  async claim(name: string, ttlMs: number): Promise<boolean> {
    return (await this.redis.set(`tg:job:${name}`, String(Date.now()), 'PX', ttlMs, 'NX')) === 'OK';
  }
}

export class MemoryJobLock implements JobLock {
  private readonly until = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  async claim(name: string, ttlMs: number): Promise<boolean> {
    if ((this.until.get(name) ?? 0) > this.now()) return false;
    this.until.set(name, this.now() + ttlMs);
    return true;
  }
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private readonly running = new Set<string>();

  constructor(
    private readonly jobs: Job[],
    private readonly lock: JobLock,
    private readonly logger: Logger,
    private readonly tickMs = 60_000,
  ) {}

  /** Runs one pass: each job whose lock is free runs now. Returns the names that ran. */
  async tick(): Promise<string[]> {
    const ran: string[] = [];
    for (const job of this.jobs) {
      if (this.running.has(job.name)) continue;
      let claimed = false;
      try {
        claimed = await this.lock.claim(job.name, job.intervalMs);
      } catch (err) {
        this.logger.warn({ job: job.name, error: err instanceof Error ? err.message : String(err) }, 'job lock unavailable; skipping this tick');
      }
      if (!claimed) continue;
      this.running.add(job.name);
      const started = Date.now();
      try {
        const result = await job.run();
        this.logger.info({ job: job.name, ms: Date.now() - started, result }, 'job finished');
        ran.push(job.name);
      } catch (err) {
        this.logger.error({ job: job.name, error: err instanceof Error ? err.message : String(err) }, 'job failed');
      } finally {
        this.running.delete(job.name);
      }
    }
    return ran;
  }

  start(firstDelayMs = 30_000): void {
    if (this.timer) return;
    const loop = () => {
      void this.tick().finally(() => {
        if (this.timer) this.timer = setTimeout(loop, this.tickMs).unref();
      });
    };
    this.timer = setTimeout(loop, firstDelayMs).unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** Deletes usage events past each org's plan retention (rolled up first, for budgets). */
export async function runRetention(tenants: Pick<Store, 'listTenants'>, usage: RetentionTarget, now: number): Promise<{ orgs: number; overrides: number }> {
  const defaultDays = PLAN_LIMITS.free.retentionDays;
  const all = await tenants.listTenants();
  const overrides = all.map((t) => ({ tenantId: t.id, days: retentionDaysOf(t, now) })).filter((o) => o.days !== defaultDays);
  await usage.applyRetention({ defaultDays, overrides }, now);
  return { orgs: all.length, overrides: overrides.length };
}
