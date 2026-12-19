import { config } from '../config';
import { CircuitEventRecord, RunRecord, TelemetryPointRecord } from '../db';
import { AbDeltaMetrics, RunAnalyticsResult } from './analytics';

export interface DiagnosticReportJson {
  generatedAt: string;
  title: string;
  executiveVerdict: {
    status: 'HEALTHY' | 'DEGRADED' | 'CRITICAL' | 'IMPROVED';
    headline: string;
    summary: string;
  };
  rootCauseEvidence: Array<{
    signal: string;
    observedValue: string;
    threshold: string;
    severity: 'OK' | 'WARN' | 'CRITICAL';
  }>;
  resilienceGapChecklist: Array<{
    control: string;
    configured: boolean;
    status: 'PASS' | 'GAP' | 'WARN';
    recommendation: string;
  }>;
  recommendedConfigPatch: {
    resilience: Record<string, unknown>;
    env: Record<string, string>;
  };
  reproducibilityMetadata: {
    runIds: string[];
    seed: number | null;
    concurrency: number;
    profile: string;
    durationSec: number;
    engineMode: string;
    imageDigests: {
      engine: string;
      api: string;
      web: string;
    };
  };
  abComparison?: AbDeltaMetrics;
}

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(2)}%`;
}

function buildConfigPatch(analytics: RunAnalyticsResult) {
  const highErrors = analytics.overallErrorRate >= 0.05 || analytics.errorBreakdown.err5xx > 0;
  const highLatency = analytics.p95Median >= 150 || analytics.cliff.detected;
  const retryStorm = analytics.retryStorm.flagged;

  return {
    resilience: {
      circuitBreaker: {
        enabled: true,
        windowMs: 10000,
        bucketMs: 1000,
        minRequests: 10,
        failureThreshold: highErrors ? 0.35 : 0.5,
        consecutiveThreshold: highErrors ? 4 : 5,
        resetTimeoutMs: 5000,
        halfOpenMaxProbes: 2,
        halfOpenSuccessThreshold: 2
      },
      retryPolicy: {
        enabled: !retryStorm,
        maxRetries: retryStorm ? 1 : 2,
        baseDelayMs: retryStorm ? 100 : 50,
        maxDelayMs: 1000,
        maxRetryAfterMs: 3000,
        retryableStatusCodes: [429, 502, 503, 504]
      },
      cacheLayer: {
        enabled: true,
        maxEntries: 1000,
        ttlMs: highLatency ? 10000 : 5000,
        staleWhileRevalidateMs: 15000,
        maxStaleAgeMs: 60000,
        allowStaleOnOpen: true
      }
    },
    env: {
      CB_ENABLED: 'true',
      CB_FAILURE_THRESHOLD: highErrors ? '0.35' : '0.50',
      CB_RESET_TIMEOUT_MS: '5000',
      RETRY_MAX_ATTEMPTS: retryStorm ? '1' : '2',
      RETRY_BASE_DELAY_MS: retryStorm ? '100' : '50',
      CACHE_TTL_MS: highLatency ? '10000' : '5000',
      CACHE_ALLOW_STALE_ON_OPEN: 'true'
    }
  };
}

export function generateRunReport(
  run: RunRecord,
  analytics: RunAnalyticsResult,
  circuitEvents: CircuitEventRecord[]
): { json: DiagnosticReportJson; markdown: string } {
  const resCfg = run.resilienceConfig as {
    circuitBreaker?: { enabled?: boolean };
    retryPolicy?: { enabled?: boolean; maxRetries?: number };
    cacheLayer?: { enabled?: boolean; allowStaleOnOpen?: boolean };
  };

  const cbEnabled = Boolean(resCfg?.circuitBreaker?.enabled);
  const retryEnabled = Boolean(resCfg?.retryPolicy?.enabled);
  const cacheEnabled = Boolean(resCfg?.cacheLayer?.enabled);

  let status: DiagnosticReportJson['executiveVerdict']['status'] = 'HEALTHY';
  let headline = 'Service remained within resilience SLOs under injected load.';
  if (analytics.overallErrorRate >= 0.05 || analytics.mttr.unrecovered || analytics.retryStorm.flagged) {
    status = 'CRITICAL';
    headline = analytics.retryStorm.flagged
      ? 'Retry-storm amplification and elevated error rate detected.'
      : analytics.mttr.unrecovered
        ? 'Target failed to recover after load spike (unrecovered MTTR).'
        : 'High error rate breached 5% availability budget.';
  } else if (analytics.cliff.detected || analytics.overallErrorRate >= 0.01) {
    status = 'DEGRADED';
    headline = analytics.cliff.detected
      ? `Saturation cliff detected at t=${analytics.cliff.elapsedSec}s (${analytics.cliff.reason}).`
      : 'Minor degradation observed under stress.';
  }

  const rootCauseEvidence: DiagnosticReportJson['rootCauseEvidence'] = [
    {
      signal: 'Overall Error Rate',
      observedValue: fmtPct(analytics.overallErrorRate),
      threshold: '< 5.00%',
      severity: analytics.overallErrorRate >= 0.05 ? 'CRITICAL' : analytics.overallErrorRate >= 0.01 ? 'WARN' : 'OK'
    },
    {
      signal: 'Saturation Cliff',
      observedValue: analytics.cliff.detected ? `t=${analytics.cliff.elapsedSec}s (${analytics.cliff.reason})` : 'None',
      threshold: `p95 < ${analytics.cliff.thresholdP95}ms & err < 5%`,
      severity: analytics.cliff.detected ? 'CRITICAL' : 'OK'
    },
    {
      signal: 'MTTR (Post-Spike)',
      observedValue: !analytics.mttr.applicable
        ? 'N/A (non-spike)'
        : analytics.mttr.unrecovered
          ? 'Unrecovered'
          : `${analytics.mttr.mttrSec}s`,
      threshold: analytics.mttr.applicable ? `p95 <= ${analytics.mttr.recoveryTargetP95}ms & err <= 2%` : 'N/A',
      severity: analytics.mttr.unrecovered ? 'CRITICAL' : 'OK'
    },
    {
      signal: 'Retry Amplification',
      observedValue: `${analytics.peakRetryAmplification.toFixed(2)}x`,
      threshold: '<= 1.60x during 5xx windows',
      severity: analytics.retryStorm.flagged ? 'CRITICAL' : analytics.peakRetryAmplification > 1.3 ? 'WARN' : 'OK'
    },
    {
      signal: 'Malformed / Corrupt Payloads',
      observedValue: String(analytics.errorBreakdown.badJson),
      threshold: '0',
      severity: analytics.errorBreakdown.badJson > 0 ? 'WARN' : 'OK'
    },
    {
      signal: 'Queue Lag (p95)',
      observedValue: `${analytics.maxQueueLagMsP95.toFixed(1)} ms`,
      threshold: '< 50.0 ms',
      severity: analytics.maxQueueLagMsP95 >= 100 ? 'CRITICAL' : analytics.maxQueueLagMsP95 >= 50 ? 'WARN' : 'OK'
    },
    {
      signal: 'Cache Hit Rate',
      observedValue: fmtPct(analytics.cacheHitRate),
      threshold: cacheEnabled ? '>= 40.00%' : 'Disabled',
      severity: cacheEnabled && analytics.cacheHitRate < 0.2 ? 'WARN' : 'OK'
    },
    {
      signal: 'Circuit Breaker Transitions',
      observedValue: String(circuitEvents.length),
      threshold: cbEnabled ? 'Tripped & recovered cleanly' : 'Disabled',
      severity: !cbEnabled && analytics.overallErrorRate >= 0.05 ? 'WARN' : 'OK'
    }
  ];

  const resilienceGapChecklist: DiagnosticReportJson['resilienceGapChecklist'] = [
    {
      control: 'Circuit Breaker (Sliding Window)',
      configured: cbEnabled,
      status: cbEnabled ? 'PASS' : 'GAP',
      recommendation: cbEnabled
        ? 'Breaker active; tune failureThreshold and resetTimeoutMs for faster shedding.'
        : 'Enable sliding-window circuit breaker to stop cascading failures on sustained 5xx.'
    },
    {
      control: 'Idempotency-Gated Full-Jitter Retries',
      configured: retryEnabled,
      status: analytics.retryStorm.flagged ? 'WARN' : retryEnabled ? 'PASS' : 'GAP',
      recommendation: analytics.retryStorm.flagged
        ? 'Cap maxRetries=1 and increase baseDelayMs to eliminate retry amplification storm.'
        : retryEnabled
          ? 'Idempotency guard active with full jitter backoff.'
          : 'Enable retries strictly for GET/HEAD/OPTIONS or Idempotency-Key mutations.'
    },
    {
      control: 'LRU Cache + Single-Flight + Stale-on-Open',
      configured: cacheEnabled,
      status: cacheEnabled ? 'PASS' : 'GAP',
      recommendation: cacheEnabled
        ? 'Cache layer active; stale fallback protects read traffic during OPEN breaker windows.'
        : 'Enable LRU cache with SWR + stale-on-open fallback to absorb read spikes.'
    }
  ];

  const sched = run.scheduleConfig as { profile?: string; durationSec?: number; concurrency?: number };
  const json: DiagnosticReportJson = {
    generatedAt: new Date().toISOString(),
    title: `ChaosPulse Diagnostic Report — ${run.label}`,
    executiveVerdict: {
      status,
      headline,
      summary: `Sent ${analytics.totalSent} requests across ${sched.durationSec ?? 0}s (${sched.profile ?? 'constant'} profile). Error rate ${fmtPct(analytics.overallErrorRate)}, median p95 ${analytics.p95Median}ms, max p99 ${analytics.p99Max}ms, cache hit rate ${fmtPct(analytics.cacheHitRate)}.`
    },
    rootCauseEvidence,
    resilienceGapChecklist,
    recommendedConfigPatch: buildConfigPatch(analytics),
    reproducibilityMetadata: {
      runIds: [run.id],
      seed: run.seed,
      concurrency: Number(sched.concurrency ?? 0),
      profile: String(sched.profile ?? 'constant'),
      durationSec: Number(sched.durationSec ?? 0),
      engineMode: run.engineMode,
      imageDigests: config.imageDigests
    }
  };

  return { json, markdown: renderReportMarkdown(json) };
}

export function generateAbComparisonReport(
  comparisonId: string,
  baselineRun: RunRecord,
  hardenedRun: RunRecord,
  baselineAnalytics: RunAnalyticsResult,
  hardenedAnalytics: RunAnalyticsResult,
  deltas: AbDeltaMetrics
): { json: DiagnosticReportJson; markdown: string } {
  const improved =
    deltas.hardenedErrorRate < deltas.baselineErrorRate ||
    deltas.hardenedP95 < deltas.baselineP95 ||
    (deltas.baselineUnrecovered && !deltas.hardenedUnrecovered);

  const json: DiagnosticReportJson = {
    generatedAt: new Date().toISOString(),
    title: `ChaosPulse A/B Spike Comparison — ${comparisonId}`,
    executiveVerdict: {
      status: improved ? 'IMPROVED' : 'DEGRADED',
      headline: improved
        ? `Hardened stack cut p95 by ${deltas.deltaP95Pct !== null ? `${Math.abs(deltas.deltaP95Pct).toFixed(1)}%` : `${Math.abs(deltas.deltaP95Ms).toFixed(1)}ms`} and shifted error rate from ${fmtPct(deltas.baselineErrorRate)} to ${fmtPct(deltas.hardenedErrorRate)}.`
        : 'Hardened configuration did not outperform baseline on this replay; inspect evidence table.',
      summary: `Replayed identical seed=${baselineRun.seed ?? 'random'} and traffic schedule across baseline (${baselineRun.id}) and hardened (${hardenedRun.id}) runs.`
    },
    rootCauseEvidence: [
      {
        signal: 'Δp50 Latency',
        observedValue: `${deltas.baselineP50}ms -> ${deltas.hardenedP50}ms (${deltas.deltaP50Ms >= 0 ? '+' : ''}${deltas.deltaP50Ms}ms)`,
        threshold: 'Lower is better',
        severity: deltas.deltaP50Ms <= 0 ? 'OK' : 'WARN'
      },
      {
        signal: 'Δp95 Latency',
        observedValue: `${deltas.baselineP95}ms -> ${deltas.hardenedP95}ms (${deltas.deltaP95Ms >= 0 ? '+' : ''}${deltas.deltaP95Ms}ms)`,
        threshold: 'Lower is better',
        severity: deltas.deltaP95Ms <= 0 ? 'OK' : 'CRITICAL'
      },
      {
        signal: 'Δp99 Latency',
        observedValue: `${deltas.baselineP99}ms -> ${deltas.hardenedP99}ms (${deltas.deltaP99Ms >= 0 ? '+' : ''}${deltas.deltaP99Ms}ms)`,
        threshold: 'Lower is better',
        severity: deltas.deltaP99Ms <= 0 ? 'OK' : 'WARN'
      },
      {
        signal: 'ΔError Rate',
        observedValue: `${fmtPct(deltas.baselineErrorRate)} -> ${fmtPct(deltas.hardenedErrorRate)}`,
        threshold: '< 5.00%',
        severity: deltas.hardenedErrorRate <= deltas.baselineErrorRate ? 'OK' : 'CRITICAL'
      },
      {
        signal: 'ΔMTTR',
        observedValue: `${deltas.baselineUnrecovered ? 'Unrecovered' : deltas.baselineMttrSec !== null ? `${deltas.baselineMttrSec}s` : 'N/A'} -> ${deltas.hardenedUnrecovered ? 'Unrecovered' : deltas.hardenedMttrSec !== null ? `${deltas.hardenedMttrSec}s` : 'N/A'}`,
        threshold: 'Fast post-spike stabilization',
        severity: deltas.hardenedUnrecovered ? 'CRITICAL' : 'OK'
      },
      {
        signal: 'Cache Hit Rate',
        observedValue: `${fmtPct(deltas.baselineCacheHitRate)} -> ${fmtPct(deltas.hardenedCacheHitRate)}`,
        threshold: 'Higher absorbs spike load',
        severity: deltas.hardenedCacheHitRate > deltas.baselineCacheHitRate ? 'OK' : 'WARN'
      },
      {
        signal: 'Retry Amplification',
        observedValue: `${deltas.baselineRetryAmplification.toFixed(2)}x -> ${deltas.hardenedRetryAmplification.toFixed(2)}x`,
        threshold: '<= 1.60x during 5xx',
        severity: hardenedAnalytics.retryStorm.flagged ? 'CRITICAL' : 'OK'
      }
    ],
    resilienceGapChecklist: [
      {
        control: 'Circuit Breaker Shedding',
        configured: Boolean((hardenedRun.resilienceConfig as { circuitBreaker?: { enabled?: boolean } })?.circuitBreaker?.enabled),
        status: deltas.hardenedErrorRate < deltas.baselineErrorRate ? 'PASS' : 'WARN',
        recommendation: 'Keep sliding-window breaker enabled in production ingress proxies.'
      },
      {
        control: 'LRU + Single-Flight + Stale Fallback',
        configured: Boolean((hardenedRun.resilienceConfig as { cacheLayer?: { enabled?: boolean } })?.cacheLayer?.enabled),
        status: deltas.hardenedCacheHitRate > 0 ? 'PASS' : 'GAP',
        recommendation: 'Tune TTL and maxStaleAgeMs based on endpoint staleness tolerance.'
      },
      {
        control: 'Idempotency-Gated Jitter Retry',
        configured: Boolean((hardenedRun.resilienceConfig as { retryPolicy?: { enabled?: boolean } })?.retryPolicy?.enabled),
        status: hardenedAnalytics.retryStorm.flagged ? 'WARN' : 'PASS',
        recommendation: baselineAnalytics.retryStorm.flagged
          ? 'Baseline showed retry-storm risk; keep bounded retry budget.'
          : 'Enforce Idempotency-Key header on mutating retries.'
      }
    ],
    recommendedConfigPatch: buildConfigPatch(hardenedAnalytics),
    reproducibilityMetadata: {
      runIds: [baselineRun.id, hardenedRun.id],
      seed: baselineRun.seed,
      concurrency: Number((baselineRun.scheduleConfig as { concurrency?: number }).concurrency ?? 0),
      profile: String((baselineRun.scheduleConfig as { profile?: string }).profile ?? 'spike'),
      durationSec: Number((baselineRun.scheduleConfig as { durationSec?: number }).durationSec ?? 0),
      engineMode: hardenedRun.engineMode,
      imageDigests: config.imageDigests
    },
    abComparison: deltas
  };

  return { json, markdown: renderReportMarkdown(json) };
}

export function renderReportMarkdown(report: DiagnosticReportJson): string {
  const lines: string[] = [
    `# ${report.title}`,
    '',
    `> **Verdict:** \`${report.executiveVerdict.status}\` — ${report.executiveVerdict.headline}`,
    '',
    report.executiveVerdict.summary,
    '',
    '## Root-Cause Evidence Table',
    '',
    '| Signal | Observed | Threshold | Severity |',
    '| :--- | :--- | :--- | :--- |'
  ];

  for (const row of report.rootCauseEvidence) {
    lines.push(`| ${row.signal} | ${row.observedValue} | ${row.threshold} | \`${row.severity}\` |`);
  }

  lines.push('', '## Resilience Gap Checklist', '');
  for (const item of report.resilienceGapChecklist) {
    const box = item.status === 'PASS' ? '[x]' : '[ ]';
    lines.push(`- ${box} **${item.control}** (\`${item.status}\`): ${item.recommendation}`);
  }

  lines.push(
    '',
    '## Concrete Config Patch',
    '',
    '```json',
    JSON.stringify(report.recommendedConfigPatch.resilience, null, 2),
    '```',
    '',
    '```env',
    ...Object.entries(report.recommendedConfigPatch.env).map(([k, v]) => `${k}=${v}`),
    '```',
    '',
    '## Reproducibility Metadata',
    '',
    `- **Run IDs:** \`${report.reproducibilityMetadata.runIds.join('`, `')}\``,
    `- **Seed:** \`${report.reproducibilityMetadata.seed ?? 'none'}\``,
    `- **Profile / Duration / Concurrency:** \`${report.reproducibilityMetadata.profile}\` / \`${report.reproducibilityMetadata.durationSec}s\` / \`${report.reproducibilityMetadata.concurrency}\``,
    `- **Engine Mode:** \`${report.reproducibilityMetadata.engineMode}\``,
    `- **Image Digests:** engine=\`${report.reproducibilityMetadata.imageDigests.engine}\`, api=\`${report.reproducibilityMetadata.imageDigests.api}\`, web=\`${report.reproducibilityMetadata.imageDigests.web}\``,
    `- **Generated At:** \`${report.generatedAt}\``
  );

  return lines.join('\n');
}

export function telemetryToCsv(points: TelemetryPointRecord[]): string {
  const header = [
    'seq',
    'elapsedSec',
    'tsMs',
    'scheduledRps',
    'sent',
    'droppedSaturation',
    'ok',
    'err4xx',
    'err429',
    'err5xx',
    'timeouts',
    'connResets',
    'badJson',
    'inFlight',
    'queueLagMsP95',
    'p50',
    'p95',
    'p99',
    'p999',
    'maxMs',
    'meanMs',
    'cacheHits',
    'cacheMisses',
    'cacheStaleFallback',
    'retryAttempts',
    'retryAmplification',
    'breakerState'
  ];
  const rows = points.map((p) =>
    [
      p.seq,
      p.elapsedSec,
      p.tsMs,
      p.scheduledRps,
      p.sent,
      p.droppedSaturation,
      p.ok,
      p.err4xx,
      p.err429,
      p.err5xx,
      p.timeouts,
      p.connResets,
      p.badJson,
      p.inFlight,
      p.queueLagMsP95,
      p.p50,
      p.p95,
      p.p99,
      p.p999,
      p.maxMs,
      p.meanMs,
      p.cacheHits,
      p.cacheMisses,
      p.cacheStaleFallback,
      p.retryAttempts,
      p.retryAmplification,
      p.breakerState
    ].join(',')
  );
  return [header.join(','), ...rows].join('\n');
}
