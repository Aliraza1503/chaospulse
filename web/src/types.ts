export type LoadProfile = 'constant' | 'ramp' | 'spike' | 'step';
export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type FaultPlacement = 'upstream' | 'ingress';

export interface TargetRecord {
  id: string;
  name: string;
  baseUrl: string;
  method: string;
  defaultHeaders: Record<string, string>;
  defaultBody: string | null;
  expectJson: boolean;
  createdAt: string;
}

export interface TargetPingResult {
  reachable: boolean;
  statusCode: number | null;
  rttMs: number;
  error: string | null;
}

export interface StepStage {
  atSec: number;
  rps: number;
}

export interface SloConfig {
  availabilityTargetPct: number;
  p95TargetMs: number;
}

export interface SloResult {
  availabilityTargetPct: number;
  observedAvailabilityPct: number;
  p95TargetMs: number;
  observedP95Ms: number;
  errorBudgetRemainingPct: number;
  burnRate: number;
  availabilityMet: boolean;
  latencyMet: boolean;
  passed: boolean;
}

export interface ScheduleConfig {
  profile: LoadProfile;
  durationSec: number;
  targetRps: number;
  startRps?: number;
  endRps?: number;
  baselineRps?: number;
  spikeRps?: number;
  spikeStartSec?: number;
  spikeDurationSec?: number;
  steps?: StepStage[];
  concurrency: number;
  timeoutMs: number;
  connectTimeoutMs: number;
  gracePeriodMs: number;
  expectJson: boolean;
  arrivalJitterRatio: number;
  slo?: SloConfig;
}

export interface ChaosConfig {
  connectionResetRate: number;
  latencyMs: number;
  jitterMs: number;
  error5xxRate: number;
  malformedJsonRate: number;
  upstreamTimeoutMs: number;
  retryAfterSec: number;
  faultPlacement: FaultPlacement;
  spikeOnlyFaults: boolean;
}

export interface ResilienceConfig {
  requestTimeoutBudgetMs: number;
  circuitBreaker: {
    enabled: boolean;
    windowMs: number;
    bucketMs: number;
    minRequests: number;
    failureThreshold: number;
    consecutiveThreshold: number;
    resetTimeoutMs: number;
    halfOpenMaxProbes: number;
    halfOpenSuccessThreshold: number;
  };
  retryPolicy: {
    enabled: boolean;
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
    maxRetryAfterMs: number;
  };
  cacheLayer: {
    enabled: boolean;
    maxEntries: number;
    ttlMs: number;
    staleWhileRevalidateMs: number;
    maxStaleAgeMs: number;
    allowStaleOnOpen: boolean;
    varyHeaders: string[];
  };
}

export interface TelemetryPoint {
  id: number;
  runId: string;
  seq: number;
  tsMs: number;
  elapsedSec: number;
  scheduledRps: number;
  sent: number;
  droppedSaturation: number;
  ok: number;
  err4xx: number;
  err429: number;
  err5xx: number;
  timeouts: number;
  connResets: number;
  badJson: number;
  inFlight: number;
  queueLagMsP95: number;
  p50: number;
  p95: number;
  p99: number;
  p999: number;
  maxMs: number;
  meanMs: number;
  proxyRequests: number;
  injectedFaults: number;
  cacheHits: number;
  cacheMisses: number;
  cacheStaleFallback: number;
  retryAttempts: number;
  retryAmplification: number;
  breakerState: CircuitState;
  upstreamBytesIn: number;
  upstreamBytesOut: number;
}

export interface CircuitEvent {
  id: number;
  runId: string;
  tsMs: number;
  elapsedSec: number;
  fromState: CircuitState;
  toState: CircuitState;
  reason: string;
  failureRate: number;
  sampleCount: number;
  consecutiveFailures: number;
  probeSuccesses: number;
}

export interface RunAnalytics {
  totalSent: number;
  totalErrors: number;
  overallErrorRate: number;
  errorBreakdown: {
    err4xx: number;
    err429: number;
    err5xx: number;
    timeouts: number;
    connResets: number;
    badJson: number;
    droppedSaturation: number;
  };
  p50Median: number;
  p95Median: number;
  p99Max: number;
  cacheHitRate: number;
  staleFallbackCount: number;
  peakRetryAmplification: number;
  maxQueueLagMsP95: number;
  cliff: {
    detected: boolean;
    elapsedSec: number | null;
    reason: 'latency_spike' | 'error_rate' | null;
    baselineMedianP95: number;
    thresholdP95: number;
    triggerP95: number | null;
    triggerErrorRate: number | null;
  };
  mttr: {
    applicable: boolean;
    mttrSec: number | null;
    unrecovered: boolean;
    preSpikeP95: number | null;
    recoveryTargetP95: number | null;
    spikeEndSec: number | null;
    recoveredAtSec: number | null;
  };
  retryStorm: {
    flagged: boolean;
    peakAmplification: number;
    max5xxRateDuringStorm: number;
    affectedSeconds: number[];
  };
  slo?: SloResult;
}

export interface RunRecord {
  id: string;
  targetId: string;
  label: string;
  mode: 'baseline' | 'hardened' | 'custom';
  status: 'queued' | 'running' | 'completed' | 'stopped' | 'error';
  engineMode: 'cpp' | 'node-fallback';
  seed: number | null;
  scheduleConfig: ScheduleConfig;
  chaosConfig: ChaosConfig;
  resilienceConfig: ResilienceConfig;
  summary: Record<string, unknown> | null;
  report: Record<string, unknown> | null;
  exitReason: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}

export interface AbDeltaMetrics {
  baselineP50: number;
  hardenedP50: number;
  deltaP50Ms: number;
  deltaP50Pct: number | null;
  baselineP95: number;
  hardenedP95: number;
  deltaP95Ms: number;
  deltaP95Pct: number | null;
  baselineP99: number;
  hardenedP99: number;
  deltaP99Ms: number;
  deltaP99Pct: number | null;
  baselineErrorRate: number;
  hardenedErrorRate: number;
  deltaErrorRate: number;
  baselineMttrSec: number | null;
  hardenedMttrSec: number | null;
  deltaMttrSec: number | null;
  baselineUnrecovered: boolean;
  hardenedUnrecovered: boolean;
  baselineCacheHitRate: number;
  hardenedCacheHitRate: number;
  baselineRetryAmplification: number;
  hardenedRetryAmplification: number;
  baselineCliffSec: number | null;
  hardenedCliffSec: number | null;
}

export interface AbComparisonRecord {
  id: string;
  baselineRunId: string;
  hardenedRunId: string;
  targetId: string;
  seed: number;
  deltas: AbDeltaMetrics;
  report: Record<string, unknown>;
  reportMarkdown: string;
  createdAt: string;
}

export interface OverviewResponse {
  stats: {
    totalRuns: number;
    completedRuns: number;
    totalRequestsTested: number;
    avgP95Ms: number;
    sloPassRatePct: number;
    bestErrorReductionPp: number;
    bestP95ReductionPct: number;
    totalTargets: number;
    totalComparisons: number;
  };
  recentRuns: RunRecord[];
  latestComparison: AbComparisonRecord | null;
}

export interface HealthResponse {
  status: string;
  service: string;
  engineMode: 'cpp' | 'node-fallback';
  uptimeSec: number;
  wsClients: number;
}
