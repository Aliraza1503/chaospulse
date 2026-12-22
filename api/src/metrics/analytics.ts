export interface TelemetrySample {
  elapsedSec: number;
  scheduledRps?: number;
  sent: number;
  droppedSaturation?: number;
  ok: number;
  err4xx?: number;
  err429?: number;
  err5xx: number;
  timeouts: number;
  connResets: number;
  badJson: number;
  queueLagMsP95?: number;
  p50: number;
  p95: number;
  p99: number;
  p999?: number;
  cacheHits?: number;
  cacheMisses?: number;
  cacheStaleFallback?: number;
  retryAttempts?: number;
  retryAmplification?: number;
  breakerState?: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
}

export interface CliffDetectionResult {
  detected: boolean;
  elapsedSec: number | null;
  reason: 'latency_spike' | 'error_rate' | null;
  baselineMedianP95: number;
  thresholdP95: number;
  triggerP95: number | null;
  triggerErrorRate: number | null;
}

export interface MttrResult {
  applicable: boolean;
  mttrSec: number | null;
  unrecovered: boolean;
  preSpikeP95: number | null;
  recoveryTargetP95: number | null;
  spikeEndSec: number | null;
  recoveredAtSec: number | null;
}

export interface RetryStormResult {
  flagged: boolean;
  peakAmplification: number;
  max5xxRateDuringStorm: number;
  affectedSeconds: number[];
}

export interface SloConfig {
  availabilityTargetPct: number; // e.g. 99.0
  p95TargetMs: number;           // e.g. 150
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

export interface RunAnalyticsResult {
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
  cliff: CliffDetectionResult;
  mttr: MttrResult;
  retryStorm: RetryStormResult;
  slo: SloResult;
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

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeErrorRate(sample: TelemetrySample): number {
  const sent = Math.max(0, sample.sent);
  if (sent === 0) return 0;
  const errs =
    sample.err5xx +
    sample.timeouts +
    sample.connResets +
    sample.badJson +
    (sample.err429 ?? 0);
  return errs / sent;
}

/**
 * Saturation Cliff Detection:
 * First elapsedSec where:
 *   - p95 >= max(300, 2.5 * medianBaselineP95) sustained for >= 2 consecutive ticks, OR
 *   - errorRate >= 0.05 (5%)
 */
export function detectSaturationCliff(
  samples: TelemetrySample[],
  baselineWindowCount?: number
): CliffDetectionResult {
  if (samples.length === 0) {
    return {
      detected: false,
      elapsedSec: null,
      reason: null,
      baselineMedianP95: 0,
      thresholdP95: 300,
      triggerP95: null,
      triggerErrorRate: null
    };
  }

  const ordered = [...samples].sort((a, b) => a.elapsedSec - b.elapsedSec);
  const baseCount = Math.max(
    1,
    Math.min(ordered.length, baselineWindowCount ?? Math.max(2, Math.floor(ordered.length * 0.25)))
  );
  const baselineMedianP95 = median(ordered.slice(0, baseCount).map((s) => s.p95));
  const thresholdP95 = Math.max(300, 2.5 * baselineMedianP95);

  let consecutiveLatencyHigh = 0;
  let latencyStartSample: TelemetrySample | null = null;

  for (const s of ordered) {
    const errRate = computeErrorRate(s);
    if (errRate >= 0.05) {
      return {
        detected: true,
        elapsedSec: s.elapsedSec,
        reason: 'error_rate',
        baselineMedianP95: Number(baselineMedianP95.toFixed(2)),
        thresholdP95: Number(thresholdP95.toFixed(2)),
        triggerP95: Number(s.p95.toFixed(2)),
        triggerErrorRate: Number(errRate.toFixed(4))
      };
    }

    if (s.p95 >= thresholdP95) {
      if (consecutiveLatencyHigh === 0) {
        latencyStartSample = s;
      }
      consecutiveLatencyHigh += 1;
      if (consecutiveLatencyHigh >= 2 && latencyStartSample) {
        return {
          detected: true,
          elapsedSec: latencyStartSample.elapsedSec,
          reason: 'latency_spike',
          baselineMedianP95: Number(baselineMedianP95.toFixed(2)),
          thresholdP95: Number(thresholdP95.toFixed(2)),
          triggerP95: Number(latencyStartSample.p95.toFixed(2)),
          triggerErrorRate: Number(computeErrorRate(latencyStartSample).toFixed(4))
        };
      }
    } else {
      consecutiveLatencyHigh = 0;
      latencyStartSample = null;
    }
  }

  return {
    detected: false,
    elapsedSec: null,
    reason: null,
    baselineMedianP95: Number(baselineMedianP95.toFixed(2)),
    thresholdP95: Number(thresholdP95.toFixed(2)),
    triggerP95: null,
    triggerErrorRate: null
  };
}

/**
 * MTTR Calculation for spike runs:
 * Finds post-spike window [spikeEndSec, endSec].
 * Returns first (t - spikeEndSec) where p95 <= 1.25 * preSpikeP95 AND errorRate <= 0.02
 * sustained for >= 2 consecutive ticks; returns mttrSec: null & unrecovered: true otherwise.
 */
export function calculateMttr(
  samples: TelemetrySample[],
  spikeCfg?: { profile?: string; spikeStartSec?: number; spikeDurationSec?: number }
): MttrResult {
  if (!spikeCfg || spikeCfg.profile !== 'spike') {
    return {
      applicable: false,
      mttrSec: null,
      unrecovered: false,
      preSpikeP95: null,
      recoveryTargetP95: null,
      spikeEndSec: null,
      recoveredAtSec: null
    };
  }

  const ordered = [...samples].sort((a, b) => a.elapsedSec - b.elapsedSec);
  const spikeStartSec = spikeCfg.spikeStartSec ?? 0;
  const spikeEndSec = spikeStartSec + (spikeCfg.spikeDurationSec ?? 0);

  const preSpike = ordered.filter((s) => s.elapsedSec < spikeStartSec && s.sent > 0);
  const fallbackPre = ordered.slice(0, Math.max(1, Math.min(3, ordered.length)));
  const preSpikeP95 = median((preSpike.length > 0 ? preSpike : fallbackPre).map((s) => s.p95));
  const recoveryTargetP95 = Math.max(25, 1.25 * preSpikeP95);

  const postSpike = ordered.filter((s) => s.elapsedSec >= spikeEndSec);
  if (postSpike.length === 0) {
    return {
      applicable: true,
      mttrSec: null,
      unrecovered: true,
      preSpikeP95: Number(preSpikeP95.toFixed(2)),
      recoveryTargetP95: Number(recoveryTargetP95.toFixed(2)),
      spikeEndSec,
      recoveredAtSec: null
    };
  }

  let consecutiveHealthy = 0;
  let recoveryStart: TelemetrySample | null = null;

  for (const s of postSpike) {
    const errRate = computeErrorRate(s);
    const healthy = s.p95 <= recoveryTargetP95 && errRate <= 0.02;
    if (healthy) {
      if (consecutiveHealthy === 0) recoveryStart = s;
      consecutiveHealthy += 1;
      if (consecutiveHealthy >= 2 && recoveryStart) {
        const mttrSec = Math.max(0, Number((recoveryStart.elapsedSec - spikeEndSec).toFixed(2)));
        return {
          applicable: true,
          mttrSec,
          unrecovered: false,
          preSpikeP95: Number(preSpikeP95.toFixed(2)),
          recoveryTargetP95: Number(recoveryTargetP95.toFixed(2)),
          spikeEndSec,
          recoveredAtSec: recoveryStart.elapsedSec
        };
      }
    } else {
      consecutiveHealthy = 0;
      recoveryStart = null;
    }
  }

  return {
    applicable: true,
    mttrSec: null,
    unrecovered: true,
    preSpikeP95: Number(preSpikeP95.toFixed(2)),
    recoveryTargetP95: Number(recoveryTargetP95.toFixed(2)),
    spikeEndSec,
    recoveredAtSec: null
  };
}

/**
 * Retry-Storm Risk Flag:
 * Warns if retryAmplification > 1.6 during high 5xx windows (err5xx / sent >= 0.05).
 */
export function detectRetryStorm(samples: TelemetrySample[]): RetryStormResult {
  const affectedSeconds: number[] = [];
  let peakAmplification = 1.0;
  let max5xxRateDuringStorm = 0;

  for (const s of samples) {
    const amp = s.retryAmplification ?? 1.0;
    if (amp > peakAmplification) peakAmplification = amp;
    const rate5xx = s.sent > 0 ? s.err5xx / s.sent : 0;
    if (amp > 1.6 && rate5xx >= 0.05) {
      affectedSeconds.push(s.elapsedSec);
      if (rate5xx > max5xxRateDuringStorm) {
        max5xxRateDuringStorm = rate5xx;
      }
    }
  }

  return {
    flagged: affectedSeconds.length > 0,
    peakAmplification: Number(peakAmplification.toFixed(3)),
    max5xxRateDuringStorm: Number(max5xxRateDuringStorm.toFixed(4)),
    affectedSeconds
  };
}

export function evaluateSlo(
  overallErrorRate: number,
  observedP95Ms: number,
  sloCfg?: Partial<SloConfig>
): SloResult {
  const availabilityTargetPct = Math.max(
    50,
    Math.min(99.999, sloCfg?.availabilityTargetPct ?? 99.0)
  );
  const p95TargetMs = Math.max(1, Math.min(60_000, sloCfg?.p95TargetMs ?? 150));

  const observedAvailabilityPct = Number(((1 - overallErrorRate) * 100).toFixed(2));
  const allowedErrorRate = Math.max(1e-6, 1 - availabilityTargetPct / 100);
  const burnRate = Number((overallErrorRate / allowedErrorRate).toFixed(2));
  const errorBudgetRemainingPct = Number(
    Math.max(-100, Math.min(100, (1 - overallErrorRate / allowedErrorRate) * 100)).toFixed(1)
  );

  const availabilityMet = observedAvailabilityPct >= availabilityTargetPct;
  const latencyMet = observedP95Ms <= p95TargetMs;

  return {
    availabilityTargetPct,
    observedAvailabilityPct,
    p95TargetMs,
    observedP95Ms: Number(observedP95Ms.toFixed(2)),
    errorBudgetRemainingPct,
    burnRate,
    availabilityMet,
    latencyMet,
    passed: availabilityMet && latencyMet
  };
}

export function analyzeRun(
  samples: TelemetrySample[],
  scheduleCfg?: {
    profile?: string;
    spikeStartSec?: number;
    spikeDurationSec?: number;
    slo?: Partial<SloConfig>;
  }
): RunAnalyticsResult {
  let totalSent = 0;
  let err4xx = 0;
  let err429 = 0;
  let err5xx = 0;
  let timeouts = 0;
  let connResets = 0;
  let badJson = 0;
  let droppedSaturation = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let staleFallbackCount = 0;
  let maxQueueLagMsP95 = 0;
  let p99Max = 0;

  for (const s of samples) {
    totalSent += s.sent;
    err4xx += s.err4xx ?? 0;
    err429 += s.err429 ?? 0;
    err5xx += s.err5xx;
    timeouts += s.timeouts;
    connResets += s.connResets;
    badJson += s.badJson;
    droppedSaturation += s.droppedSaturation ?? 0;
    cacheHits += s.cacheHits ?? 0;
    cacheMisses += s.cacheMisses ?? 0;
    staleFallbackCount += s.cacheStaleFallback ?? 0;
    if ((s.queueLagMsP95 ?? 0) > maxQueueLagMsP95) maxQueueLagMsP95 = s.queueLagMsP95 ?? 0;
    if (s.p99 > p99Max) p99Max = s.p99;
  }

  const totalErrors = err429 + err5xx + timeouts + connResets + badJson;
  const cacheTotal = cacheHits + cacheMisses + staleFallbackCount;
  const cacheHitRate = cacheTotal > 0 ? Number(((cacheHits + staleFallbackCount) / cacheTotal).toFixed(4)) : 0;

  const cliff = detectSaturationCliff(
    samples,
    scheduleCfg?.profile === 'spike' && scheduleCfg.spikeStartSec
      ? Math.max(1, samples.filter((s) => s.elapsedSec < (scheduleCfg.spikeStartSec ?? 0)).length)
      : undefined
  );
  const mttr = calculateMttr(samples, scheduleCfg);
  const retryStorm = detectRetryStorm(samples);

  const overallErrorRate = totalSent > 0 ? Number((totalErrors / totalSent).toFixed(4)) : 0;
  const p95Median = Number(median(samples.map((s) => s.p95)).toFixed(2));
  const slo = evaluateSlo(overallErrorRate, p95Median, scheduleCfg?.slo);

  return {
    totalSent,
    totalErrors,
    overallErrorRate,
    errorBreakdown: {
      err4xx,
      err429,
      err5xx,
      timeouts,
      connResets,
      badJson,
      droppedSaturation
    },
    p50Median: Number(median(samples.map((s) => s.p50)).toFixed(2)),
    p95Median,
    p99Max: Number(p99Max.toFixed(2)),
    cacheHitRate,
    staleFallbackCount,
    peakRetryAmplification: retryStorm.peakAmplification,
    maxQueueLagMsP95: Number(maxQueueLagMsP95.toFixed(2)),
    cliff,
    mttr,
    retryStorm,
    slo
  };
}

function pctChange(base: number, hardened: number): number | null {
  if (base <= 0) return null;
  return Number((((hardened - base) / base) * 100).toFixed(2));
}

export function computeAbDeltas(
  baseline: RunAnalyticsResult,
  hardened: RunAnalyticsResult,
  baselineSummary?: { overallP50?: number; overallP95?: number; overallP99?: number } | null,
  hardenedSummary?: { overallP50?: number; overallP95?: number; overallP99?: number } | null
): AbDeltaMetrics {
  const bP50 = baselineSummary?.overallP50 ?? baseline.p50Median;
  const hP50 = hardenedSummary?.overallP50 ?? hardened.p50Median;
  const bP95 = baselineSummary?.overallP95 ?? baseline.p95Median;
  const hP95 = hardenedSummary?.overallP95 ?? hardened.p95Median;
  const bP99 = baselineSummary?.overallP99 ?? baseline.p99Max;
  const hP99 = hardenedSummary?.overallP99 ?? hardened.p99Max;

  const deltaMttrSec =
    baseline.mttr.mttrSec !== null && hardened.mttr.mttrSec !== null
      ? Number((hardened.mttr.mttrSec - baseline.mttr.mttrSec).toFixed(2))
      : null;

  return {
    baselineP50: Number(bP50.toFixed(2)),
    hardenedP50: Number(hP50.toFixed(2)),
    deltaP50Ms: Number((hP50 - bP50).toFixed(2)),
    deltaP50Pct: pctChange(bP50, hP50),

    baselineP95: Number(bP95.toFixed(2)),
    hardenedP95: Number(hP95.toFixed(2)),
    deltaP95Ms: Number((hP95 - bP95).toFixed(2)),
    deltaP95Pct: pctChange(bP95, hP95),

    baselineP99: Number(bP99.toFixed(2)),
    hardenedP99: Number(hP99.toFixed(2)),
    deltaP99Ms: Number((hP99 - bP99).toFixed(2)),
    deltaP99Pct: pctChange(bP99, hP99),

    baselineErrorRate: baseline.overallErrorRate,
    hardenedErrorRate: hardened.overallErrorRate,
    deltaErrorRate: Number((hardened.overallErrorRate - baseline.overallErrorRate).toFixed(4)),

    baselineMttrSec: baseline.mttr.mttrSec,
    hardenedMttrSec: hardened.mttr.mttrSec,
    deltaMttrSec,
    baselineUnrecovered: baseline.mttr.unrecovered,
    hardenedUnrecovered: hardened.mttr.unrecovered,

    baselineCacheHitRate: baseline.cacheHitRate,
    hardenedCacheHitRate: hardened.cacheHitRate,
    baselineRetryAmplification: baseline.peakRetryAmplification,
    hardenedRetryAmplification: hardened.peakRetryAmplification,

    baselineCliffSec: baseline.cliff.elapsedSec,
    hardenedCliffSec: hardened.cliff.elapsedSec
  };
}
