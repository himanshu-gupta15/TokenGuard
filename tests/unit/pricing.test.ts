import { describe, expect, it } from 'vitest';
import { costMicros, FALLBACK_PRICE, microsToUsd, PriceBook, usdToMicros } from '../../src/accounting/pricing.js';
import { MemoryStore } from '../../src/db/memoryStore.js';
import { captureLogger } from '../helpers/app.js';

const jan = new Date('2026-01-01T00:00:00Z');
const feb = new Date('2026-02-01T00:00:00Z');

async function book(opts: { defaults?: { inputPerMTok?: number; outputPerMTok?: number } } = {}) {
  const store = new MemoryStore();
  let clock = Date.parse('2026-03-01T00:00:00Z');
  const { logger, lines } = captureLogger();
  const prices = new PriceBook(store, 30_000, logger, opts.defaults ?? {}, () => clock);
  return {
    store,
    prices,
    lines,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('costMicros', () => {
  it('is tokens × price per million, in micro-dollars, rounded up', () => {
    expect(costMicros({ inputPerMTok: 0.15, outputPerMTok: 0.6 }, 1000, 500)).toBe(450);
    expect(costMicros({ inputPerMTok: 0.15, outputPerMTok: 0.6 }, 1, 0)).toBe(1); // 0.15 µ$ rounds up
    expect(costMicros({ inputPerMTok: 0, outputPerMTok: 0 }, 1000, 1000)).toBe(0);
    expect(microsToUsd(450)).toBe(0.00045);
    expect(usdToMicros(1.25)).toBe(1_250_000);
  });
});

describe('PriceBook', () => {
  it('uses the price in effect at the request time, so later changes never rewrite history', async () => {
    const { store, prices } = await book();
    await store.addModelPrice({ provider: 'groq', upstreamModel: 'llama', inputPerMTok: 1, outputPerMTok: 2, effectiveFrom: jan });
    await store.addModelPrice({ provider: 'groq', upstreamModel: 'llama', inputPerMTok: 3, outputPerMTok: 4, effectiveFrom: feb });
    expect(await prices.quote('groq', 'llama', new Date('2026-01-15T00:00:00Z'))).toEqual({ inputPerMTok: 1, outputPerMTok: 2, missing: false });
    expect(await prices.quote('groq', 'llama', feb)).toEqual({ inputPerMTok: 3, outputPerMTok: 4, missing: false });
    // Before the first row: no price.
    expect((await prices.quote('groq', 'llama', new Date('2025-12-31T00:00:00Z'))).missing).toBe(true);
  });

  it('bills a missing model at the highest price in the table (never $0) and flags it', async () => {
    const { store, prices } = await book();
    await store.addModelPrice({ provider: 'groq', upstreamModel: 'cheap', inputPerMTok: 0.1, outputPerMTok: 9, effectiveFrom: jan });
    await store.addModelPrice({ provider: 'openai', upstreamModel: 'big', inputPerMTok: 5, outputPerMTok: 1, effectiveFrom: jan });
    expect(await prices.quote('mock', 'unknown', feb)).toEqual({ inputPerMTok: 5, outputPerMTok: 9, missing: true });
  });

  it('prefers DEFAULT_PRICE_* when configured, and has a fallback for an empty table', async () => {
    const configured = await book({ defaults: { inputPerMTok: 20, outputPerMTok: 80 } });
    expect(await configured.prices.quote('mock', 'x', feb)).toEqual({ inputPerMTok: 20, outputPerMTok: 80, missing: true });
    const empty = await book();
    expect(await empty.prices.quote('mock', 'x', feb)).toEqual({ ...FALLBACK_PRICE, missing: true });
  });

  it('warns about a missing price at most once per model per hour', async () => {
    const { prices, lines, advance } = await book();
    const warnings = () => lines().filter((l) => l.includes('no price for model')).length;
    await prices.quote('mock', 'x', feb);
    await prices.quote('mock', 'x', feb);
    await prices.quote('mock', 'y', feb);
    expect(warnings()).toBe(2);
    advance(59 * 60_000);
    await prices.quote('mock', 'x', feb);
    expect(warnings()).toBe(2);
    advance(2 * 60_000);
    await prices.quote('mock', 'x', feb);
    expect(warnings()).toBe(3);
  });

  it('caches rows, reloads after invalidate(), and keeps the last rows when the database is down', async () => {
    const { store, prices } = await book();
    await store.addModelPrice({ provider: 'groq', upstreamModel: 'llama', inputPerMTok: 1, outputPerMTok: 2, effectiveFrom: jan });
    await prices.quote('groq', 'llama', feb);
    await store.addModelPrice({ provider: 'groq', upstreamModel: 'llama', inputPerMTok: 7, outputPerMTok: 7, effectiveFrom: new Date('2026-01-20T00:00:00Z') });
    expect((await prices.quote('groq', 'llama', feb)).inputPerMTok).toBe(1); // cached
    prices.invalidate();
    expect((await prices.quote('groq', 'llama', feb)).inputPerMTok).toBe(7);
    store.failing = true;
    prices.invalidate();
    expect(await prices.quote('groq', 'llama', feb)).toEqual({ inputPerMTok: 7, outputPerMTok: 7, missing: false });
  });
});
