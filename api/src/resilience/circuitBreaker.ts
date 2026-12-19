export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerConfig {
  enabled: boolean;
  windowMs: number;
  bucketMs: number;
  minRequests: number;
  failureThreshold: number; // 0..1 ratio
  consecutiveThreshold: number;
  resetTimeoutMs: number;
  halfOpenMaxProbes: number;
  halfOpenSuccessThreshold: number;
}

export interface CircuitTransitionEvent {
  tsMs: number;
  fromState: CircuitState;
  toState: CircuitState;
  reason: string;
  failureRate: number;
  sampleCount: number;
  consecutiveFailures: number;
  probeSuccesses: number;
}

export interface CircuitSnapshot {
  state: CircuitState;
  failureRate: number;
  sampleCount: number;
  failureCount: number;
  consecutiveFailures: number;
  halfOpenInFlight: number;
  halfOpenSuccesses: number;
  openedAtMs: number | null;
  totalTrips: number;
  totalRejectedOpen: number;
}

interface TimeBucket {
  bucketId: number;
  total: number;
  failures: number;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  enabled: false,
  windowMs: 10_000,
  bucketMs: 1_000,
  minRequests: 10,
  failureThreshold: 0.5,
  consecutiveThreshold: 5,
  resetTimeoutMs: 5_000,
  halfOpenMaxProbes: 2,
  halfOpenSuccessThreshold: 2
};

export class CircuitBreaker {
  private readonly cfg: CircuitBreakerConfig;
  private readonly nowFn: () => number;
  private readonly listeners: Array<(ev: CircuitTransitionEvent) => void> = [];

  private state: CircuitState = 'CLOSED';
  private buckets: TimeBucket[] = [];
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;
  private totalTrips = 0;
  private totalRejectedOpen = 0;

  constructor(
    config: Partial<CircuitBreakerConfig> = {},
    nowFn: () => number = () => Date.now()
  ) {
    this.cfg = {
      ...DEFAULT_CIRCUIT_BREAKER_CONFIG,
      ...config
    };
    this.cfg.windowMs = Math.max(1000, this.cfg.windowMs);
    this.cfg.bucketMs = Math.max(100, Math.min(this.cfg.windowMs, this.cfg.bucketMs));
    this.cfg.minRequests = Math.max(1, Math.floor(this.cfg.minRequests));
    this.cfg.failureThreshold = Math.max(0.01, Math.min(1, this.cfg.failureThreshold));
    this.cfg.consecutiveThreshold = Math.max(1, Math.floor(this.cfg.consecutiveThreshold));
    this.cfg.resetTimeoutMs = Math.max(100, this.cfg.resetTimeoutMs);
    this.cfg.halfOpenMaxProbes = Math.max(1, Math.floor(this.cfg.halfOpenMaxProbes));
    this.cfg.halfOpenSuccessThreshold = Math.max(1, Math.floor(this.cfg.halfOpenSuccessThreshold));
    this.nowFn = nowFn;
  }

  onTransition(listener: (ev: CircuitTransitionEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  get config(): CircuitBreakerConfig {
    return this.cfg;
  }

  private pruneBuckets(nowMs: number): void {
    const cutoff = Math.floor((nowMs - this.cfg.windowMs) / this.cfg.bucketMs);
    while (this.buckets.length > 0 && this.buckets[0].bucketId <= cutoff) {
      this.buckets.shift();
    }
  }

  private recordInBucket(nowMs: number, failed: boolean): void {
    this.pruneBuckets(nowMs);
    const bucketId = Math.floor(nowMs / this.cfg.bucketMs);
    const tail = this.buckets[this.buckets.length - 1];
    if (tail && tail.bucketId === bucketId) {
      tail.total += 1;
      if (failed) tail.failures += 1;
    } else {
      this.buckets.push({
        bucketId,
        total: 1,
        failures: failed ? 1 : 0
      });
    }
  }

  private computeWindowStats(nowMs: number): { sampleCount: number; failureCount: number; failureRate: number } {
    this.pruneBuckets(nowMs);
    let sampleCount = 0;
    let failureCount = 0;
    for (const b of this.buckets) {
      sampleCount += b.total;
      failureCount += b.failures;
    }
    return {
      sampleCount,
      failureCount,
      failureRate: sampleCount > 0 ? failureCount / sampleCount : 0
    };
  }

  private transition(toState: CircuitState, reason: string, nowMs: number): void {
    if (this.state === toState) return;
    const fromState = this.state;
    const stats = this.computeWindowStats(nowMs);
    this.state = toState;

    if (toState === 'OPEN') {
      this.openedAtMs = nowMs;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
      this.totalTrips += 1;
    } else if (toState === 'HALF_OPEN') {
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
    } else if (toState === 'CLOSED') {
      this.openedAtMs = null;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
      this.consecutiveFailures = 0;
      this.buckets = [];
    }

    const ev: CircuitTransitionEvent = {
      tsMs: nowMs,
      fromState,
      toState,
      reason,
      failureRate: Number(stats.failureRate.toFixed(4)),
      sampleCount: stats.sampleCount,
      consecutiveFailures: this.consecutiveFailures,
      probeSuccesses: toState === 'CLOSED' ? this.cfg.halfOpenSuccessThreshold : this.halfOpenSuccesses
    };
    for (const fn of this.listeners) {
      fn(ev);
    }
  }

  private maybeAdvanceFromOpen(nowMs: number): void {
    if (this.state === 'OPEN' && this.openedAtMs !== null) {
      if (nowMs - this.openedAtMs >= this.cfg.resetTimeoutMs) {
        this.transition('HALF_OPEN', 'reset_timeout_elapsed', nowMs);
      }
    }
  }

  canExecute(): { allowed: boolean; isProbe: boolean; state: CircuitState } {
    if (!this.cfg.enabled) {
      return { allowed: true, isProbe: false, state: 'CLOSED' };
    }
    const nowMs = this.nowFn();
    this.maybeAdvanceFromOpen(nowMs);

    if (this.state === 'CLOSED') {
      return { allowed: true, isProbe: false, state: 'CLOSED' };
    }
    if (this.state === 'OPEN') {
      this.totalRejectedOpen += 1;
      return { allowed: false, isProbe: false, state: 'OPEN' };
    }
    // HALF_OPEN: allow bounded concurrent probes
    if (this.halfOpenInFlight < this.cfg.halfOpenMaxProbes) {
      this.halfOpenInFlight += 1;
      return { allowed: true, isProbe: true, state: 'HALF_OPEN' };
    }
    this.totalRejectedOpen += 1;
    return { allowed: false, isProbe: false, state: 'HALF_OPEN' };
  }

  isOpen(): boolean {
    if (!this.cfg.enabled) return false;
    const nowMs = this.nowFn();
    this.maybeAdvanceFromOpen(nowMs);
    return this.state === 'OPEN';
  }

  recordSuccess(wasProbe = false): void {
    if (!this.cfg.enabled) return;
    const nowMs = this.nowFn();

    if (this.state === 'HALF_OPEN') {
      if (wasProbe && this.halfOpenInFlight > 0) {
        this.halfOpenInFlight -= 1;
      }
      this.halfOpenSuccesses += 1;
      this.recordInBucket(nowMs, false);
      this.consecutiveFailures = 0;
      if (this.halfOpenSuccesses >= this.cfg.halfOpenSuccessThreshold) {
        this.transition(
          'CLOSED',
          `half_open_probes_succeeded:${this.halfOpenSuccesses}`,
          nowMs
        );
      }
      return;
    }

    if (this.state === 'CLOSED') {
      this.consecutiveFailures = 0;
      this.recordInBucket(nowMs, false);
    }
  }

  recordFailure(wasProbe = false, reason = 'upstream_failure'): void {
    if (!this.cfg.enabled) return;
    const nowMs = this.nowFn();

    if (this.state === 'HALF_OPEN') {
      if (wasProbe && this.halfOpenInFlight > 0) {
        this.halfOpenInFlight -= 1;
      }
      this.consecutiveFailures += 1;
      this.recordInBucket(nowMs, true);
      this.transition('OPEN', `half_open_probe_failed:${reason}`, nowMs);
      return;
    }

    if (this.state === 'CLOSED') {
      this.consecutiveFailures += 1;
      this.recordInBucket(nowMs, true);
      const stats = this.computeWindowStats(nowMs);
      const rateTripped =
        stats.sampleCount >= this.cfg.minRequests &&
        stats.failureRate >= this.cfg.failureThreshold;
      const consecTripped =
        stats.sampleCount >= this.cfg.minRequests &&
        this.consecutiveFailures >= this.cfg.consecutiveThreshold;

      if (rateTripped) {
        this.transition(
          'OPEN',
          `failure_rate_${(stats.failureRate * 100).toFixed(1)}pct_over_${stats.sampleCount}_reqs`,
          nowMs
        );
      } else if (consecTripped) {
        this.transition(
          'OPEN',
          `consecutive_failures_${this.consecutiveFailures}`,
          nowMs
        );
      }
    }
  }

  getSnapshot(): CircuitSnapshot {
    const nowMs = this.nowFn();
    this.maybeAdvanceFromOpen(nowMs);
    const stats = this.computeWindowStats(nowMs);
    return {
      state: this.cfg.enabled ? this.state : 'CLOSED',
      failureRate: Number(stats.failureRate.toFixed(4)),
      sampleCount: stats.sampleCount,
      failureCount: stats.failureCount,
      consecutiveFailures: this.consecutiveFailures,
      halfOpenInFlight: this.halfOpenInFlight,
      halfOpenSuccesses: this.halfOpenSuccesses,
      openedAtMs: this.openedAtMs,
      totalTrips: this.totalTrips,
      totalRejectedOpen: this.totalRejectedOpen
    };
  }

  reset(): void {
    this.state = 'CLOSED';
    this.buckets = [];
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
    this.totalTrips = 0;
    this.totalRejectedOpen = 0;
  }
}
