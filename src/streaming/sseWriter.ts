/**
 * Writes an SSE response to the client.
 *
 * - Headers are sent only on commit(): until then the gateway can still fall back to another
 *   provider or answer with a normal JSON error. Heartbeats commit the response if the wait for
 *   the first chunk gets long (a comment carries no data, so fallback is still possible after).
 * - Backpressure: when res.write() returns false, the next write waits for 'drain' (or close).
 *   Callers await every write, so the upstream is not read faster than the client consumes.
 * - Heartbeat: an SSE comment (": ping") after `heartbeatMs` without any write.
 */
import type { ServerResponse } from 'node:http';
import type { ApiError } from '../errors.js';

export const SSE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

export class SseWriter {
  private heartbeat: NodeJS.Timeout | null = null;
  private finished = false;

  constructor(
    private readonly res: ServerResponse,
    private readonly heartbeatMs: number,
  ) {}

  /** True once headers are sent: from then on errors must be reported inside the stream. */
  get committed(): boolean {
    return this.res.headersSent;
  }

  /** True when the client is gone or the stream was ended. */
  get closed(): boolean {
    return this.finished || this.res.destroyed || this.res.writableEnded;
  }

  /** Sends status 200 and the SSE headers (plus `extra`) and flushes them. Idempotent. */
  commit(extra: Record<string, string> = {}): void {
    if (this.res.headersSent || this.closed) return;
    this.res.statusCode = 200;
    for (const [name, value] of Object.entries({ ...SSE_HEADERS, ...extra })) this.res.setHeader(name, value);
    this.res.removeHeader('Content-Length');
    this.res.flushHeaders();
  }

  /** Starts the heartbeat timer (call once, before waiting for the provider). */
  startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setTimeout(() => this.beat(), this.heartbeatMs);
    this.heartbeat.unref();
  }

  stopHeartbeat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = null;
  }

  /** Writes one `data:` event. `payload` objects are JSON-encoded. */
  data(payload: string | object): Promise<void> {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return this.write(`data: ${text}\n\n`);
  }

  /** Writes one named event (`event: name`). OpenAI clients ignore events they do not know. */
  event(name: string, payload: object): Promise<void> {
    return this.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  /** Reports a failure inside the stream (OpenAI-style error object), then [DONE]. */
  async fail(error: ApiError): Promise<void> {
    await this.data(error.toBody());
    await this.done();
  }

  /** Writes `data: [DONE]` and ends the response. */
  async done(): Promise<void> {
    await this.write('data: [DONE]\n\n');
    this.end();
  }

  end(): void {
    this.stopHeartbeat();
    if (this.finished) return;
    this.finished = true;
    if (!this.res.writableEnded && !this.res.destroyed) this.res.end();
  }

  private beat(): void {
    this.heartbeat = null;
    if (this.closed) return;
    this.commit();
    // Skip a ping while the client is not reading; it would only add to the backlog.
    if (!this.res.writableNeedDrain) this.res.write(': ping\n\n');
    this.startHeartbeat();
  }

  private async write(text: string): Promise<void> {
    if (this.closed) return;
    this.commit();
    this.heartbeat?.refresh();
    if (!this.res.write(text)) await this.waitForDrain();
  }

  private waitForDrain(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.res.off('drain', done);
        this.res.off('close', done);
        resolve();
      };
      this.res.on('drain', done);
      this.res.on('close', done);
    });
  }
}
