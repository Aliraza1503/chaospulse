import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RetryPolicy,
  isRequestIdempotent,
  parseRetryAfterMs
} from '../src/resilience/retryPolicy';

describe('RetryPolicy', () => {
  it('enforces idempotency gating for mutating methods', () => {
    assert.equal(isRequestIdempotent('GET'), true);
    assert.equal(isRequestIdempotent('HEAD'), true);
    assert.equal(isRequestIdempotent('OPTIONS'), true);
    assert.equal(isRequestIdempotent('POST'), false);
    assert.equal(isRequestIdempotent('POST', { 'Idempotency-Key': '   ' }), false);
    assert.equal(isRequestIdempotent('POST', { 'Idempotency-Key': 'idem-123' }), true);
    assert.equal(isRequestIdempotent('put', { 'idempotency-key': 'k-9' }), true);
  });

  it('does not retry non-idempotent POST without Idempotency-Key', async () => {
    const policy = new RetryPolicy(
      { enabled: true, maxRetries: 3, baseDelayMs: 20, maxDelayMs: 200 },
      { sleepFn: async () => {} }
    );
    let calls = 0;
    const res = await policy.execute({ method: 'POST' }, async () => {
      calls += 1;
      return { statusCode: 503, value: 'unavailable' };
    });
    assert.equal(calls, 1);
    assert.equal(res.attempts, 1);
    assert.equal(policy.getMetrics().blockedNonIdempotent, 1);
  });

  it('retries idempotent POST with Idempotency-Key and succeeds', async () => {
    const slept: number[] = [];
    const policy = new RetryPolicy(
      { enabled: true, maxRetries: 3, baseDelayMs: 40, maxDelayMs: 400, seed: 42 },
      { sleepFn: async (ms) => { slept.push(ms); } }
    );
    let calls = 0;
    const res = await policy.execute(
      { method: 'POST', headers: { 'Idempotency-Key': 'order-abc' } },
      async () => {
        calls += 1;
        if (calls < 3) return { statusCode: 503, value: 'retry' };
        return { statusCode: 201, value: 'created' };
      }
    );
    assert.equal(calls, 3);
    assert.equal(res.outcome.value, 'created');
    assert.equal(slept.length, 2);
    assert.equal(policy.getMetrics().retriesSucceeded, 1);
    assert.equal(policy.getMetrics().retryAmplification, 3);
  });

  it('computes bounded full-jitter backoff deterministically with seed', () => {
    const p1 = new RetryPolicy({ enabled: true, baseDelayMs: 100, maxDelayMs: 500, seed: 12345 });
    const p2 = new RetryPolicy({ enabled: true, baseDelayMs: 100, maxDelayMs: 500, seed: 12345 });

    for (let attempt = 0; attempt < 5; attempt++) {
      const d1 = p1.computeBackoffMs(attempt);
      const d2 = p2.computeBackoffMs(attempt);
      const ceiling = Math.min(500, 100 * Math.pow(2, attempt));
      assert.equal(d1, d2);
      assert.ok(d1 >= 0 && d1 < ceiling, `delay ${d1} out of [0, ${ceiling})`);
    }
  });

  it('parses and bounds Retry-After headers', () => {
    assert.equal(parseRetryAfterMs('2', 1500), 1500);
    assert.equal(parseRetryAfterMs('0.5', 2000), 500);
    const future = new Date(1_000_000 + 2_000).toUTCString();
    assert.equal(parseRetryAfterMs(future, 5000, 1_000_000), 2000);
    const farFuture = new Date(1_000_000 + 10_000).toUTCString();
    assert.equal(parseRetryAfterMs(farFuture, 3000, 1_000_000), 3000);
    assert.equal(parseRetryAfterMs('invalid', 5000), null);
  });

  it('retries retryable network errors and skips 4xx errors', async () => {
    const policy = new RetryPolicy(
      { enabled: true, maxRetries: 2, baseDelayMs: 10, maxDelayMs: 50 },
      { sleepFn: async () => {} }
    );

    // 404 is never retried
    let c1 = 0;
    await policy.execute({ method: 'GET' }, async () => {
      c1 += 1;
      return { statusCode: 404 };
    });
    assert.equal(c1, 1);

    // ECONNRESET is retried until success
    let c2 = 0;
    await policy.execute({ method: 'GET' }, async () => {
      c2 += 1;
      if (c2 === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return { statusCode: 200, value: 'ok' };
    });
    assert.equal(c2, 2);

    // AbortError triggers retry and exhausts cleanly
    let c3 = 0;
    await policy.execute({ method: 'GET' }, async () => {
      c3 += 1;
      throw Object.assign(new Error('timed out'), { name: 'AbortError' });
    });
    assert.equal(c3, 3);
    assert.equal(policy.getMetrics().retriesExhausted, 1);
  });
});
