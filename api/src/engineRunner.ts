import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { config } from './config';
import { logger } from './logger';
import { createMulberry32 } from './resilience/retryPolicy';

export type LoadProfile = 'constant' | 'ramp' | 'spike' | 'step';

export interface StepStage {
  atSec: number;
  rps: number;
}

export interface EngineScheduleConfig {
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
  timeoutMs?: number;
  connectTimeoutMs?: number;
  gracePeriodMs?: number;
  expectJson?: boolean;
  seed?: number | null;
  arrivalJitterRatio?: number;
}

export interface EngineTick {
  type: 'tick';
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
  max: number;
  mean: number;
}

export interface EngineSummary {
  type: 'summary';
  runId: string;
  exitReason: 'completed' | 'stopped' | 'error';
  totalSent: number;
  totalOk: number;
  totalErr5xx: number;
  totalTimeouts: number;
  totalConnResets: number;
  totalBadJson: number;
  totalDroppedSaturation: number;
  overallP50: number;
  overallP95: number;
  overallP99: number;
  overallP999: number;
  maxObservedMs: number;
  durationSec: number;
  achievedRps: number;
}

export interface EngineRunHandlers {
  onTick: (tick: EngineTick) => void;
  onError?: (code: string, message: string) => void;
  onComplete: (summary: EngineSummary) => void;
}

export interface EngineLaunchHandle {
  engineMode: 'cpp' | 'node-fallback';
  stop: () => void;
  done: Promise<EngineSummary>;
}

/** Minimal O(1) bounded histogram used solely in the Node.js fallback runner. */
class BoundedLatencyHistogram {
  private readonly samples: number[] = [];
  private count = 0;
  private sum = 0;
  private maxVal = 0;
  private readonly maxReservoir = 16_384;

  record(ms: number): void {
    const v = Number.isFinite(ms) && ms >= 0 ? ms : 0;
    this.count += 1;
    this.sum += v;
    if (v > this.maxVal) this.maxVal = v;
    if (this.samples.length < this.maxReservoir) {
      this.samples.push(v);
    } else {
      // Deterministic stride replacement keeps bounded memory under high load
      this.samples[this.count % this.maxReservoir] = v;
    }
  }

  percentile(q: number): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
    const lo = Math.floor(idx);
    const hi = Math.min(sorted.length - 1, lo + 1);
    const frac = idx - lo;
    return Number((sorted[lo] + frac * (sorted[hi] - sorted[lo])).toFixed(2));
  }

  mean(): number {
    return this.count > 0 ? Number((this.sum / this.count).toFixed(2)) : 0;
  }

  max(): number {
    return Number(this.maxVal.toFixed(2));
  }

  mergeFrom(other: BoundedLatencyHistogram): void {
    for (const s of other.samples) {
      this.record(s);
    }
  }

  reset(): void {
    this.samples.length = 0;
    this.count = 0;
    this.sum = 0;
    this.maxVal = 0;
  }
}

function rpsAt(cfg: EngineScheduleConfig, tSec: number): number {
  const t = Math.max(0, Math.min(cfg.durationSec, tSec));
  switch (cfg.profile) {
    case 'constant':
      return cfg.targetRps;
    case 'ramp': {
      const start = cfg.startRps ?? cfg.targetRps;
      const end = cfg.endRps ?? cfg.targetRps;
      return start + (end - start) * (t / Math.max(0.1, cfg.durationSec));
    }
    case 'spike': {
      const base = cfg.baselineRps ?? cfg.targetRps;
      const peak = cfg.spikeRps ?? cfg.targetRps * 3;
      const s0 = cfg.spikeStartSec ?? cfg.durationSec * 0.35;
      const s1 = s0 + (cfg.spikeDurationSec ?? cfg.durationSec * 0.25);
      return t >= s0 && t < s1 ? peak : base;
    }
    case 'step': {
      const stages = [...(cfg.steps ?? [])].sort((a, b) => a.atSec - b.atSec);
      let active = stages.length > 0 && stages[0].atSec <= 0 ? stages[0].rps : cfg.targetRps;
      for (const s of stages) {
        if (t >= s.atSec) active = s.rps;
      }
      return active;
    }
  }
}

function buildScheduleOffsets(cfg: EngineScheduleConfig): number[] {
  const dt = 0.01; // 10ms integration grid
  const rng =
    cfg.seed !== null && cfg.seed !== undefined
      ? createMulberry32((cfg.seed ^ 0x517cc1b7) >>> 0)
      : Math.random;
  const jitterRatio = Math.max(0, Math.min(0.45, cfg.arrivalJitterRatio ?? 0));

  const offsets: number[] = [];
  let acc = 0.5; // midpoint sampling matching C++ scheduler
  for (let t = 0; t < cfg.durationSec; t += dt) {
    const rate = Math.max(0, rpsAt(cfg, t + dt * 0.5));
    acc += rate * dt;
    while (acc >= 1) {
      acc -= 1;
      let offset = t + dt * 0.5;
      if (jitterRatio > 0 && rate > 0) {
        const delta = (rng() * 2 - 1) * (jitterRatio / rate);
        offset = Math.max(offsets[offsets.length - 1] ?? 0, Math.min(cfg.durationSec, offset + delta));
      }
      offsets.push(offset);
    }
  }
  return offsets;
}

export function isCppEngineAvailable(): boolean {
  try {
    fs.accessSync(config.engineBinaryPath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class EngineRunner {
  private readonly active = new Map<string, EngineLaunchHandle>();

  startRun(params: {
    runId: string;
    targetUrl: string;
    method: string;
    headers?: Record<string, string>;
    body?: string | null;
    schedule: EngineScheduleConfig;
    handlers: EngineRunHandlers;
  }): EngineLaunchHandle {
    const useCpp = isCppEngineAvailable();
    const handle = useCpp
      ? this.spawnCppEngine(params)
      : config.allowNodeEngineFallback
        ? this.runNodeFallbackEngine(params)
        : this.failMissingEngine(params.runId, params.handlers);

    this.active.set(params.runId, handle);
    handle.done.finally(() => {
      this.active.delete(params.runId);
    });
    return handle;
  }

  stopRun(runId: string): boolean {
    const handle = this.active.get(runId);
    if (!handle) return false;
    handle.stop();
    return true;
  }

  private failMissingEngine(runId: string, handlers: EngineRunHandlers): EngineLaunchHandle {
    const summary: EngineSummary = {
      type: 'summary',
      runId,
      exitReason: 'error',
      totalSent: 0,
      totalOk: 0,
      totalErr5xx: 0,
      totalTimeouts: 0,
      totalConnResets: 0,
      totalBadJson: 0,
      totalDroppedSaturation: 0,
      overallP50: 0,
      overallP95: 0,
      overallP99: 0,
      overallP999: 0,
      maxObservedMs: 0,
      durationSec: 0,
      achievedRps: 0
    };
    handlers.onError?.('ENGINE_BINARY_MISSING', `C++ engine binary not found at ${config.engineBinaryPath}`);
    handlers.onComplete(summary);
    return {
      engineMode: 'cpp',
      stop: () => {},
      done: Promise.resolve(summary)
    };
  }

  private spawnCppEngine(params: {
    runId: string;
    targetUrl: string;
    method: string;
    headers?: Record<string, string>;
    body?: string | null;
    schedule: EngineScheduleConfig;
    handlers: EngineRunHandlers;
  }): EngineLaunchHandle {
    const payload = {
      runId: params.runId,
      url: params.targetUrl,
      method: params.method,
      headers: params.headers ?? {},
      body: params.body ?? '',
      profile: params.schedule.profile,
      durationSec: params.schedule.durationSec,
      targetRps: params.schedule.targetRps,
      startRps: params.schedule.startRps,
      endRps: params.schedule.endRps,
      baselineRps: params.schedule.baselineRps,
      spikeRps: params.schedule.spikeRps,
      spikeStartSec: params.schedule.spikeStartSec,
      spikeDurationSec: params.schedule.spikeDurationSec,
      steps: params.schedule.steps,
      concurrency: params.schedule.concurrency,
      timeoutMs: params.schedule.timeoutMs ?? 8000,
      connectTimeoutMs: params.schedule.connectTimeoutMs ?? 3000,
      gracePeriodMs: params.schedule.gracePeriodMs ?? 5000,
      expectJson: params.schedule.expectJson ?? true,
      seed: params.schedule.seed ?? undefined,
      arrivalJitterRatio: params.schedule.arrivalJitterRatio ?? 0
    };

    const child: ChildProcess = spawn(config.engineBinaryPath, ['--config', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    });

    let resolvedSummary: EngineSummary | null = null;
    const rl = readline.createInterface({ input: child.stdout! });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as { type?: string };
        if (msg.type === 'tick') {
          params.handlers.onTick(msg as EngineTick);
        } else if (msg.type === 'summary') {
          resolvedSummary = msg as EngineSummary;
        } else if (msg.type === 'error') {
          const e = msg as { code?: string; message?: string };
          params.handlers.onError?.(e.code ?? 'ENGINE_ERROR', e.message ?? 'Unknown engine error');
        }
      } catch {
        logger.warn('Failed to parse engine NDJSON line', { runId: params.runId, line: trimmed.slice(0, 200) });
      }
    });

    child.stderr?.on('data', (chunk) => {
      logger.warn('C++ engine stderr', { runId: params.runId, text: String(chunk).trim() });
    });

    child.stdin?.write(JSON.stringify(payload));
    child.stdin?.end();

    const done = new Promise<EngineSummary>((resolve) => {
      child.on('close', (code) => {
        rl.close();
        const finalSummary: EngineSummary = resolvedSummary ?? {
          type: 'summary',
          runId: params.runId,
          exitReason: code === 0 ? 'completed' : 'error',
          totalSent: 0,
          totalOk: 0,
          totalErr5xx: 0,
          totalTimeouts: 0,
          totalConnResets: 0,
          totalBadJson: 0,
          totalDroppedSaturation: 0,
          overallP50: 0,
          overallP95: 0,
          overallP99: 0,
          overallP999: 0,
          maxObservedMs: 0,
          durationSec: params.schedule.durationSec,
          achievedRps: 0
        };
        params.handlers.onComplete(finalSummary);
        resolve(finalSummary);
      });
    });

    return {
      engineMode: 'cpp',
      stop: () => {
        if (!child.killed) {
          child.kill('SIGTERM');
        }
      },
      done
    };
  }

  private runNodeFallbackEngine(params: {
    runId: string;
    targetUrl: string;
    method: string;
    headers?: Record<string, string>;
    body?: string | null;
    schedule: EngineScheduleConfig;
    handlers: EngineRunHandlers;
  }): EngineLaunchHandle {
    logger.info('Running real HTTP load via Node.js fallback engine (C++ binary unavailable)', {
      runId: params.runId,
      targetUrl: params.targetUrl
    });

    let stopped = false;
    const urlObj = new URL(params.targetUrl);
    const isHttps = urlObj.protocol === 'https:';
    const agent = isHttps
      ? new https.Agent({ keepAlive: true, maxSockets: params.schedule.concurrency })
      : new http.Agent({ keepAlive: true, maxSockets: params.schedule.concurrency });

    const offsets = buildScheduleOffsets(params.schedule);
    const reqTimeoutMs = params.schedule.timeoutMs ?? 8000;
    const expectJson = params.schedule.expectJson ?? true;
    const method = (params.method || 'GET').toUpperCase();
    const reqBody = params.body && method !== 'GET' && method !== 'HEAD' ? Buffer.from(params.body) : null;

    let inFlight = 0;
    let seq = 0;
    const startMs = Date.now();
    const overallLat = new BoundedLatencyHistogram();

    const winLat = new BoundedLatencyHistogram();
    const winLag = new BoundedLatencyHistogram();
    const win = {
      sent: 0,
      droppedSaturation: 0,
      ok: 0,
      err4xx: 0,
      err429: 0,
      err5xx: 0,
      timeouts: 0,
      connResets: 0,
      badJson: 0
    };
    const total = {
      sent: 0,
      droppedSaturation: 0,
      ok: 0,
      err5xx: 0,
      timeouts: 0,
      connResets: 0,
      badJson: 0
    };

    const flushTick = (elapsedSec: number) => {
      seq += 1;
      const tick: EngineTick = {
        type: 'tick',
        seq,
        tsMs: Date.now(),
        elapsedSec: Math.max(1, Math.round(elapsedSec)),
        scheduledRps: Math.round(rpsAt(params.schedule, elapsedSec)),
        sent: win.sent,
        droppedSaturation: win.droppedSaturation,
        ok: win.ok,
        err4xx: win.err4xx,
        err429: win.err429,
        err5xx: win.err5xx,
        timeouts: win.timeouts,
        connResets: win.connResets,
        badJson: win.badJson,
        inFlight,
        queueLagMsP95: winLag.percentile(0.95),
        p50: winLat.percentile(0.50),
        p95: winLat.percentile(0.95),
        p99: winLat.percentile(0.99),
        p999: winLat.percentile(0.999),
        max: winLat.max(),
        mean: winLat.mean()
      };
      overallLat.mergeFrom(winLat);
      winLat.reset();
      winLag.reset();
      win.sent = 0;
      win.droppedSaturation = 0;
      win.ok = 0;
      win.err4xx = 0;
      win.err429 = 0;
      win.err5xx = 0;
      win.timeouts = 0;
      win.connResets = 0;
      win.badJson = 0;
      params.handlers.onTick(tick);
    };

    const executeOne = (scheduledMs: number): Promise<void> => {
      const actualStart = Date.now();
      winLag.record(Math.max(0, actualStart - scheduledMs));
      inFlight += 1;
      win.sent += 1;
      total.sent += 1;

      return new Promise((resolve) => {
        let finished = false;
        const done = (kind: keyof typeof win) => {
          if (finished) return;
          finished = true;
          win[kind] += 1;
          if (kind === 'ok' || kind === 'err5xx' || kind === 'timeouts' || kind === 'connResets' || kind === 'badJson') {
            total[kind] += 1;
          }
          winLat.record(Date.now() - actualStart);
          inFlight -= 1;
          resolve();
        };

        const transport = isHttps ? https : http;
        const req = transport.request(
          urlObj,
          {
            method,
            agent,
            timeout: reqTimeoutMs,
            headers: {
              'User-Agent': 'ChaosPulse-Engine/1.0-node-fallback',
              'X-ChaosPulse-Run-Id': params.runId,
              ...(params.headers ?? {}),
              ...(reqBody ? { 'Content-Length': String(reqBody.length) } : {})
            }
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const chunks: Buffer[] = [];
            let size = 0;
            let overflowed = false;
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > config.limits.maxBodyBytes) {
                overflowed = true;
                req.destroy();
                return;
              }
              chunks.push(chunk);
            });
            res.on('end', () => {
              if (overflowed) {
                done('badJson');
                return;
              }
              const cl = res.headers['content-length'];
              if (method !== 'HEAD' && cl && Number(cl) !== size) {
                done('badJson');
                return;
              }
              if (status === 429) {
                done('err429');
              } else if (status >= 500) {
                done('err5xx');
              } else if (status >= 400) {
                done('err4xx');
              } else if (status >= 200 && status < 300) {
                if (expectJson && method !== 'HEAD' && status !== 204) {
                  try {
                    JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    done('ok');
                  } catch {
                    done('badJson');
                  }
                } else {
                  done('ok');
                }
              } else {
                done('err4xx');
              }
            });
            res.on('aborted', () => done('badJson'));
            res.on('error', () => done('connResets'));
          }
        );

        req.on('timeout', () => {
          req.destroy();
          done('timeouts');
        });
        req.on('error', () => done('connResets'));
        if (reqBody) req.write(reqBody);
        req.end();
      });
    };

    const donePromise = new Promise<EngineSummary>((resolve) => {
      const activeRequests = new Set<Promise<void>>();
      let nextIdx = 0;
      let nextTickMs = startMs + 1000;

      const dispatchTimer = setInterval(() => {
        const now = Date.now();
        if (now >= nextTickMs) {
          flushTick((now - startMs) / 1000);
          nextTickMs += 1000;
        }

        if (stopped) {
          clearInterval(dispatchTimer);
          void finalize();
          return;
        }

        while (nextIdx < offsets.length) {
          const scheduledMs = startMs + offsets[nextIdx] * 1000;
          if (scheduledMs > now) break;
          nextIdx += 1;
          if (inFlight >= params.schedule.concurrency) {
            win.droppedSaturation += 1;
            total.droppedSaturation += 1;
          } else {
            const p = executeOne(scheduledMs);
            activeRequests.add(p);
            void p.finally(() => activeRequests.delete(p));
          }
        }

        if (nextIdx >= offsets.length && now - startMs >= params.schedule.durationSec * 1000) {
          clearInterval(dispatchTimer);
          void finalize();
        }
      }, 15);

      const finalize = async () => {
        const graceMs = Math.min(params.schedule.gracePeriodMs ?? 5000, 10_000);
        await Promise.race([
          Promise.allSettled([...activeRequests]),
          new Promise((r) => setTimeout(r, graceMs))
        ]);
        agent.destroy();

        const elapsedSec = Math.max(0.1, (Date.now() - startMs) / 1000);
        if (win.sent > 0 || win.droppedSaturation > 0 || seq === 0) {
          flushTick(elapsedSec);
        }

        const summary: EngineSummary = {
          type: 'summary',
          runId: params.runId,
          exitReason: stopped ? 'stopped' : 'completed',
          totalSent: total.sent,
          totalOk: total.ok,
          totalErr5xx: total.err5xx,
          totalTimeouts: total.timeouts,
          totalConnResets: total.connResets,
          totalBadJson: total.badJson,
          totalDroppedSaturation: total.droppedSaturation,
          overallP50: overallLat.percentile(0.50),
          overallP95: overallLat.percentile(0.95),
          overallP99: overallLat.percentile(0.99),
          overallP999: overallLat.percentile(0.999),
          maxObservedMs: overallLat.max(),
          durationSec: Number(elapsedSec.toFixed(3)),
          achievedRps: Number((total.sent / elapsedSec).toFixed(2))
        };
        params.handlers.onComplete(summary);
        resolve(summary);
      };
    });

    return {
      engineMode: 'node-fallback',
      stop: () => {
        stopped = true;
      },
      done: donePromise
    };
  }
}
