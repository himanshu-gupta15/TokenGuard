/**
 * Asynchronous, batched usage-event writer. Writing usage never blocks or fails a request:
 * add() is synchronous and never throws.
 *
 * - Events collect in memory and are flushed every `flushIntervalMs`, or as soon as
 *   `batchSize` events are waiting.
 * - Each batch gets an id when it is cut and keeps it through every retry, so ClickHouse's
 *   insert deduplication stores it once even if an "failed" insert actually landed.
 * - ClickHouse down: batches stay in memory and are retried with exponential backoff. Past
 *   `bufferMax` events, the oldest batches spill to a Redis list (capped at `spillMax` events;
 *   beyond that the oldest are dropped, counted and logged). Spilled batches are written back
 *   once ClickHouse accepts inserts again.
 * - Redis also down: the spilled batch is dropped, counted and logged.
 * - close() flushes what it can and spills the rest. It must run before Redis closes.
 */
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { UsageSink } from '../db/clickhouse.js';
import type { Logger } from '../logger.js';
import type { UsageBatch, UsageEvent } from './usageEvent.js';

export interface SpillQueue {
  /** Appends a batch. Returns how many events were dropped to stay under the cap. */
  push(batch: UsageBatch, maxEvents: number): Promise<number>;
  /** Removes and returns the oldest batch. */
  pop(): Promise<UsageBatch | null>;
  /** Puts a batch back at the front (after a failed write). */
  unshift(batch: UsageBatch): Promise<void>;
  /** Events currently spilled. */
  size(): Promise<number>;
}

const SPILL_LIST = 'tg:usage:spill';
const SPILL_COUNT = 'tg:usage:spill:events';

// Entries are "<event count>|<json>", so the count is readable without decoding the JSON.
// KEYS: list, count. ARGV: entry, events, max. Returns dropped events.
const PUSH = `
redis.call('RPUSH', KEYS[1], ARGV[1])
local total = redis.call('INCRBY', KEYS[2], ARGV[2])
local dropped = 0
local max = tonumber(ARGV[3])
while total > max do
  local head = redis.call('LPOP', KEYS[1])
  if not head then
    redis.call('SET', KEYS[2], 0)
    break
  end
  local n = tonumber(string.match(head, '^(%d+)|')) or 0
  total = redis.call('DECRBY', KEYS[2], n)
  dropped = dropped + n
end
return dropped`;

// KEYS: list, count. Returns the entry or false.
const POP = `
local head = redis.call('LPOP', KEYS[1])
if not head then return false end
local n = tonumber(string.match(head, '^(%d+)|')) or 0
local left = redis.call('DECRBY', KEYS[2], n)
if left < 0 then redis.call('SET', KEYS[2], 0) end
return head`;

const encode = (batch: UsageBatch) => `${batch.events.length}|${JSON.stringify(batch)}`;

function decode(entry: string): UsageBatch | null {
  const bar = entry.indexOf('|');
  try {
    const parsed = JSON.parse(entry.slice(bar + 1)) as Partial<UsageBatch>;
    if (typeof parsed.id === 'string' && Array.isArray(parsed.events)) return { id: parsed.id, events: parsed.events };
  } catch {
    // fall through
  }
  return null;
}

export class RedisSpillQueue implements SpillQueue {
  constructor(private readonly redis: Redis) {}

  async push(batch: UsageBatch, maxEvents: number): Promise<number> {
    return Number(await this.redis.eval(PUSH, 2, SPILL_LIST, SPILL_COUNT, encode(batch), batch.events.length, maxEvents));
  }

  async pop(): Promise<UsageBatch | null> {
    // A corrupt entry is skipped (and gone), never retried forever.
    for (;;) {
      const entry = (await this.redis.eval(POP, 2, SPILL_LIST, SPILL_COUNT)) as string | null;
      if (entry === null) return null;
      const batch = decode(entry);
      if (batch) return batch;
    }
  }

  async unshift(batch: UsageBatch): Promise<void> {
    await this.redis.multi().lpush(SPILL_LIST, encode(batch)).incrby(SPILL_COUNT, batch.events.length).exec();
  }

  async size(): Promise<number> {
    return Number((await this.redis.get(SPILL_COUNT)) ?? 0);
  }
}

export class MemorySpillQueue implements SpillQueue {
  readonly batches: UsageBatch[] = [];
  failing = false;

  private check(): void {
    if (this.failing) throw new Error('Connection is closed (memory spill failing)');
  }

  async push(batch: UsageBatch, maxEvents: number): Promise<number> {
    this.check();
    this.batches.push(batch);
    let dropped = 0;
    while (this.count() > maxEvents) dropped += this.batches.shift()?.events.length ?? 0;
    return dropped;
  }

  async pop(): Promise<UsageBatch | null> {
    this.check();
    return this.batches.shift() ?? null;
  }

  async unshift(batch: UsageBatch): Promise<void> {
    this.check();
    this.batches.unshift(batch);
  }

  async size(): Promise<number> {
    this.check();
    return this.count();
  }

  private count(): number {
    return this.batches.reduce((n, b) => n + b.events.length, 0);
  }
}

export interface UsageBufferOptions {
  flushIntervalMs: number;
  batchSize: number;
  bufferMax: number;
  spillMax: number;
  /** First retry delay after a failed insert; doubles up to maxBackoffMs. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface UsageStats {
  flushed: number;
  spilled: number;
  dropped: number;
  failedInserts: number;
}

/** Batches drained from the spill list per flush, so recovery does not starve new events. */
const SPILL_DRAIN_PER_FLUSH = 20;

export class UsageBuffer {
  private current: UsageEvent[] = [];
  private pending: UsageBatch[] = [];
  private toSpill: UsageBatch[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private backoffMs = 0;
  private nextAttemptAt = 0;
  private closed = false;
  readonly stats: UsageStats = { flushed: 0, spilled: 0, dropped: 0, failedInserts: 0 };

  constructor(
    private readonly sink: UsageSink,
    private readonly spill: SpillQueue | null,
    private readonly logger: Logger,
    private readonly options: UsageBufferOptions,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.flush(), this.options.flushIntervalMs);
    this.timer.unref();
  }

  /** Events held in this process (not yet written or spilled). */
  get buffered(): number {
    return this.current.length + this.pending.reduce((n, b) => n + b.events.length, 0);
  }

  add(event: UsageEvent): void {
    try {
      this.current.push(event);
      if (this.current.length >= this.options.batchSize) void this.flush();
      this.enforceMemoryCap();
    } catch (err) {
      this.logger.error({ error: err instanceof Error ? err.message : String(err) }, 'usage event could not be buffered');
    }
  }

  /** One flush cycle. Concurrent calls share the running one. */
  flush(): Promise<void> {
    this.flushing ??= this.runFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  /** Stops the timer, writes what ClickHouse accepts before `deadline`, spills the rest. */
  async close(deadline = this.now() + 5_000): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.nextAttemptAt = 0;
    while (this.buffered > 0 && this.now() < deadline) {
      const before = this.stats.failedInserts;
      await this.flush();
      if (this.stats.failedInserts > before) break; // ClickHouse is failing: spill instead of waiting
    }
    await this.flushing;
    this.cut();
    this.toSpill.push(...this.pending);
    this.pending = [];
    await this.spillQueued();
    if (this.stats.dropped > 0) this.logger.error({ ...this.stats }, 'usage events were dropped');
  }

  private cut(): void {
    while (this.current.length > 0) {
      this.pending.push({ id: randomUUID(), events: this.current.splice(0, this.options.batchSize) });
    }
  }

  private enforceMemoryCap(): void {
    let over = this.buffered - this.options.bufferMax;
    if (over <= 0) return;
    this.cut();
    while (over > 0) {
      const batch = this.pending.shift();
      if (!batch) break;
      this.toSpill.push(batch);
      over -= batch.events.length;
    }
    void this.flush();
  }

  private async runFlush(): Promise<void> {
    await this.writePending();
    // add() may have queued batches for spilling while the writes above were in flight.
    await this.spillQueued();
  }

  private async writePending(): Promise<void> {
    await this.spillQueued();
    this.cut();
    if (this.now() < this.nextAttemptAt) return;
    while (this.pending.length > 0) {
      const batch = this.pending[0];
      if (!batch || !(await this.write(batch))) return;
      // The memory cap may have moved this batch to the spill queue during the write.
      this.remove(this.pending, batch);
      this.remove(this.toSpill, batch);
    }
    await this.drainSpill();
  }

  /** Inserts one batch. On failure, schedules the next attempt with backoff. */
  private async write(batch: UsageBatch): Promise<boolean> {
    try {
      await this.sink.insert(batch);
      this.stats.flushed += batch.events.length;
      this.backoffMs = 0;
      this.nextAttemptAt = 0;
      return true;
    } catch (err) {
      this.stats.failedInserts++;
      const base = this.options.baseBackoffMs ?? 1_000;
      this.backoffMs = Math.min(this.options.maxBackoffMs ?? 30_000, this.backoffMs === 0 ? base : this.backoffMs * 2);
      this.nextAttemptAt = this.now() + this.backoffMs;
      this.logger.warn(
        { error: err instanceof Error ? err.message : String(err), buffered: this.buffered, retryInMs: this.backoffMs },
        'usage events could not be written to ClickHouse; will retry',
      );
      return false;
    }
  }

  private async spillQueued(): Promise<void> {
    while (this.toSpill.length > 0) {
      const batch = this.toSpill.shift();
      if (!batch) break;
      if (!this.spill) {
        this.drop(batch.events.length, 'no spill queue configured');
        continue;
      }
      try {
        const dropped = await this.spill.push(batch, this.options.spillMax);
        this.stats.spilled += batch.events.length;
        if (dropped > 0) this.drop(dropped, 'spill list full; oldest events dropped');
      } catch (err) {
        this.drop(batch.events.length, `spill failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async drainSpill(): Promise<void> {
    if (!this.spill) return;
    for (let i = 0; i < SPILL_DRAIN_PER_FLUSH; i++) {
      let batch: UsageBatch | null;
      try {
        batch = await this.spill.pop();
      } catch {
        return; // Redis unavailable: try again next cycle
      }
      if (!batch) return;
      if (!(await this.write(batch))) {
        await this.spill.unshift(batch).catch(() => this.drop(batch.events.length, 'spilled batch could not be put back'));
        return;
      }
    }
  }

  private remove(list: UsageBatch[], batch: UsageBatch): void {
    const i = list.indexOf(batch);
    if (i >= 0) list.splice(i, 1);
  }

  private drop(events: number, reason: string): void {
    this.stats.dropped += events;
    this.logger.error({ dropped: events, totalDropped: this.stats.dropped, reason }, 'usage events dropped');
  }
}
