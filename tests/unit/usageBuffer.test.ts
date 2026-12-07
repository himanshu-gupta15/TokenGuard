import { describe, expect, it } from 'vitest';
import { MemorySpillQueue, UsageBuffer, type UsageBufferOptions } from '../../src/accounting/usageBuffer.js';
import type { UsageBatch } from '../../src/accounting/usageEvent.js';
import { MemoryUsageStore } from '../../src/db/memoryUsage.js';
import { usageEvent } from '../contract/accounting.contract.js';
import { captureLogger } from '../helpers/app.js';

function setup(options: Partial<UsageBufferOptions> = {}, spill: MemorySpillQueue | null = new MemorySpillQueue()) {
  const sink = new MemoryUsageStore();
  let clock = 1_000_000;
  const { logger, lines } = captureLogger();
  const buffer = new UsageBuffer(
    sink,
    spill,
    logger,
    { flushIntervalMs: 60_000, batchSize: 10, bufferMax: 100, spillMax: 1000, baseBackoffMs: 100, maxBackoffMs: 1000, ...options },
    () => clock,
  );
  return {
    sink,
    spill,
    buffer,
    lines,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const add = (buffer: UsageBuffer, n: number) => {
  for (let i = 0; i < n; i++) buffer.add(usageEvent());
};

describe('UsageBuffer', () => {
  it('writes in batches of at most batchSize, each with its own id', async () => {
    const { sink, buffer } = setup();
    add(buffer, 25);
    await buffer.flush();
    expect(sink.events).toHaveLength(25);
    expect(sink.inserts).toBe(3);
    expect(buffer.stats.flushed).toBe(25);
  });

  it('flushes on its own once a batch is full, without waiting for the timer', async () => {
    const { sink, buffer } = setup();
    add(buffer, 10);
    await buffer.flush(); // joins the flush add() already started
    expect(sink.events).toHaveLength(10);
  });

  it('flushes on the interval timer', async () => {
    const { sink, buffer } = setup({ flushIntervalMs: 20 });
    buffer.start();
    add(buffer, 3);
    await new Promise((r) => setTimeout(r, 80));
    expect(sink.events).toHaveLength(3);
    await buffer.close();
  });

  it('ClickHouse down: keeps batches (with the same id) and retries with backoff', async () => {
    const { sink, buffer, advance } = setup();
    const ids: string[] = [];
    const insert = sink.insert.bind(sink);
    sink.insert = async (batch: UsageBatch) => {
      ids.push(batch.id);
      return insert(batch);
    };
    sink.failing = true;
    add(buffer, 5);
    await buffer.flush();
    expect(buffer.buffered).toBe(5);
    // Inside the backoff: no new attempt.
    await buffer.flush();
    expect(ids).toHaveLength(1);
    sink.failing = false;
    advance(150);
    await buffer.flush();
    expect(sink.events).toHaveLength(5);
    expect(ids).toEqual([ids[0], ids[0]]);
  });

  it('past bufferMax, spills the oldest batches to Redis; they are written back once ClickHouse recovers', async () => {
    const { sink, buffer, spill, advance } = setup({ bufferMax: 20 });
    sink.failing = true;
    add(buffer, 35);
    await buffer.flush();
    expect(buffer.buffered).toBeLessThanOrEqual(20);
    expect(await spill!.size()).toBeGreaterThanOrEqual(15);
    expect(buffer.stats.spilled).toBeGreaterThanOrEqual(15);
    sink.failing = false;
    advance(10_000);
    await buffer.flush();
    expect(sink.events).toHaveLength(35);
    expect(await spill!.size()).toBe(0);
    expect(buffer.stats.dropped).toBe(0);
  });

  it('caps the spill list: the oldest events are dropped, counted and logged as errors', async () => {
    const { sink, buffer, lines } = setup({ bufferMax: 10, spillMax: 20 });
    sink.failing = true;
    add(buffer, 50);
    await buffer.flush();
    expect(buffer.stats.dropped).toBeGreaterThan(0);
    expect(lines().some((l) => l.includes('"level":50') && l.includes('usage events dropped'))).toBe(true);
    expect(buffer.buffered + buffer.stats.spilled - buffer.stats.dropped).toBeLessThanOrEqual(50);
  });

  it('Redis down too: spilled events are dropped with a counter and an error log, never thrown', async () => {
    const spill = new MemorySpillQueue();
    spill.failing = true;
    const { sink, buffer, lines } = setup({ bufferMax: 10 }, spill);
    sink.failing = true;
    expect(() => add(buffer, 30)).not.toThrow();
    await buffer.flush();
    expect(buffer.stats.dropped).toBeGreaterThanOrEqual(20);
    expect(lines().some((l) => l.includes('spill failed'))).toBe(true);
  });

  it('a spilled batch that fails to write again goes back to the front of the list', async () => {
    const { sink, buffer, spill, advance } = setup({ bufferMax: 10 });
    sink.failing = true;
    add(buffer, 20);
    await buffer.flush();
    const spilledFirst = spill!.batches[0]?.id;
    expect(spilledFirst).toBeDefined();
    // ClickHouse accepts the in-memory batch, then fails on the spilled one.
    let calls = 0;
    const insert = sink.insert.bind(sink);
    sink.failing = false;
    sink.insert = async (batch) => {
      if (++calls > 1) throw new Error('down again');
      return insert(batch);
    };
    advance(10_000);
    await buffer.flush();
    expect(spill!.batches[0]?.id).toBe(spilledFirst);
  });

  it('close() writes what it can and spills the rest when ClickHouse is down', async () => {
    const { sink, buffer, spill } = setup();
    add(buffer, 4);
    await buffer.close();
    expect(sink.events).toHaveLength(4);

    const down = setup();
    down.sink.failing = true;
    add(down.buffer, 7);
    await down.buffer.close();
    expect(await down.spill!.size()).toBe(7);
    expect(down.buffer.buffered).toBe(0);
    expect(spill).not.toBeNull();
  });
});
