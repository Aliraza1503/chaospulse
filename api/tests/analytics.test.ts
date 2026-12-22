import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  TelemetrySample,
  analyzeRun,
  calculateMttr,
  computeAbDeltas,
  detectRetryStorm,
  detectSaturationCliff,
  evaluateSlo
} from '../src/metrics/analytics';

function pt(elapsedSec: number, overrides: Partial<TelemetrySample> = {}): TelemetrySample {
  return {
    elapsedSec,
    sent: 100,
    ok: 100,
    err5xx: 0,
    timeouts: 0,
    connResets: 0,
    badJson: 0,
    p50: 20,
    p95: 40,
    p99: 65,
    retryAmplification: 1.0,
    ...overrides
  };
}

describe('Analytics (Cliff, MTTR, Retry-Storm, A/B Deltas)', () => {
  it('detects saturation cliff on >= 2 consecutive latency spikes but ignores single glitch', () => {
    const glitchOnly = [
      pt(1, { p95: 40 }),
      pt(2, { p95: 45 }),
      pt(3, { p95: 420 }), // single spike only
      pt(4, { p95: 48 }),
      pt(5, { p95: 50 })
    ];
    assert.equal(detectSaturationCliff(glitchOnly, 2).detected, false);

    const sustained = [
      pt(1, { p95: 40 }),
      pt(2, { p95: 45 }),
      pt(3, { p95: 360 }), // cliff begins
      pt(4, { p95: 410 }), // sustained 2nd tick
      pt(5, { p95: 42 })
    ];
    const cliff = detectSaturationCliff(sustained, 2);
    assert.equal(cliff.detected, true);
    assert.equal(cliff.elapsedSec, 3);
    assert.equal(cliff.reason, 'latency_spike');
  });

  it('detects saturation cliff immediately on errorRate >= 0.05', () => {
    const samples = [
      pt(1, { sent: 100, ok: 100 }),
      pt(2, { sent: 100, ok: 94, err5xx: 6 })
    ];
    const cliff = detectSaturationCliff(samples, 1);
    assert.equal(cliff.detected, true);
    assert.equal(cliff.elapsedSec, 2);
    assert.equal(cliff.reason, 'error_rate');
  });

  it('calculates MTTR for spike recovery and flags unrecovered runs', () => {
    const recoveredSamples = [
      pt(1, { p95: 40 }),
      pt(2, { p95: 40 }),
      pt(3, { p95: 300, err5xx: 20, ok: 80 }), // spike [3..5)
      pt(4, { p95: 380, err5xx: 25, ok: 75 }),
      pt(5, { p95: 190, err5xx: 5, ok: 95 }),  // spike ended at 5, still hot
      pt(6, { p95: 90, err5xx: 1, ok: 99 }),   // still > 1.25 * 40 (50ms)
      pt(7, { p95: 48, err5xx: 0, ok: 100 }),  // recovery starts (elapsed 7 -> MTTR = 2s)
      pt(8, { p95: 46, err5xx: 0, ok: 100 })   // sustained 2nd healthy tick
    ];
    const mttr = calculateMttr(recoveredSamples, {
      profile: 'spike',
      spikeStartSec: 3,
      spikeDurationSec: 2
    });
    assert.equal(mttr.applicable, true);
    assert.equal(mttr.unrecovered, false);
    assert.equal(mttr.mttrSec, 2);
    assert.equal(mttr.recoveredAtSec, 7);

    const unrecoveredSamples = [
      pt(1, { p95: 40 }),
      pt(2, { p95: 40 }),
      pt(3, { p95: 400, err5xx: 30, ok: 70 }),
      pt(4, { p95: 450, err5xx: 20, ok: 80 }),
      pt(5, { p95: 300, err5xx: 15, ok: 85 }),
      pt(6, { p95: 250, err5xx: 10, ok: 90 })
    ];
    const unrec = calculateMttr(unrecoveredSamples, {
      profile: 'spike',
      spikeStartSec: 3,
      spikeDurationSec: 1
    });
    assert.equal(unrec.unrecovered, true);
    assert.equal(unrec.mttrSec, null);
  });

  it('flags retry-storm risk when retryAmplification > 1.6 during high 5xx', () => {
    const storm = detectRetryStorm([
      pt(1, { sent: 100, err5xx: 2, retryAmplification: 1.8 }),  // low 5xx -> no storm
      pt(2, { sent: 100, err5xx: 12, retryAmplification: 1.9 }), // storm!
      pt(3, { sent: 100, err5xx: 15, retryAmplification: 2.3 })  // storm!
    ]);
    assert.equal(storm.flagged, true);
    assert.equal(storm.peakAmplification, 2.3);
    assert.deepEqual(storm.affectedSeconds, [2, 3]);
  });

  it('computes accurate A/B deltas', () => {
    const base = analyzeRun([
      pt(1, { p50: 40, p95: 200, p99: 500, sent: 100, ok: 80, err5xx: 20 }),
      pt(2, { p50: 45, p95: 240, p99: 600, sent: 100, ok: 80, err5xx: 20 })
    ]);
    const hard = analyzeRun([
      pt(1, { p50: 12, p95: 55, p99: 140, sent: 100, ok: 98, err5xx: 2, cacheHits: 70, cacheMisses: 30 }),
      pt(2, { p50: 10, p95: 45, p99: 120, sent: 100, ok: 99, err5xx: 1, cacheHits: 80, cacheMisses: 20 })
    ]);
    const deltas = computeAbDeltas(base, hard);
    assert.equal(deltas.baselineErrorRate, 0.2);
    assert.equal(deltas.hardenedErrorRate, 0.015);
    assert.equal(deltas.deltaErrorRate, -0.185);
    assert.equal(deltas.hardenedCacheHitRate, 0.75);
    assert.ok(deltas.deltaP95Ms < 0);
  });

  it('evaluates SLO availability, p95 target, burn rate, and error budget', () => {
    const pass = evaluateSlo(0.005, 85, { availabilityTargetPct: 99.0, p95TargetMs: 150 });
    assert.equal(pass.passed, true);
    assert.equal(pass.availabilityMet, true);
    assert.equal(pass.latencyMet, true);
    assert.equal(pass.burnRate, 0.5);
    assert.equal(pass.errorBudgetRemainingPct, 50);

    const fail = evaluateSlo(0.05, 220, { availabilityTargetPct: 99.0, p95TargetMs: 150 });
    assert.equal(fail.passed, false);
    assert.equal(fail.availabilityMet, false);
    assert.equal(fail.latencyMet, false);
    assert.equal(fail.burnRate, 5);
    assert.equal(fail.errorBudgetRemainingPct, -100);
  });
});
