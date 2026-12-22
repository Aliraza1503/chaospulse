import { ChaosConfig, ResilienceConfig, ScheduleConfig } from '../types';

export interface ScenarioPreset {
  id: string;
  name: string;
  badge: string;
  badgeTone: 'cyan' | 'warn' | 'err' | 'ok' | 'violet';
  description: string;
  preferTargetSubstring?: string;
  seed: number;
  schedule: ScheduleConfig;
  chaos: ChaosConfig;
  resilience: ResilienceConfig;
}

export const DEFAULT_RESILIENCE: ResilienceConfig = {
  requestTimeoutBudgetMs: 4000,
  circuitBreaker: {
    enabled: true,
    windowMs: 8000,
    bucketMs: 1000,
    minRequests: 6,
    failureThreshold: 0.35,
    consecutiveThreshold: 4,
    resetTimeoutMs: 3000,
    halfOpenMaxProbes: 2,
    halfOpenSuccessThreshold: 2
  },
  retryPolicy: {
    enabled: true,
    maxRetries: 1,
    baseDelayMs: 40,
    maxDelayMs: 400,
    maxRetryAfterMs: 1500
  },
  cacheLayer: {
    enabled: true,
    maxEntries: 500,
    ttlMs: 8000,
    staleWhileRevalidateMs: 12000,
    maxStaleAgeMs: 60000,
    allowStaleOnOpen: true,
    varyHeaders: []
  }
};

export const SCENARIO_PRESETS: ScenarioPreset[] = [
  {
    id: 'flash-sale-ab',
    name: 'Flash Sale Spike',
    badge: 'RECOMMENDED A/B',
    badgeTone: 'cyan',
    description:
      'Simulates a sudden 4.5x traffic burst with 22% upstream failures and TCP resets. Watch hardened mode absorb faults via cache, retries, and breaker shedding.',
    preferTargetSubstring: 'orders',
    seed: 20261219,
    schedule: {
      profile: 'spike',
      durationSec: 18,
      targetRps: 30,
      baselineRps: 20,
      spikeRps: 90,
      spikeStartSec: 5,
      spikeDurationSec: 5,
      concurrency: 35,
      timeoutMs: 3000,
      connectTimeoutMs: 2000,
      gracePeriodMs: 3000,
      expectJson: true,
      arrivalJitterRatio: 0.05,
      slo: { availabilityTargetPct: 98.5, p95TargetMs: 150 }
    },
    chaos: {
      connectionResetRate: 0.03,
      latencyMs: 20,
      jitterMs: 15,
      error5xxRate: 0.22,
      malformedJsonRate: 0.02,
      upstreamTimeoutMs: 2500,
      retryAfterSec: 1,
      faultPlacement: 'upstream',
      spikeOnlyFaults: false
    },
    resilience: DEFAULT_RESILIENCE
  },
  {
    id: 'brownout-recovery',
    name: 'Brownout Recovery Drill',
    badge: 'BREAKER DEMO',
    badgeTone: 'ok',
    description:
      'Starts healthy (0% faults), hits a 60% upstream brownout strictly during the spike window, trips OPEN, serves stale fallback, then probes back to CLOSED.',
    preferTargetSubstring: 'orders',
    seed: 77421,
    schedule: {
      profile: 'spike',
      durationSec: 20,
      targetRps: 25,
      baselineRps: 25,
      spikeRps: 60,
      spikeStartSec: 5,
      spikeDurationSec: 5,
      concurrency: 30,
      timeoutMs: 3000,
      connectTimeoutMs: 2000,
      gracePeriodMs: 3000,
      expectJson: true,
      arrivalJitterRatio: 0.02,
      slo: { availabilityTargetPct: 99.0, p95TargetMs: 120 }
    },
    chaos: {
      connectionResetRate: 0.05,
      latencyMs: 35,
      jitterMs: 20,
      error5xxRate: 0.65,
      malformedJsonRate: 0,
      upstreamTimeoutMs: 2000,
      retryAfterSec: 1,
      faultPlacement: 'upstream',
      spikeOnlyFaults: true
    },
    resilience: {
      ...DEFAULT_RESILIENCE,
      circuitBreaker: {
        ...DEFAULT_RESILIENCE.circuitBreaker,
        minRequests: 4,
        failureThreshold: 0.4,
        consecutiveThreshold: 3,
        resetTimeoutMs: 2500,
        halfOpenMaxProbes: 2,
        halfOpenSuccessThreshold: 2
      },
      cacheLayer: {
        ...DEFAULT_RESILIENCE.cacheLayer,
        ttlMs: 2000,
        staleWhileRevalidateMs: 3000,
        maxStaleAgeMs: 30000,
        allowStaleOnOpen: true
      }
    }
  },
  {
    id: 'catalog-n-plus-1',
    name: 'Database N+1 Ramp',
    badge: 'CACHE TEST',
    badgeTone: 'warn',
    description:
      'Ramps traffic against the uncached catalog service (simulated N+1 delay). Demonstrates dramatic p95 collapse once LRU + single-flight coalescing is active.',
    preferTargetSubstring: 'catalog',
    seed: 55109,
    schedule: {
      profile: 'ramp',
      durationSec: 16,
      targetRps: 25,
      startRps: 5,
      endRps: 55,
      concurrency: 40,
      timeoutMs: 4000,
      connectTimeoutMs: 2000,
      gracePeriodMs: 3000,
      expectJson: true,
      arrivalJitterRatio: 0.05,
      slo: { availabilityTargetPct: 99.0, p95TargetMs: 200 }
    },
    chaos: {
      connectionResetRate: 0,
      latencyMs: 40,
      jitterMs: 25,
      error5xxRate: 0.05,
      malformedJsonRate: 0,
      upstreamTimeoutMs: 3500,
      retryAfterSec: 1,
      faultPlacement: 'upstream',
      spikeOnlyFaults: false
    },
    resilience: DEFAULT_RESILIENCE
  },
  {
    id: 'retry-storm',
    name: 'Retry Storm Trap',
    badge: 'HIGH RISK',
    badgeTone: 'err',
    description:
      'Aggressive retries (3x) with no circuit breaker against a 45% failing upstream. Triggers the Retry-Storm Risk detector (>1.6x amplification).',
    preferTargetSubstring: 'orders',
    seed: 91100,
    schedule: {
      profile: 'constant',
      durationSec: 14,
      targetRps: 30,
      concurrency: 30,
      timeoutMs: 3000,
      connectTimeoutMs: 2000,
      gracePeriodMs: 3000,
      expectJson: true,
      arrivalJitterRatio: 0.04,
      slo: { availabilityTargetPct: 95.0, p95TargetMs: 250 }
    },
    chaos: {
      connectionResetRate: 0.05,
      latencyMs: 15,
      jitterMs: 10,
      error5xxRate: 0.45,
      malformedJsonRate: 0,
      upstreamTimeoutMs: 2000,
      retryAfterSec: 0,
      faultPlacement: 'upstream',
      spikeOnlyFaults: false
    },
    resilience: {
      ...DEFAULT_RESILIENCE,
      circuitBreaker: { ...DEFAULT_RESILIENCE.circuitBreaker, enabled: false },
      cacheLayer: { ...DEFAULT_RESILIENCE.cacheLayer, enabled: false },
      retryPolicy: {
        enabled: true,
        maxRetries: 3,
        baseDelayMs: 20,
        maxDelayMs: 150,
        maxRetryAfterMs: 500
      }
    }
  },
  {
    id: 'silent-corruption',
    name: 'Silent JSON Corruption',
    badge: 'INTEGRITY',
    badgeTone: 'violet',
    description:
      'Injects 18% truncated JSON inside HTTP 200 OK responses. Proves strict payload validation catches silent corruption and blocks cache poisoning.',
    preferTargetSubstring: 'orders',
    seed: 314159,
    schedule: {
      profile: 'constant',
      durationSec: 14,
      targetRps: 25,
      concurrency: 20,
      timeoutMs: 3000,
      connectTimeoutMs: 2000,
      gracePeriodMs: 3000,
      expectJson: true,
      arrivalJitterRatio: 0,
      slo: { availabilityTargetPct: 99.0, p95TargetMs: 120 }
    },
    chaos: {
      connectionResetRate: 0,
      latencyMs: 10,
      jitterMs: 5,
      error5xxRate: 0,
      malformedJsonRate: 0.18,
      upstreamTimeoutMs: 2500,
      retryAfterSec: 1,
      faultPlacement: 'upstream',
      spikeOnlyFaults: false
    },
    resilience: {
      ...DEFAULT_RESILIENCE,
      cacheLayer: { ...DEFAULT_RESILIENCE.cacheLayer, ttlMs: 1000, staleWhileRevalidateMs: 1000 }
    }
  }
];
