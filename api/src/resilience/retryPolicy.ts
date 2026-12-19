export interface RetryPolicyConfig {
  enabled: boolean;
  maxRetries: number; // retries AFTER the initial attempt
  baseDelayMs: number;
  maxDelayMs: number;
  maxRetryAfterMs: number;
  retryableStatusCodes: number[];
  seed?: number | null;
}

export interface RetryExecutionContext {
  method: string;
  headers?: Record<string, string | string[] | undefined>;
  deadlineMs?: number;
}

export interface RetryAttemptOutcome<T> {
  value?: T;
  statusCode?: number;
  retryAfterHeader?: string | null;
  error?: unknown;
}

export interface RetryMetricsSnapshot {
  initialRequests: number;
  totalAttempts: number;
  retryAttempts: number;
  retriesSucceeded: number;
  retriesExhausted: number;
  blockedNonIdempotent: number;
  retryAmplification: number;
}

export const DEFAULT_RETRY_POLICY_CONFIG: RetryPolicyConfig = {
  enabled: false,
  maxRetries: 2,
  baseDelayMs: 50,
  maxDelayMs: 1000,
  maxRetryAfterMs: 3000,
  retryableStatusCodes: [429, 502, 503, 504],
  seed: null
};

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT'
]);

/** Deterministic Mulberry32 PRNG returning floats in [0, 1). */
export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0] ?? null;
      return typeof v === 'string' ? v : null;
    }
  }
  return null;
}

export function isRequestIdempotent(
  method: string,
  headers?: Record<string, string | string[] | undefined>
): boolean {
  const upper = method.toUpperCase();
  if (SAFE_METHODS.has(upper)) return true;
  const key = getHeaderCaseInsensitive(headers, 'idempotency-key');
  return key !== null && key.trim().length > 0;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  maxRetryAfterMs: number,
  nowMs: number = Date.now()
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  // Delta-seconds format
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs < 0) return null;
    return Math.min(maxRetryAfterMs, Math.round(secs * 1000));
  }

  // HTTP-date format
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = Math.max(0, parsedDate - nowMs);
    return Math.min(maxRetryAfterMs, delta);
  }
  return null;
}

export function isRetryableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string; name?: string } };
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  if (e.code && RETRYABLE_ERROR_CODES.has(e.code)) return true;
  if (e.cause?.code && RETRYABLE_ERROR_CODES.has(e.cause.code)) return true;
  if (typeof e.message === 'string') {
    const msg = e.message.toUpperCase();
    if (
      msg.includes('ECONNRESET') ||
      msg.includes('EAI_AGAIN') ||
      msg.includes('ETIMEDOUT') ||
      msg.includes('TIMEOUT') ||
      msg.includes('ABORTED') ||
      msg.includes('FETCH FAILED')
    ) {
      return true;
    }
  }
  return false;
}

export class RetryPolicy {
  private readonly cfg: RetryPolicyConfig;
  private readonly retryableCodes: Set<number>;
  private readonly randomFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  private initialRequests = 0;
  private totalAttempts = 0;
  private retryAttempts = 0;
  private retriesSucceeded = 0;
  private retriesExhausted = 0;
  private blockedNonIdempotent = 0;

  constructor(
    config: Partial<RetryPolicyConfig> = {},
    deps?: {
      randomFn?: () => number;
      sleepFn?: (ms: number) => Promise<void>;
      nowFn?: () => number;
    }
  ) {
    this.cfg = {
      ...DEFAULT_RETRY_POLICY_CONFIG,
      ...config
    };
    this.cfg.maxRetries = Math.max(0, Math.min(5, Math.floor(this.cfg.maxRetries)));
    this.cfg.baseDelayMs = Math.max(1, this.cfg.baseDelayMs);
    this.cfg.maxDelayMs = Math.max(this.cfg.baseDelayMs, this.cfg.maxDelayMs);
    this.cfg.maxRetryAfterMs = Math.max(0, this.cfg.maxRetryAfterMs);
    this.retryableCodes = new Set(this.cfg.retryableStatusCodes);

    if (deps?.randomFn) {
      this.randomFn = deps.randomFn;
    } else if (this.cfg.seed !== null && this.cfg.seed !== undefined && Number.isFinite(this.cfg.seed)) {
      this.randomFn = createMulberry32(this.cfg.seed);
    } else {
      this.randomFn = Math.random;
    }
    this.sleepFn = deps?.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.nowFn = deps?.nowFn ?? (() => Date.now());
  }

  computeBackoffMs(attemptIndex: number, retryAfterHeader?: string | null): number {
    // Full jitter: random() * min(maxDelayMs, baseDelayMs * 2^attempt)
    const expCap = Math.min(this.cfg.maxDelayMs, this.cfg.baseDelayMs * Math.pow(2, attemptIndex));
    const jittered = Math.floor(this.randomFn() * expCap);
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.cfg.maxRetryAfterMs, this.nowFn());
    if (retryAfterMs !== null) {
      return Math.min(this.cfg.maxRetryAfterMs, Math.max(jittered, retryAfterMs));
    }
    return jittered;
  }

  isRetryableStatus(statusCode: number | undefined): boolean {
    if (statusCode === undefined) return false;
    return this.retryableCodes.has(statusCode);
  }

  async execute<T>(
    ctx: RetryExecutionContext,
    fn: (attempt: number) => Promise<RetryAttemptOutcome<T>>
  ): Promise<{ outcome: RetryAttemptOutcome<T>; attempts: number; retried: boolean; delaysMs: number[] }> {
    this.initialRequests += 1;
    const canRetryMethod = isRequestIdempotent(ctx.method, ctx.headers);
    const maxAttempts = this.cfg.enabled ? 1 + this.cfg.maxRetries : 1;
    const delaysMs: number[] = [];

    let attempts = 0;
    let lastOutcome: RetryAttemptOutcome<T> = {};

    for (let i = 0; i < maxAttempts; i++) {
      attempts += 1;
      this.totalAttempts += 1;
      if (i > 0) {
        this.retryAttempts += 1;
      }

      try {
        lastOutcome = await fn(i);
      } catch (err) {
        lastOutcome = { error: err };
      }

      const retryableFailure =
        lastOutcome.error !== undefined
          ? isRetryableError(lastOutcome.error)
          : this.isRetryableStatus(lastOutcome.statusCode);

      if (!retryableFailure) {
        if (i > 0) {
          this.retriesSucceeded += 1;
        }
        return { outcome: lastOutcome, attempts, retried: i > 0, delaysMs };
      }

      if (!this.cfg.enabled) {
        return { outcome: lastOutcome, attempts, retried: false, delaysMs };
      }

      if (!canRetryMethod) {
        this.blockedNonIdempotent += 1;
        return { outcome: lastOutcome, attempts, retried: false, delaysMs };
      }

      if (i + 1 >= maxAttempts) {
        this.retriesExhausted += 1;
        return { outcome: lastOutcome, attempts, retried: i > 0, delaysMs };
      }

      let delayMs = this.computeBackoffMs(
        i,
        lastOutcome.statusCode === 429 || lastOutcome.statusCode === 503
          ? lastOutcome.retryAfterHeader
          : null
      );

      if (ctx.deadlineMs !== undefined) {
        const remaining = ctx.deadlineMs - this.nowFn();
        if (remaining <= 5) {
          this.retriesExhausted += 1;
          return { outcome: lastOutcome, attempts, retried: i > 0, delaysMs };
        }
        delayMs = Math.min(delayMs, Math.max(0, remaining - 5));
      }

      delaysMs.push(delayMs);
      if (delayMs > 0) {
        await this.sleepFn(delayMs);
      }
    }

    return { outcome: lastOutcome, attempts, retried: attempts > 1, delaysMs };
  }

  getMetrics(): RetryMetricsSnapshot {
    return {
      initialRequests: this.initialRequests,
      totalAttempts: this.totalAttempts,
      retryAttempts: this.retryAttempts,
      retriesSucceeded: this.retriesSucceeded,
      retriesExhausted: this.retriesExhausted,
      blockedNonIdempotent: this.blockedNonIdempotent,
      retryAmplification: Number((this.totalAttempts / Math.max(1, this.initialRequests)).toFixed(4))
    };
  }

  resetMetrics(): void {
    this.initialRequests = 0;
    this.totalAttempts = 0;
    this.retryAttempts = 0;
    this.retriesSucceeded = 0;
    this.retriesExhausted = 0;
    this.blockedNonIdempotent = 0;
  }
}
