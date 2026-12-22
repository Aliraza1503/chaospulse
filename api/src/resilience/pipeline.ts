import {
  CacheEntryPayload,
  CacheLayer,
  CacheLayerConfig,
  CacheStatus,
  DEFAULT_CACHE_LAYER_CONFIG,
  buildCacheKey
} from './cacheLayer';
import {
  CircuitBreaker,
  CircuitBreakerConfig,
  CircuitTransitionEvent,
  DEFAULT_CIRCUIT_BREAKER_CONFIG
} from './circuitBreaker';
import {
  DEFAULT_RETRY_POLICY_CONFIG,
  RetryPolicy,
  RetryPolicyConfig
} from './retryPolicy';

export interface ResiliencePipelineConfig {
  requestTimeoutBudgetMs: number;
  circuitBreaker: Partial<CircuitBreakerConfig>;
  retryPolicy: Partial<RetryPolicyConfig>;
  cacheLayer: Partial<CacheLayerConfig>;
}

export interface PipelineRequest {
  method: string;
  path: string;
  query?: Record<string, string | string[] | undefined> | URLSearchParams;
  headers?: Record<string, string | string[] | undefined>;
}

export interface PipelineResponse {
  payload: CacheEntryPayload;
  cacheStatus: CacheStatus;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  attempts: number;
  circuitRejected: boolean;
  timedOut: boolean;
  upstreamError?: unknown;
}

export const DEFAULT_RESILIENCE_CONFIG: ResiliencePipelineConfig = {
  requestTimeoutBudgetMs: 8_000,
  circuitBreaker: { ...DEFAULT_CIRCUIT_BREAKER_CONFIG },
  retryPolicy: { ...DEFAULT_RETRY_POLICY_CONFIG },
  cacheLayer: { ...DEFAULT_CACHE_LAYER_CONFIG }
};

/**
 * Full resilience execution pipeline:
 *   timeout budget -> cache lookup -> circuit breaker -> retry + single-flight upstream -> cache write
 */
export class ResiliencePipeline {
  public readonly circuitBreaker: CircuitBreaker;
  public readonly retryPolicy: RetryPolicy;
  public readonly cacheLayer: CacheLayer;
  public readonly timeoutBudgetMs: number;

  constructor(
    config: Partial<ResiliencePipelineConfig> = {},
    deps?: {
      nowFn?: () => number;
      onCircuitTransition?: (ev: CircuitTransitionEvent) => void;
    }
  ) {
    this.timeoutBudgetMs = Math.max(50, config.requestTimeoutBudgetMs ?? DEFAULT_RESILIENCE_CONFIG.requestTimeoutBudgetMs);
    this.circuitBreaker = new CircuitBreaker(config.circuitBreaker, deps?.nowFn);
    if (deps?.onCircuitTransition) {
      this.circuitBreaker.onTransition(deps.onCircuitTransition);
    }
    this.retryPolicy = new RetryPolicy(config.retryPolicy, { nowFn: deps?.nowFn });
    this.cacheLayer = new CacheLayer(config.cacheLayer, deps?.nowFn);
  }

  private async invokeUpstreamWithRetry(
    req: PipelineRequest,
    upstreamCall: (signal: AbortSignal, attempt: number) => Promise<CacheEntryPayload>,
    deadlineMs: number
  ): Promise<{
    payload: CacheEntryPayload;
    attempts: number;
    circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
    circuitRejected: boolean;
    timedOut: boolean;
    upstreamError?: unknown;
  }> {
    const gate = this.circuitBreaker.canExecute();
    if (!gate.allowed) {
      return {
        payload: {
          statusCode: 503,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: Buffer.from(
            JSON.stringify({
              error: 'CIRCUIT_OPEN',
              state: gate.state,
              message: 'Upstream circuit breaker is open; request rejected fast.'
            })
          )
        },
        attempts: 0,
        circuitState: gate.state,
        circuitRejected: true,
        timedOut: false
      };
    }

    const result = await this.retryPolicy.execute<CacheEntryPayload>(
      { method: req.method, headers: req.headers, deadlineMs },
      async (attempt) => {
        const remainingMs = Math.max(10, deadlineMs - Date.now());
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remainingMs);
        try {
          const resp = await upstreamCall(controller.signal, attempt);
          return {
            value: resp,
            statusCode: resp.statusCode,
            retryAfterHeader: resp.headers['retry-after'] ?? null
          };
        } catch (error) {
          return { error };
        } finally {
          clearTimeout(timer);
        }
      }
    );

    const out = result.outcome;
    if (out.error !== undefined) {
      const errObj = out.error as { name?: string };
      const timedOut = errObj?.name === 'AbortError' || errObj?.name === 'TimeoutError';
      this.circuitBreaker.recordFailure(gate.isProbe, timedOut ? 'timeout' : 'transport_error');
      return {
        payload: {
          statusCode: timedOut ? 504 : 502,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: Buffer.from(
            JSON.stringify({
              error: timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_TRANSPORT_ERROR',
              message: out.error instanceof Error ? out.error.message : String(out.error)
            })
          )
        },
        attempts: result.attempts,
        circuitState: this.circuitBreaker.getSnapshot().state,
        circuitRejected: false,
        timedOut,
        upstreamError: out.error
      };
    }

    const payload = out.value!;
    const faultHeader = payload.headers['x-chaospulse-fault'];
    if (payload.statusCode >= 500 || faultHeader) {
      this.circuitBreaker.recordFailure(
        gate.isProbe,
        faultHeader ? `fault_${faultHeader}` : `http_${payload.statusCode}`
      );
    } else {
      this.circuitBreaker.recordSuccess(gate.isProbe);
    }

    return {
      payload,
      attempts: result.attempts,
      circuitState: this.circuitBreaker.getSnapshot().state,
      circuitRejected: false,
      timedOut: false
    };
  }

  async execute(
    req: PipelineRequest,
    upstreamCall: (signal: AbortSignal, attempt: number) => Promise<CacheEntryPayload>
  ): Promise<PipelineResponse> {
    const method = req.method.toUpperCase();
    const isCacheableMethod = method === 'GET' || method === 'HEAD';
    const deadlineMs = Date.now() + this.timeoutBudgetMs;

    if (!this.cacheLayer.config.enabled || !isCacheableMethod) {
      if (this.cacheLayer.config.enabled) {
        this.cacheLayer.recordBypass();
      }
      const res = await this.invokeUpstreamWithRetry(req, upstreamCall, deadlineMs);
      return {
        ...res,
        cacheStatus: 'BYPASS'
      };
    }

    const cacheKey = buildCacheKey({
      method,
      path: req.path,
      query: req.query,
      headers: req.headers,
      varyHeaders: this.cacheLayer.config.varyHeaders
    });

    const circuitOpen = this.circuitBreaker.isOpen();
    const cached = this.cacheLayer.lookup(cacheKey, { circuitOpen });

    if (cached.status === 'HIT' && cached.payload) {
      return {
        payload: cached.payload,
        cacheStatus: 'HIT',
        circuitState: this.circuitBreaker.getSnapshot().state,
        attempts: 0,
        circuitRejected: false,
        timedOut: false
      };
    }

    if (cached.status === 'STALE-FALLBACK' && cached.payload) {
      return {
        payload: cached.payload,
        cacheStatus: 'STALE-FALLBACK',
        circuitState: 'OPEN',
        attempts: 0,
        circuitRejected: true,
        timedOut: false
      };
    }

    if (cached.status === 'STALE-HIT' && cached.payload) {
      if (cached.needsRevalidate && !circuitOpen) {
        this.cacheLayer.scheduleBackgroundRevalidate(
          cacheKey,
          async () => {
            const bg = await this.invokeUpstreamWithRetry(req, upstreamCall, Date.now() + this.timeoutBudgetMs);
            if (bg.circuitRejected || bg.payload.statusCode >= 500) {
              throw new Error(`Revalidation failed with ${bg.payload.statusCode}`);
            }
            return bg.payload;
          },
          (p) => p.statusCode >= 200 && p.statusCode < 300 && !p.headers['x-chaospulse-fault']
        );
      }
      return {
        payload: cached.payload,
        cacheStatus: 'STALE-HIT',
        circuitState: this.circuitBreaker.getSnapshot().state,
        attempts: 0,
        circuitRejected: false,
        timedOut: false
      };
    }

    // Cache MISS -> single-flight coalesced upstream execution
    let lastMeta: {
      attempts: number;
      circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
      circuitRejected: boolean;
      timedOut: boolean;
      upstreamError?: unknown;
    } = {
      attempts: 1,
      circuitState: this.circuitBreaker.getSnapshot().state,
      circuitRejected: false,
      timedOut: false
    };

    const coalescedResult = await this.cacheLayer.executeCoalesced(
      cacheKey,
      async () => {
        const res = await this.invokeUpstreamWithRetry(req, upstreamCall, deadlineMs);
        lastMeta = res;
        return res.payload;
      },
      (p) => p.statusCode >= 200 && p.statusCode < 300 && !p.headers['x-chaospulse-fault']
    );

    // If the circuit rejected this miss, check stale-on-open fallback once more.
    if (lastMeta.circuitRejected) {
      const stale = this.cacheLayer.getStaleFallback(cacheKey);
      if (stale) {
        return {
          payload: stale,
          cacheStatus: 'STALE-FALLBACK',
          circuitState: 'OPEN',
          attempts: 0,
          circuitRejected: true,
          timedOut: false
        };
      }
    }

    return {
      payload: coalescedResult.payload,
      cacheStatus: coalescedResult.status,
      circuitState: this.circuitBreaker.getSnapshot().state,
      attempts: coalescedResult.status === 'COALESCED' ? 0 : lastMeta.attempts,
      circuitRejected: lastMeta.circuitRejected,
      timedOut: lastMeta.timedOut,
      upstreamError: lastMeta.upstreamError
    };
  }

  getTelemetrySnapshot() {
    return {
      circuit: this.circuitBreaker.getSnapshot(),
      retry: this.retryPolicy.getMetrics(),
      cache: this.cacheLayer.getStats()
    };
  }
}
