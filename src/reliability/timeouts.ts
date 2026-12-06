/**
 * Abort reasons for the gateway's own timeouts, so an aborted upstream call can tell
 * "we gave up waiting" (a provider failure) from "the client went away" (not a failure).
 */
export type TimeoutPhase = 'connect' | 'ttft' | 'idle' | 'attempt' | 'request';

export class GatewayTimeout extends Error {
  constructor(public readonly phase: TimeoutPhase) {
    super(`${phase} timeout`);
    this.name = 'GatewayTimeout';
  }
}

/** Why a signal was aborted: one of our timeouts, or anything else (client disconnect). */
export function abortCause(signal: AbortSignal): GatewayTimeout | 'aborted' {
  const reason: unknown = signal.reason;
  return reason instanceof GatewayTimeout ? reason : 'aborted';
}

/** An AbortController that aborts itself with a GatewayTimeout after `ms`. Call clear() when done. */
export function timeoutController(ms: number, phase: TimeoutPhase): { controller: AbortController; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new GatewayTimeout(phase)), ms);
  timer.unref();
  return { controller, clear: () => clearTimeout(timer) };
}

/** Resolves after `ms`, or early (without throwing) when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}
