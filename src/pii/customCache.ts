/**
 * Compiled custom detectors per org, cached in process memory for a short time so the request
 * path does not read Postgres every time. A change made through this instance drops the entry
 * at once; other instances pick it up within the TTL.
 *
 * Fails closed: if the detectors cannot be loaded and nothing is cached, get() throws and the
 * request is refused, rather than sent with the org's custom PII unredacted.
 */
import { compileDetectors, type CompiledDetector, type CustomPiiDetector } from './custom.js';

export class CustomDetectorCache {
  private readonly entries = new Map<string, { at: number; detectors: CompiledDetector[] }>();

  constructor(
    private readonly load: (tenantId: string) => Promise<CustomPiiDetector[]>,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 10_000,
  ) {}

  async get(tenantId: string): Promise<CompiledDetector[]> {
    const hit = this.entries.get(tenantId);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.detectors;
    let detectors: CompiledDetector[];
    try {
      detectors = compileDetectors(await this.load(tenantId));
    } catch (err) {
      // Postgres unreachable: the last known detectors are still the org's own rules.
      if (hit) return hit.detectors;
      throw err;
    }
    if (this.entries.size >= this.maxEntries && !this.entries.has(tenantId)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.delete(tenantId);
    this.entries.set(tenantId, { at: this.now(), detectors });
    return detectors;
  }

  invalidate(tenantId: string): void {
    this.entries.delete(tenantId);
  }
}
