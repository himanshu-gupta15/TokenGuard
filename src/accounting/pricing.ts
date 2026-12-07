/**
 * Model prices (USD per million tokens) from the append-only ModelPrice table.
 *
 * - The price used is the latest row whose effectiveFrom is at or before the request time, so a
 *   price change never rewrites the cost of earlier requests.
 * - A model with no price is NOT billed $0 (that would be a budget loophole). It gets a
 *   conservative default (DEFAULT_PRICE_*_PER_MTOK, else the highest price in the table), the
 *   usage event is flagged price_missing, and a warning is logged at most once per model per hour.
 * - Rows are cached in memory and reloaded every `ttlMs`. If a reload fails the previous rows
 *   are kept.
 */
import type { ModelPrice } from '../db/store.js';
import type { Logger } from '../logger.js';

export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
}

export interface PriceQuote extends Price {
  /** True when no price row matched and the default price was used. */
  missing: boolean;
}

export interface PriceSource {
  listModelPrices(): Promise<ModelPrice[]>;
}

/** Used only when the table is empty and no DEFAULT_PRICE_* is configured. */
export const FALLBACK_PRICE: Price = { inputPerMTok: 15, outputPerMTok: 75 };

const MISSING_WARNING_INTERVAL_MS = 60 * 60 * 1000;
const MICROS = 1_000_000;

/**
 * Cost in integer micro-dollars, rounded up. A price per million tokens is micro-dollars per
 * token, so the cost is just tokens × price. The epsilon absorbs float noise (0.15 × 1000).
 */
export function costMicros(price: Price, promptTokens: number, completionTokens: number): number {
  const exact = promptTokens * price.inputPerMTok + completionTokens * price.outputPerMTok;
  return Math.max(0, Math.ceil(exact - 1e-6));
}

export const microsToUsd = (micros: number): number => micros / MICROS;
export const usdToMicros = (usd: number): number => Math.round(usd * MICROS);

const modelKey = (provider: string, upstreamModel: string) => `${provider}\u0000${upstreamModel}`;

export class PriceBook {
  /** Rows per model, oldest effectiveFrom first. */
  private rows = new Map<string, ModelPrice[]>();
  private highest: Price | null = null;
  private loadedAt = -Infinity;
  private loading: Promise<void> | null = null;
  private readonly warned = new Map<string, number>();
  private lastLoadWarning = 0;

  constructor(
    private readonly source: PriceSource,
    private readonly ttlMs: number,
    private readonly logger: Logger,
    private readonly defaults: Partial<Price> = {},
    private readonly now: () => number = Date.now,
  ) {}

  /** Forces a reload on the next quote (after an admin price change). */
  invalidate(): void {
    this.loadedAt = -Infinity;
  }

  async quote(provider: string, upstreamModel: string, at: Date): Promise<PriceQuote> {
    await this.refresh();
    const rows = this.rows.get(modelKey(provider, upstreamModel)) ?? [];
    let match: ModelPrice | undefined;
    for (const row of rows) {
      if (row.effectiveFrom.getTime() <= at.getTime()) match = row;
      else break;
    }
    if (match) return { inputPerMTok: match.inputPerMTok, outputPerMTok: match.outputPerMTok, missing: false };
    this.warnMissing(provider, upstreamModel);
    return { ...this.defaultPrice(), missing: true };
  }

  /** DEFAULT_PRICE_* if set, else the highest input/output price in the table. */
  defaultPrice(): Price {
    const highest = this.highest ?? FALLBACK_PRICE;
    return {
      inputPerMTok: this.defaults.inputPerMTok ?? highest.inputPerMTok,
      outputPerMTok: this.defaults.outputPerMTok ?? highest.outputPerMTok,
    };
  }

  private async refresh(): Promise<void> {
    if (this.now() - this.loadedAt < this.ttlMs) return;
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  private async load(): Promise<void> {
    try {
      const all = await this.source.listModelPrices();
      const rows = new Map<string, ModelPrice[]>();
      for (const row of all) {
        const key = modelKey(row.provider, row.upstreamModel);
        const list = rows.get(key) ?? [];
        list.push(row);
        rows.set(key, list);
      }
      for (const list of rows.values()) list.sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
      this.rows = rows;
      this.highest =
        all.length === 0
          ? null
          : { inputPerMTok: Math.max(...all.map((r) => r.inputPerMTok)), outputPerMTok: Math.max(...all.map((r) => r.outputPerMTok)) };
      this.loadedAt = this.now();
    } catch (err) {
      // Keep the previous rows. Retry on the next quote, but do not hammer a down database.
      this.loadedAt = this.now() - this.ttlMs + Math.min(this.ttlMs, 5_000);
      if (this.now() - this.lastLoadWarning > 10_000) {
        this.lastLoadWarning = this.now();
        this.logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'price table could not be loaded; using cached prices');
      }
    }
  }

  private warnMissing(provider: string, upstreamModel: string): void {
    const key = modelKey(provider, upstreamModel);
    const last = this.warned.get(key);
    if (last !== undefined && this.now() - last < MISSING_WARNING_INTERVAL_MS) return;
    this.warned.set(key, this.now());
    this.logger.warn({ provider, upstreamModel, defaultPrice: this.defaultPrice() }, 'no price for model; billing the conservative default price');
  }
}
