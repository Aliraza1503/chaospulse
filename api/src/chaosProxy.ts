import dns from 'node:dns/promises';
import net from 'node:net';
import { Request, Response, Router } from 'express';
import { config } from './config';
import { CircuitEventInput } from './db';
import { logger } from './logger';
import { CacheEntryPayload } from './resilience/cacheLayer';
import { CircuitTransitionEvent } from './resilience/circuitBreaker';
import { ResiliencePipeline, ResiliencePipelineConfig } from './resilience/pipeline';
import { createMulberry32 } from './resilience/retryPolicy';

export type FaultPlacement = 'upstream' | 'ingress';

export interface ChaosFaultConfig {
  connectionResetRate: number; // 0..1
  latencyMs: number;
  jitterMs: number;
  error5xxRate: number; // 0..1
  malformedJsonRate: number; // 0..1
  upstreamTimeoutMs: number;
  retryAfterSec?: number;
  faultPlacement?: FaultPlacement;
  spikeOnlyFaults?: boolean;
  seed?: number | null;
}

export const DEFAULT_CHAOS_CONFIG: ChaosFaultConfig = {
  connectionResetRate: 0,
  latencyMs: 0,
  jitterMs: 0,
  error5xxRate: 0,
  malformedJsonRate: 0,
  upstreamTimeoutMs: 5000,
  retryAfterSec: 1,
  faultPlacement: 'upstream',
  spikeOnlyFaults: false,
  seed: null
};

export interface ProxyWindowSnapshot {
  proxyRequests: number;
  injectedFaults: number;
  connResets: number;
  injected5xx: number;
  injectedMalformed: number;
  upstreamTimeouts: number;
  upstreamBytesIn: number;
  upstreamBytesOut: number;
  cacheHits: number;
  cacheMisses: number;
  cacheStaleFallback: number;
  retryAttempts: number;
  retryAmplification: number;
  breakerState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
}

interface ActiveRunProxy {
  runId: string;
  upstreamBaseUrl: URL;
  chaos: ChaosFaultConfig;
  spikeWindow: { startSec: number; endSec: number } | null;
  pipeline: ResiliencePipeline;
  rng: () => number;
  startedAtMs: number;

  // Cumulative counters
  proxyRequests: number;
  injectedFaults: number;
  connResets: number;
  injected5xx: number;
  injectedMalformed: number;
  upstreamTimeouts: number;
  upstreamBytesIn: number;
  upstreamBytesOut: number;

  // Last snapshot baseline for 1 Hz window deltas
  lastSnapshot: {
    proxyRequests: number;
    injectedFaults: number;
    connResets: number;
    injected5xx: number;
    injectedMalformed: number;
    upstreamTimeouts: number;
    upstreamBytesIn: number;
    upstreamBytesOut: number;
    cacheHits: number;
    cacheMisses: number;
    cacheStaleFallback: number;
    retryAttempts: number;
  };
}

function isIpv4PrivateOrLoopback(ip: string): { allowed: boolean; metadata: boolean } {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return { allowed: false, metadata: false };
  }
  const [a, b] = parts;
  if (a === 0 || (a === 169 && b === 254) || a >= 224) {
    return { allowed: false, metadata: true };
  }
  if (a === 127) return { allowed: true, metadata: false };
  if (a === 10) return { allowed: true, metadata: false };
  if (a === 172 && b >= 16 && b <= 31) return { allowed: true, metadata: false };
  if (a === 192 && b === 168) return { allowed: true, metadata: false };
  return { allowed: false, metadata: false };
}

function isIpv6Allowed(rawIp: string): { allowed: boolean; metadata: boolean } {
  const ip = rawIp.toLowerCase().split('%')[0];
  if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return { allowed: false, metadata: true };
  if (ip === '::1') return { allowed: true, metadata: false };
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isIpv4PrivateOrLoopback(mapped);
  }
  if (ip.startsWith('ff')) return { allowed: false, metadata: true };
  if (ip.startsWith('fc') || ip.startsWith('fd')) return { allowed: true, metadata: false };
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
    return { allowed: true, metadata: false };
  }
  return { allowed: false, metadata: false };
}

export async function validateUpstreamTargetUrl(
  rawUrl: string
): Promise<{ ok: true; url: URL } | { ok: false; code: string; message: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: 'INVALID_URL', message: 'Target URL is malformed.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_SCHEME', message: 'Only http and https targets are allowed.' };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'CREDENTIALS_FORBIDDEN',
      message: 'Embedded URL credentials (user:pass@) are strictly forbidden.'
    };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    return { ok: false, code: 'INVALID_HOST', message: 'Target hostname is missing.' };
  }

  const ipFamily = net.isIP(host);
  let resolvedIps: string[] = [];

  if (ipFamily !== 0) {
    resolvedIps = [host];
  } else {
    try {
      const results = await dns.lookup(host, { all: true, verbatim: true });
      resolvedIps = results.map((r) => r.address);
    } catch {
      if (config.allowedServiceNames.has(host)) {
        return { ok: true, url: parsed };
      }
      return {
        ok: false,
        code: 'DNS_RESOLUTION_FAILED',
        message: `Could not resolve hostname '${host}'.`
      };
    }
  }

  for (const ip of resolvedIps) {
    const check = net.isIPv4(ip) ? isIpv4PrivateOrLoopback(ip) : isIpv6Allowed(ip);
    if (check.metadata) {
      return {
        ok: false,
        code: 'SSRF_BLOCKED_METADATA',
        message: `Target IP ${ip} is in a blocked metadata/reserved range.`
      };
    }
    if (!config.allowPublicTargets && !check.allowed) {
      return {
        ok: false,
        code: 'SSRF_BLOCKED_PUBLIC_IP',
        message: `Target host '${host}' resolved to disallowed IP ${ip}. Set CHAOSPULSE_ALLOW_PUBLIC=true to override.`
      };
    }
  }

  return { ok: true, url: parsed };
}

/** Box-Muller transform for zero-mean, unit-variance Gaussian noise. */
function gaussianSample(rng: () => number): number {
  let u1 = rng();
  let u2 = rng();
  while (u1 <= 1e-12) u1 = rng();
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pickWeighted5xx(rng: () => number): 500 | 502 | 503 {
  const r = rng();
  if (r < 0.45) return 500;
  if (r < 0.70) return 502;
  return 503;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'content-encoding'
]);

function normalizeChaosConfig(raw?: Partial<ChaosFaultConfig>): ChaosFaultConfig {
  const clamp01 = (v: unknown, fb: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : fb;
  };
  const clampNum = (v: unknown, fb: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fb;
  };
  return {
    connectionResetRate: clamp01(raw?.connectionResetRate, DEFAULT_CHAOS_CONFIG.connectionResetRate),
    latencyMs: clampNum(raw?.latencyMs, DEFAULT_CHAOS_CONFIG.latencyMs, 0, 10_000),
    jitterMs: clampNum(raw?.jitterMs, DEFAULT_CHAOS_CONFIG.jitterMs, 0, 5_000),
    error5xxRate: clamp01(raw?.error5xxRate, DEFAULT_CHAOS_CONFIG.error5xxRate),
    malformedJsonRate: clamp01(raw?.malformedJsonRate, DEFAULT_CHAOS_CONFIG.malformedJsonRate),
    upstreamTimeoutMs: clampNum(raw?.upstreamTimeoutMs, DEFAULT_CHAOS_CONFIG.upstreamTimeoutMs, 100, 30_000),
    retryAfterSec: clampNum(raw?.retryAfterSec, 1, 0, 30),
    faultPlacement: raw?.faultPlacement === 'ingress' ? 'ingress' : 'upstream',
    spikeOnlyFaults: Boolean(raw?.spikeOnlyFaults),
    seed: raw?.seed === null || raw?.seed === undefined ? null : Math.floor(Number(raw.seed)) >>> 0
  };
}

export class ChaosProxyManager {
  private readonly runs = new Map<string, ActiveRunProxy>();
  private readonly onCircuitEvent: (ev: CircuitEventInput) => void;
  public readonly router: Router;

  constructor(onCircuitEvent: (ev: CircuitEventInput) => void) {
    this.onCircuitEvent = onCircuitEvent;
    this.router = Router();
    this.mountRoutes();
  }

  registerRun(params: {
    runId: string;
    upstreamBaseUrl: string;
    chaos?: Partial<ChaosFaultConfig>;
    spikeWindow?: { startSec: number; endSec: number } | null;
    resilience?: Partial<ResiliencePipelineConfig>;
    seed?: number | null;
  }): void {
    const chaos = normalizeChaosConfig({
      ...params.chaos,
      seed: params.chaos?.seed ?? params.seed ?? null
    });
    const rng =
      chaos.seed !== null && chaos.seed !== undefined
        ? createMulberry32((chaos.seed ^ 0x9e3779b9) >>> 0)
        : Math.random;

    const startedAtMs = Date.now();
    const pipeline = new ResiliencePipeline(
      {
        requestTimeoutBudgetMs: params.resilience?.requestTimeoutBudgetMs ?? Math.max(chaos.upstreamTimeoutMs, 8000),
        circuitBreaker: params.resilience?.circuitBreaker,
        retryPolicy: {
          ...params.resilience?.retryPolicy,
          seed: params.resilience?.retryPolicy?.seed ?? params.seed ?? null
        },
        cacheLayer: params.resilience?.cacheLayer
      },
      {
        onCircuitTransition: (ev: CircuitTransitionEvent) => {
          this.onCircuitEvent({
            runId: params.runId,
            tsMs: ev.tsMs,
            elapsedSec: Math.max(0, Number(((ev.tsMs - startedAtMs) / 1000).toFixed(2))),
            fromState: ev.fromState,
            toState: ev.toState,
            reason: ev.reason,
            failureRate: ev.failureRate,
            sampleCount: ev.sampleCount,
            consecutiveFailures: ev.consecutiveFailures,
            probeSuccesses: ev.probeSuccesses
          });
        }
      }
    );

    this.runs.set(params.runId, {
      runId: params.runId,
      upstreamBaseUrl: new URL(params.upstreamBaseUrl),
      chaos,
      spikeWindow: params.spikeWindow ?? null,
      pipeline,
      rng,
      startedAtMs,
      proxyRequests: 0,
      injectedFaults: 0,
      connResets: 0,
      injected5xx: 0,
      injectedMalformed: 0,
      upstreamTimeouts: 0,
      upstreamBytesIn: 0,
      upstreamBytesOut: 0,
      lastSnapshot: {
        proxyRequests: 0,
        injectedFaults: 0,
        connResets: 0,
        injected5xx: 0,
        injectedMalformed: 0,
        upstreamTimeouts: 0,
        upstreamBytesIn: 0,
        upstreamBytesOut: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheStaleFallback: 0,
        retryAttempts: 0
      }
    });
  }

  unregisterRun(runId: string): void {
    this.runs.delete(runId);
  }

  hasRun(runId: string): boolean {
    return this.runs.has(runId);
  }

  updateRunChaos(runId: string, patch: Partial<ChaosFaultConfig>): ChaosFaultConfig | null {
    const entry = this.runs.get(runId);
    if (!entry) return null;
    entry.chaos = normalizeChaosConfig({
      ...entry.chaos,
      ...patch,
      seed: entry.chaos.seed
    });
    return { ...entry.chaos };
  }

  getRunChaos(runId: string): ChaosFaultConfig | null {
    const entry = this.runs.get(runId);
    return entry ? { ...entry.chaos } : null;
  }

  private areFaultsActive(entry: ActiveRunProxy): boolean {
    if (!entry.chaos.spikeOnlyFaults || !entry.spikeWindow) {
      return true;
    }
    const elapsedSec = (Date.now() - entry.startedAtMs) / 1000;
    return elapsedSec >= entry.spikeWindow.startSec && elapsedSec < entry.spikeWindow.endSec;
  }

  getRunTotals(runId: string) {
    const entry = this.runs.get(runId);
    if (!entry) return null;
    const snap = entry.pipeline.getTelemetrySnapshot();
    return {
      proxyRequests: entry.proxyRequests,
      injectedFaults: entry.injectedFaults,
      connResets: entry.connResets,
      injected5xx: entry.injected5xx,
      injectedMalformed: entry.injectedMalformed,
      upstreamTimeouts: entry.upstreamTimeouts,
      upstreamBytesIn: entry.upstreamBytesIn,
      upstreamBytesOut: entry.upstreamBytesOut,
      resilience: snap
    };
  }

  consumeWindowSnapshot(runId: string): ProxyWindowSnapshot {
    const entry = this.runs.get(runId);
    if (!entry) {
      return {
        proxyRequests: 0,
        injectedFaults: 0,
        connResets: 0,
        injected5xx: 0,
        injectedMalformed: 0,
        upstreamTimeouts: 0,
        upstreamBytesIn: 0,
        upstreamBytesOut: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheStaleFallback: 0,
        retryAttempts: 0,
        retryAmplification: 1.0,
        breakerState: 'CLOSED'
      };
    }

    const r = entry.pipeline.getTelemetrySnapshot();
    const totalCacheHits = r.cache.hits + r.cache.staleHits;
    const prev = entry.lastSnapshot;

    const delta: ProxyWindowSnapshot = {
      proxyRequests: entry.proxyRequests - prev.proxyRequests,
      injectedFaults: entry.injectedFaults - prev.injectedFaults,
      connResets: entry.connResets - prev.connResets,
      injected5xx: entry.injected5xx - prev.injected5xx,
      injectedMalformed: entry.injectedMalformed - prev.injectedMalformed,
      upstreamTimeouts: entry.upstreamTimeouts - prev.upstreamTimeouts,
      upstreamBytesIn: entry.upstreamBytesIn - prev.upstreamBytesIn,
      upstreamBytesOut: entry.upstreamBytesOut - prev.upstreamBytesOut,
      cacheHits: totalCacheHits - prev.cacheHits,
      cacheMisses: r.cache.misses - prev.cacheMisses,
      cacheStaleFallback: r.cache.staleFallbacks - prev.cacheStaleFallback,
      retryAttempts: r.retry.retryAttempts - prev.retryAttempts,
      retryAmplification: r.retry.retryAmplification,
      breakerState: r.circuit.state
    };

    entry.lastSnapshot = {
      proxyRequests: entry.proxyRequests,
      injectedFaults: entry.injectedFaults,
      connResets: entry.connResets,
      injected5xx: entry.injected5xx,
      injectedMalformed: entry.injectedMalformed,
      upstreamTimeouts: entry.upstreamTimeouts,
      upstreamBytesIn: entry.upstreamBytesIn,
      upstreamBytesOut: entry.upstreamBytesOut,
      cacheHits: totalCacheHits,
      cacheMisses: r.cache.misses,
      cacheStaleFallback: r.cache.staleFallbacks,
      retryAttempts: r.retry.retryAttempts
    };

    return delta;
  }

  private mountRoutes(): void {
    this.router.all('/:runId/*', async (req: Request, res: Response) => {
      await this.handleProxyRequest(req, res);
    });
    this.router.all('/:runId', async (req: Request, res: Response) => {
      await this.handleProxyRequest(req, res);
    });
  }

  private buildUpstreamUrl(entry: ActiveRunProxy, req: Request): URL {
    const rawSuffix = req.params[0] ? `/${req.params[0]}` : '';
    const base = new URL(entry.upstreamBaseUrl.toString());
    if (rawSuffix && rawSuffix !== '/') {
      const basePath = base.pathname.replace(/\/+$/, '');
      if (rawSuffix.startsWith(basePath)) {
        base.pathname = rawSuffix;
      } else {
        base.pathname = `${basePath}${rawSuffix}` || '/';
      }
    }
    const qIdx = req.originalUrl.indexOf('?');
    if (qIdx >= 0) {
      const incomingParams = new URLSearchParams(req.originalUrl.slice(qIdx + 1));
      for (const [k, v] of incomingParams.entries()) {
        base.searchParams.set(k, v);
      }
    }
    return base;
  }

  private async handleProxyRequest(req: Request, res: Response): Promise<void> {
    const runId = req.params.runId;
    const entry = this.runs.get(runId);
    if (!entry) {
      res.status(404).json({ error: 'PROXY_RUN_NOT_FOUND', runId });
      return;
    }

    entry.proxyRequests += 1;
    const faultsActive = this.areFaultsActive(entry);
    const isIngressMode = entry.chaos.faultPlacement === 'ingress';

    // When faultPlacement === 'ingress', faults execute BEFORE the resilience pipeline
    // (simulating edge/ingress loss). When 'upstream' (default), faults execute INSIDE
    // upstreamCall so cache, circuit breaker, retry, and stale-on-open actively heal them.
    if (isIngressMode && faultsActive) {
      if (entry.chaos.connectionResetRate > 0 && entry.rng() < entry.chaos.connectionResetRate) {
        entry.injectedFaults += 1;
        entry.connResets += 1;
        req.socket.destroy();
        return;
      }

      if (entry.chaos.latencyMs > 0 || entry.chaos.jitterMs > 0) {
        const noise = entry.chaos.jitterMs > 0 ? gaussianSample(entry.rng) * entry.chaos.jitterMs : 0;
        const delayMs = Math.max(0, Math.round(entry.chaos.latencyMs + noise));
        if (delayMs > 0) {
          await sleep(delayMs);
          if (res.destroyed || req.destroyed) return;
        }
      }

      if (entry.chaos.error5xxRate > 0 && entry.rng() < entry.chaos.error5xxRate) {
        const status = pickWeighted5xx(entry.rng);
        entry.injectedFaults += 1;
        entry.injected5xx += 1;
        const body = Buffer.from(
          JSON.stringify({
            error: 'CHAOS_INJECTED_5XX',
            runId,
            status,
            placement: 'ingress',
            tsMs: Date.now()
          })
        );
        entry.upstreamBytesOut += body.length;
        const headers: Record<string, string> = {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(body.length),
          'X-ChaosPulse-Fault': `http-${status}`,
          'X-ChaosPulse-Run-Id': runId
        };
        if (status === 503 && (entry.chaos.retryAfterSec ?? 0) > 0) {
          headers['Retry-After'] = String(entry.chaos.retryAfterSec);
        }
        res.writeHead(status, headers);
        res.end(body);
        return;
      }

      if (entry.chaos.malformedJsonRate > 0 && entry.rng() < entry.chaos.malformedJsonRate) {
        entry.injectedFaults += 1;
        entry.injectedMalformed += 1;
        const corrupt = Buffer.from('{"status":"ok","items":[{"id":"corrupt_');
        entry.upstreamBytesOut += corrupt.length;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(corrupt.length),
          'X-ChaosPulse-Fault': 'malformed-json',
          'X-ChaosPulse-Run-Id': runId
        });
        res.end(corrupt);
        return;
      }
    }

    // Upstream fetch wrapped in ResiliencePipeline (cache -> circuit breaker -> retry + single-flight)
    const upstreamUrl = this.buildUpstreamUrl(entry, req);
    const method = (req.method || 'GET').toUpperCase();
    const requestBody =
      method === 'GET' || method === 'HEAD'
        ? undefined
        : Buffer.isBuffer(req.body)
          ? req.body
          : req.body && Object.keys(req.body).length > 0
            ? Buffer.from(JSON.stringify(req.body))
            : undefined;

    if (requestBody) {
      entry.upstreamBytesIn += requestBody.length;
    }

    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (v === undefined) continue;
      forwardHeaders[lower] = Array.isArray(v) ? v.join(', ') : v;
    }
    forwardHeaders['x-chaospulse-run-id'] = runId;

    try {
      const pipelineResp = await entry.pipeline.execute(
        {
          method,
          path: upstreamUrl.pathname,
          query: upstreamUrl.searchParams,
          headers: req.headers
        },
        async (pipelineSignal): Promise<CacheEntryPayload> => {
          // Upstream-mode fault injection executes behind cache/breaker/retry so resilience heals it.
          const liveFaultsActive = !isIngressMode && this.areFaultsActive(entry);
          if (liveFaultsActive) {
            if (entry.chaos.latencyMs > 0 || entry.chaos.jitterMs > 0) {
              const noise = entry.chaos.jitterMs > 0 ? gaussianSample(entry.rng) * entry.chaos.jitterMs : 0;
              const delayMs = Math.max(0, Math.round(entry.chaos.latencyMs + noise));
              if (delayMs > 0) {
                await sleep(delayMs);
                if (pipelineSignal.aborted) {
                  throw Object.assign(new Error('Upstream timeout during chaos delay'), { name: 'AbortError' });
                }
              }
            }

            if (entry.chaos.connectionResetRate > 0 && entry.rng() < entry.chaos.connectionResetRate) {
              entry.injectedFaults += 1;
              entry.connResets += 1;
              throw Object.assign(new Error('Chaos-injected ECONNRESET from upstream'), { code: 'ECONNRESET' });
            }

            if (entry.chaos.error5xxRate > 0 && entry.rng() < entry.chaos.error5xxRate) {
              const status = pickWeighted5xx(entry.rng);
              entry.injectedFaults += 1;
              entry.injected5xx += 1;
              const body = Buffer.from(
                JSON.stringify({
                  error: 'CHAOS_INJECTED_5XX',
                  runId,
                  status,
                  placement: 'upstream',
                  tsMs: Date.now()
                })
              );
              const headers: Record<string, string> = {
                'content-type': 'application/json; charset=utf-8',
                'x-chaospulse-fault': `http-${status}`
              };
              if (status === 503 && (entry.chaos.retryAfterSec ?? 0) > 0) {
                headers['retry-after'] = String(entry.chaos.retryAfterSec);
              }
              return { statusCode: status, headers, body };
            }

            if (entry.chaos.malformedJsonRate > 0 && entry.rng() < entry.chaos.malformedJsonRate) {
              entry.injectedFaults += 1;
              entry.injectedMalformed += 1;
              return {
                statusCode: 200,
                headers: {
                  'content-type': 'application/json; charset=utf-8',
                  'x-chaospulse-fault': 'malformed-json'
                },
                body: Buffer.from('{"status":"ok","items":[{"id":"corrupt_')
              };
            }
          }

          const timeoutController = new AbortController();
          const timeoutTimer = setTimeout(
            () => timeoutController.abort(),
            entry.chaos.upstreamTimeoutMs
          );
          const onParentAbort = () => timeoutController.abort();
          pipelineSignal.addEventListener('abort', onParentAbort, { once: true });

          try {
            const upstreamResp = await fetch(upstreamUrl.toString(), {
              method,
              headers: forwardHeaders,
              body: requestBody ? new Uint8Array(requestBody) : undefined,
              signal: timeoutController.signal,
              redirect: 'manual'
            });
            const arrayBuf = await upstreamResp.arrayBuffer();
            const bodyBuf = Buffer.from(arrayBuf);
            if (bodyBuf.length > config.limits.maxBodyBytes) {
              throw new Error(`Upstream response exceeded maxBodyBytes (${config.limits.maxBodyBytes})`);
            }
            const respHeaders: Record<string, string> = {};
            upstreamResp.headers.forEach((val, key) => {
              if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
                respHeaders[key.toLowerCase()] = val;
              }
            });
            return {
              statusCode: upstreamResp.status,
              headers: respHeaders,
              body: bodyBuf
            };
          } finally {
            clearTimeout(timeoutTimer);
            pipelineSignal.removeEventListener('abort', onParentAbort);
          }
        }
      );

      if (pipelineResp.timedOut) {
        entry.upstreamTimeouts += 1;
      }

      if (res.destroyed || res.headersSent) return;

      const outBody = pipelineResp.payload.body;
      entry.upstreamBytesOut += outBody.length;

      const outHeaders: Record<string, string> = {
        ...pipelineResp.payload.headers,
        'content-length': String(outBody.length),
        'x-chaospulse-cache': pipelineResp.cacheStatus,
        'x-chaospulse-circuit': pipelineResp.circuitState,
        'x-chaospulse-attempts': String(pipelineResp.attempts),
        'x-chaospulse-run-id': runId
      };
      res.writeHead(pipelineResp.payload.statusCode, outHeaders);
      res.end(outBody);
    } catch (err) {
      logger.warn('Chaos proxy request error', {
        runId,
        error: err instanceof Error ? err.message : String(err)
      });
      if (!res.destroyed && !res.headersSent) {
        const body = Buffer.from(
          JSON.stringify({
            error: 'PROXY_INTERNAL_ERROR',
            message: err instanceof Error ? err.message : String(err)
          })
        );
        res.writeHead(502, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(body.length)
        });
        res.end(body);
      }
    }
  }
}
