import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CircuitBreaker, CircuitTransitionEvent } from '../src/resilience/circuitBreaker';

describe('CircuitBreaker', () => {
  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED on recovery', () => {
    let now = 1_000;
    const events: CircuitTransitionEvent[] = [];
    const cb = new CircuitBreaker(
      {
        enabled: true,
        windowMs: 10_000,
        bucketMs: 1_000,
        minRequests: 6,
        failureThreshold: 0.5,
        consecutiveThreshold: 4,
        resetTimeoutMs: 5_000,
        halfOpenMaxProbes: 2,
        halfOpenSuccessThreshold: 2
      },
      () => now
    );
    cb.onTransition((ev) => events.push(ev));

    // 2 successes, then 4 consecutive failures => 6 samples, 66.7% failure rate -> OPEN
    cb.recordSuccess();
    cb.recordSuccess();
    assert.equal(cb.getSnapshot().state, 'CLOSED');

    for (let i = 0; i < 4; i++) {
      now += 100;
      cb.recordFailure(false, 'http_503');
    }

    assert.equal(cb.getSnapshot().state, 'OPEN');
    assert.equal(cb.canExecute().allowed, false);
    assert.equal(events.length, 1);
    assert.equal(events[0].fromState, 'CLOSED');
    assert.equal(events[0].toState, 'OPEN');

    // Before resetTimeoutMs elapses, stay OPEN
    now += 4_000;
    assert.equal(cb.canExecute().allowed, false);
    assert.equal(cb.getSnapshot().state, 'OPEN');

    // After resetTimeoutMs, move to HALF_OPEN and cap concurrent probes
    now += 1_500;
    const p1 = cb.canExecute();
    const p2 = cb.canExecute();
    const p3 = cb.canExecute();
    assert.equal(p1.allowed, true);
    assert.equal(p1.isProbe, true);
    assert.equal(p1.state, 'HALF_OPEN');
    assert.equal(p2.allowed, true);
    assert.equal(p2.isProbe, true);
    assert.equal(p3.allowed, false); // capped at halfOpenMaxProbes = 2

    // Both probes succeed -> CLOSED
    cb.recordSuccess(true);
    assert.equal(cb.getSnapshot().state, 'HALF_OPEN');
    cb.recordSuccess(true);
    assert.equal(cb.getSnapshot().state, 'CLOSED');
    assert.equal(events.length, 3);
    assert.deepEqual(
      events.map((e) => `${e.fromState}->${e.toState}`),
      ['CLOSED->OPEN', 'OPEN->HALF_OPEN', 'HALF_OPEN->CLOSED']
    );
  });

  it('re-opens immediately on any failed HALF_OPEN probe', () => {
    let now = 10_000;
    const cb = new CircuitBreaker(
      {
        enabled: true,
        minRequests: 4,
        failureThreshold: 0.5,
        consecutiveThreshold: 3,
        resetTimeoutMs: 2_000,
        halfOpenMaxProbes: 1,
        halfOpenSuccessThreshold: 2
      },
      () => now
    );

    cb.recordSuccess();
    cb.recordFailure(false, '500');
    cb.recordFailure(false, '500');
    cb.recordFailure(false, '500');
    assert.equal(cb.getSnapshot().state, 'OPEN');

    now += 2_100;
    const probe = cb.canExecute();
    assert.equal(probe.allowed, true);
    assert.equal(probe.state, 'HALF_OPEN');

    // Failed probe returns straight to OPEN
    cb.recordFailure(true, 'probe_503');
    assert.equal(cb.getSnapshot().state, 'OPEN');
    assert.equal(cb.getSnapshot().totalTrips, 2);
    assert.equal(cb.canExecute().allowed, false);
  });

  it('prunes expired time buckets outside the sliding window', () => {
    let now = 0;
    const cb = new CircuitBreaker(
      {
        enabled: true,
        windowMs: 5_000,
        bucketMs: 1_000,
        minRequests: 5,
        failureThreshold: 0.5,
        consecutiveThreshold: 10
      },
      () => now
    );

    cb.recordFailure();
    cb.recordFailure();
    assert.equal(cb.getSnapshot().sampleCount, 2);

    // Advance past 5s sliding window
    now = 6_000;
    assert.equal(cb.getSnapshot().sampleCount, 0);
    assert.equal(cb.getSnapshot().failureRate, 0);
  });
});
