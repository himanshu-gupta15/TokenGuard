/**
 * Circuit breaker keyed by provider credential (in process memory, per gateway instance).
 *
 *   closed    -> counts failures; `failureThreshold` failures within `windowMs` opens it.
 *   open      -> every request skips the provider immediately, for `cooldownMs`.
 *   half_open -> after the cooldown one probe request at a time is let through;
 *                `successThreshold` successes close it, any failure opens it again.
 */
export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitOptions {
  failureThreshold: number;
  windowMs: number;
  cooldownMs: number;
  successThreshold: number;
}

/** A permit to call the provider. Report exactly one outcome for it. */
export interface CircuitPermit {
  key: string;
  probe: boolean;
}

export type CircuitDecision = { allowed: true; permit: CircuitPermit } | { allowed: false; retryAfterMs: number };

interface Circuit {
  state: CircuitState;
  failures: number[];
  openedAt: number;
  probeInFlight: boolean;
  probeSuccesses: number;
}

export class CircuitBreaker {
  private readonly circuits = new Map<string, Circuit>();

  constructor(
    private readonly options: CircuitOptions,
    private readonly now: () => number = Date.now,
  ) {}

  state(key: string): CircuitState {
    const circuit = this.circuits.get(key);
    if (!circuit) return 'closed';
    if (circuit.state === 'open' && this.now() - circuit.openedAt >= this.options.cooldownMs) return 'half_open';
    return circuit.state;
  }

  /** Asks to call the provider. Denied while open, or while a half-open probe is in flight. */
  acquire(key: string): CircuitDecision {
    const circuit = this.get(key);
    if (circuit.state === 'open') {
      const waited = this.now() - circuit.openedAt;
      if (waited < this.options.cooldownMs) return { allowed: false, retryAfterMs: this.options.cooldownMs - waited };
      circuit.state = 'half_open';
      circuit.probeSuccesses = 0;
      circuit.probeInFlight = false;
    }
    if (circuit.state === 'half_open') {
      if (circuit.probeInFlight) return { allowed: false, retryAfterMs: 1000 };
      circuit.probeInFlight = true;
      return { allowed: true, permit: { key, probe: true } };
    }
    return { allowed: true, permit: { key, probe: false } };
  }

  success(permit: CircuitPermit): void {
    const circuit = this.get(permit.key);
    if (!permit.probe || circuit.state !== 'half_open') return;
    circuit.probeInFlight = false;
    circuit.probeSuccesses++;
    if (circuit.probeSuccesses >= this.options.successThreshold) {
      circuit.state = 'closed';
      circuit.failures = [];
    }
  }

  failure(permit: CircuitPermit): void {
    const circuit = this.get(permit.key);
    const now = this.now();
    if (permit.probe || circuit.state === 'half_open') {
      this.open(circuit, now);
      return;
    }
    if (circuit.state !== 'closed') return;
    circuit.failures = circuit.failures.filter((t) => now - t < this.options.windowMs);
    circuit.failures.push(now);
    if (circuit.failures.length >= this.options.failureThreshold) this.open(circuit, now);
  }

  /** The call ended without saying anything about provider health (e.g. the client left). */
  release(permit: CircuitPermit): void {
    if (permit.probe) this.get(permit.key).probeInFlight = false;
  }

  private open(circuit: Circuit, now: number): void {
    circuit.state = 'open';
    circuit.openedAt = now;
    circuit.failures = [];
    circuit.probeInFlight = false;
    circuit.probeSuccesses = 0;
  }

  private get(key: string): Circuit {
    let circuit = this.circuits.get(key);
    if (!circuit) {
      circuit = { state: 'closed', failures: [], openedAt: 0, probeInFlight: false, probeSuccesses: 0 };
      this.circuits.set(key, circuit);
    }
    return circuit;
  }
}
