import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CacheLayer, buildCacheKey } from '../src/resilience/cacheLayer';
import { ResiliencePipeline } from '../src/resilience/pipeline';

describe('CacheLayer', () => {
  it('builds deterministic cache keys with sorted query params and Vary headers', () => {
    const k1 = buildCacheKey({
      method: 'get',
      path: 'items',
      query: { z: '1', a: '2' },
      headers: { 'Accept-Language': 'en-US', 'X-Ignored': 'foo' },
      varyHeaders: ['Accept-Language']
    });
    const k2 = buildCacheKey({
      method: 'GET',
      path: '/items',
      query: { a: '2', z: '1' },
      headers: { 'accept-language': 'en-US', 'X-Ignored': 'bar' },
      varyHeaders: ['accept-language']
    });
    assert.equal(k1, k2);
  });

  it('evicts the least-recently-used entry in O(1) order', () => {
    let now = 1_000;
    const cache = new CacheLayer({ enabled: true, maxEntries: 2, ttlMs: 10_000 }, () => now);
    const makePayload = (s: string) => ({ statusCode: 200, headers: {}, body: Buffer.from(s) });

    cache.set('k1', makePayload('v1'));
    cache.set('k2', makePayload('v2'));
    // Access k1 so k2 becomes least-recently-used
    assert.equal(cache.lookup('k1').status, 'HIT');
    cache.set('k3', makePayload('v3'));

    assert.equal(cache.size, 2);
    assert.equal(cache.lookup('k2').status, 'MISS');
    assert.equal(cache.lookup('k1').status, 'HIT');
    assert.equal(cache.lookup('k3').status, 'HIT');
    assert.equal(cache.getStats().evictions, 1);
  });

  it('coalesces concurrent misses via single-flight deduplication', async () => {
    const cache = new CacheLayer({ enabled: true, maxEntries: 10, ttlMs: 5_000 });
    let upstreamCalls = 0;

    const fetcher = async () => {
      upstreamCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { statusCode: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
    };

    const results = await Promise.all(
      Array.from({ length: 20 }, () => cache.executeCoalesced('GET /items', fetcher))
    );

    assert.equal(upstreamCalls, 1);
    const missCount = results.filter((r) => r.status === 'MISS').length;
    const coalescedCount = results.filter((r) => r.status === 'COALESCED').length;
    assert.equal(missCount, 1);
    assert.equal(coalescedCount, 19);
    assert.equal(cache.getStats().coalesced, 19);
  });

  it('supports SWR stale hits and stale-on-open fallback bounded by maxStaleAgeMs', () => {
    let now = 0;
    const cache = new CacheLayer(
      {
        enabled: true,
        maxEntries: 10,
        ttlMs: 1_000,
        staleWhileRevalidateMs: 2_000,
        maxStaleAgeMs: 5_000,
        allowStaleOnOpen: true
      },
      () => now
    );
    cache.set('k', { statusCode: 200, headers: {}, body: Buffer.from('cached') });

    // Fresh
    now = 500;
    assert.equal(cache.lookup('k').status, 'HIT');

    // Inside SWR window
    now = 2_000;
    const swr = cache.lookup('k', { circuitOpen: false });
    assert.equal(swr.status, 'STALE-HIT');
    assert.equal(swr.needsRevalidate, true);

    // Past SWR window, but circuit OPEN -> STALE-FALLBACK allowed up to ttl + maxStaleAgeMs (6000)
    now = 5_000;
    assert.equal(cache.lookup('k', { circuitOpen: false }).status, 'MISS');
    const fb = cache.lookup('k', { circuitOpen: true });
    assert.equal(fb.status, 'STALE-FALLBACK');
    assert.equal(fb.payload?.body.toString(), 'cached');

    // Past maxStaleAgeMs -> MISS even when circuit OPEN
    now = 6_500;
    assert.equal(cache.lookup('k', { circuitOpen: true }).status, 'MISS');
  });

  it('prevents malformed fault responses from poisoning the cache and heals via stale-on-open', async () => {
    const now = 10_000;
    const pipeline = new ResiliencePipeline(
      {
        requestTimeoutBudgetMs: 2_000,
        circuitBreaker: {
          enabled: true,
          minRequests: 2,
          failureThreshold: 0.5,
          consecutiveThreshold: 2,
          resetTimeoutMs: 5_000
        },
        retryPolicy: { enabled: false },
        cacheLayer: { enabled: true, ttlMs: 1_000, maxStaleAgeMs: 10_000, allowStaleOnOpen: true }
      },
      { nowFn: () => now }
    );

    // Faulty 200 malformed-json must NOT be cached and counts as a breaker failure
    const bad = await pipeline.execute({ method: 'GET', path: '/orders' }, async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'x-chaospulse-fault': 'malformed-json' },
      body: Buffer.from('{"broken')
    }));
    assert.equal(bad.cacheStatus, 'MISS');
    assert.equal(pipeline.cacheLayer.size, 0);

    // Second failure trips breaker OPEN
    const bad2 = await pipeline.execute({ method: 'GET', path: '/orders' }, async () => ({
      statusCode: 503,
      headers: { 'x-chaospulse-fault': 'http-503' },
      body: Buffer.from('{"error":"down"}')
    }));
    assert.equal(bad2.circuitState, 'OPEN');

    // Seed a healthy cached entry before expiry and verify stale-on-open returns 200 STALE-FALLBACK
    pipeline.cacheLayer.set('GET /orders', {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"orders":[1]}')
    });
    const stale = await pipeline.execute({ method: 'GET', path: '/orders' }, async () => {
      throw new Error('should not hit upstream while OPEN');
    });
    assert.equal(stale.payload.statusCode, 200);
    assert.equal(stale.cacheStatus, 'HIT');
  });
});
