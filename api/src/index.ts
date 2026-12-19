import crypto from 'node:crypto';
import http from 'node:http';
import cors from 'cors';
import express, { Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { ChaosProxyManager, DEFAULT_CHAOS_CONFIG, validateUpstreamTargetUrl } from './chaosProxy';
import { config } from './config';
import { ChaosPulseDb, RunRecord } from './db';
import { EngineRunner, EngineScheduleConfig, isCppEngineAvailable } from './engineRunner';
import { logger, setLogLevel } from './logger';
import { analyzeRun, computeAbDeltas } from './metrics/analytics';
import {
  DiagnosticReportJson,
  generateAbComparisonReport,
  generateRunReport,
  telemetryToCsv
} from './metrics/reportGenerator';

setLogLevel(config.logLevel);

const db = new ChaosPulseDb(config.dbPath);
const engineRunner = new EngineRunner();

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(event: string, payload: unknown): void {
  const message = JSON.stringify({ event, payload, tsMs: Date.now() });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
}

const proxyManager = new ChaosProxyManager((circuitEvent) => {
  const saved = db.insertCircuitEvent(circuitEvent);
  broadcast('run:circuit', saved);
});

app.use(cors({ origin: config.corsOrigin }));
// Keep raw body available for proxy forwarding while parsing JSON on /api/* routes
app.use('/api', express.json({ limit: '1mb' }));
app.use('/proxy', express.raw({ type: '*/*', limit: '1mb' }), proxyManager.router);

// ── Zod Request Schemas ──────────────────────────────────────────────────────

const CreateTargetSchema = z.object({
  name: z.string().min(1).max(120),
  baseUrl: z.string().url(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']).default('GET'),
  defaultHeaders: z.record(z.string()).default({}),
  defaultBody: z.string().nullable().default(null),
  expectJson: z.boolean().default(true)
});

const ScheduleSchema = z.object({
  profile: z.enum(['constant', 'ramp', 'spike', 'step']).default('spike'),
  durationSec: z.number().min(1).max(config.limits.maxDurationSec).default(20),
  targetRps: z.number().min(1).max(config.limits.maxTargetRps).default(40),
  startRps: z.number().min(0).max(config.limits.maxTargetRps).optional(),
  endRps: z.number().min(0).max(config.limits.maxTargetRps).optional(),
  baselineRps: z.number().min(1).max(config.limits.maxTargetRps).optional(),
  spikeRps: z.number().min(1).max(config.limits.maxTargetRps).optional(),
  spikeStartSec: z.number().min(0).max(config.limits.maxDurationSec).optional(),
  spikeDurationSec: z.number().min(0.5).max(config.limits.maxDurationSec).optional(),
  steps: z.array(z.object({ atSec: z.number().min(0), rps: z.number().min(0).max(config.limits.maxTargetRps) })).optional(),
  concurrency: z.number().int().min(1).max(config.limits.maxConcurrency).default(25),
  timeoutMs: z.number().int().min(100).max(30_000).default(5000),
  connectTimeoutMs: z.number().int().min(100).max(15_000).default(3000),
  gracePeriodMs: z.number().int().min(500).max(15_000).default(4000),
  expectJson: z.boolean().default(true),
  arrivalJitterRatio: z.number().min(0).max(0.45).default(0)
});

const ChaosSchema = z.object({
  connectionResetRate: z.number().min(0).max(1).default(0),
  latencyMs: z.number().min(0).max(10_000).default(0),
  jitterMs: z.number().min(0).max(5_000).default(0),
  error5xxRate: z.number().min(0).max(1).default(0),
  malformedJsonRate: z.number().min(0).max(1).default(0),
  upstreamTimeoutMs: z.number().int().min(100).max(30_000).default(5000),
  retryAfterSec: z.number().min(0).max(30).default(1)
});

const ResilienceSchema = z.object({
  requestTimeoutBudgetMs: z.number().int().min(100).max(30_000).default(6000),
  circuitBreaker: z
    .object({
      enabled: z.boolean().default(false),
      windowMs: z.number().int().min(1000).max(60_000).default(10_000),
      bucketMs: z.number().int().min(100).max(10_000).default(1000),
      minRequests: z.number().int().min(1).max(500).default(8),
      failureThreshold: z.number().min(0.05).max(1).default(0.4),
      consecutiveThreshold: z.number().int().min(1).max(100).default(4),
      resetTimeoutMs: z.number().int().min(500).max(60_000).default(4000),
      halfOpenMaxProbes: z.number().int().min(1).max(20).default(2),
      halfOpenSuccessThreshold: z.number().int().min(1).max(20).default(2)
    })
    .default({}),
  retryPolicy: z
    .object({
      enabled: z.boolean().default(false),
      maxRetries: z.number().int().min(0).max(5).default(2),
      baseDelayMs: z.number().int().min(5).max(5000).default(50),
      maxDelayMs: z.number().int().min(10).max(15_000).default(1000),
      maxRetryAfterMs: z.number().int().min(0).max(15_000).default(3000)
    })
    .default({}),
  cacheLayer: z
    .object({
      enabled: z.boolean().default(false),
      maxEntries: z.number().int().min(1).max(10_000).default(500),
      ttlMs: z.number().int().min(0).max(300_000).default(8000),
      staleWhileRevalidateMs: z.number().int().min(0).max(300_000).default(12_000),
      maxStaleAgeMs: z.number().int().min(0).max(600_000).default(60_000),
      allowStaleOnOpen: z.boolean().default(true),
      varyHeaders: z.array(z.string()).default([])
    })
    .default({})
});

const CreateRunSchema = z.object({
  targetId: z.string().min(1),
  label: z.string().min(1).max(120).optional(),
  mode: z.enum(['baseline', 'hardened', 'custom']).default('custom'),
  seed: z.number().int().nonnegative().nullable().optional(),
  schedule: ScheduleSchema,
  chaos: ChaosSchema.default({}),
  resilience: ResilienceSchema.default({})
});

const AbSpikeSchema = z.object({
  targetId: z.string().min(1),
  seed: z.number().int().nonnegative().optional(),
  labelPrefix: z.string().min(1).max(80).default('A/B Spike'),
  schedule: ScheduleSchema.optional(),
  chaos: ChaosSchema.optional(),
  hardenedResilience: ResilienceSchema.optional()
});

// ── Run Execution Helper ─────────────────────────────────────────────────────

async function launchRunExecution(params: {
  targetId: string;
  label: string;
  mode: 'baseline' | 'hardened' | 'custom';
  seed: number | null;
  schedule: EngineScheduleConfig;
  chaos: z.infer<typeof ChaosSchema>;
  resilience: z.infer<typeof ResilienceSchema>;
}): Promise<{ run: RunRecord; done: Promise<RunRecord> }> {
  const target = db.getTarget(params.targetId);
  if (!target) {
    throw Object.assign(new Error(`Target '${params.targetId}' not found`), { statusCode: 404 });
  }

  const check = await validateUpstreamTargetUrl(target.baseUrl);
  if (!check.ok) {
    throw Object.assign(new Error(check.message), { statusCode: 400, code: check.code });
  }

  const runId = `run_${crypto.randomUUID().slice(0, 8)}`;
  const engineMode = isCppEngineAvailable() ? 'cpp' : 'node-fallback';

  const run = db.createRun({
    id: runId,
    targetId: target.id,
    label: params.label,
    mode: params.mode,
    status: 'queued',
    engineMode,
    seed: params.seed,
    scheduleConfig: params.schedule as unknown as Record<string, unknown>,
    chaosConfig: params.chaos as unknown as Record<string, unknown>,
    resilienceConfig: params.resilience as unknown as Record<string, unknown>
  });

  proxyManager.registerRun({
    runId,
    upstreamBaseUrl: target.baseUrl,
    chaos: { ...DEFAULT_CHAOS_CONFIG, ...params.chaos },
    resilience: params.resilience,
    seed: params.seed
  });

  const proxyTargetUrl = `${config.publicBaseUrl.replace(/\/+$/, '')}/proxy/${runId}`;

  const done = new Promise<RunRecord>((resolve) => {
    const handle = engineRunner.startRun({
      runId,
      targetUrl: proxyTargetUrl,
      method: target.method,
      headers: target.defaultHeaders,
      body: target.defaultBody,
      schedule: { ...params.schedule, seed: params.seed, expectJson: target.expectJson },
      handlers: {
        onTick: (tick) => {
          const proxyDelta = proxyManager.consumeWindowSnapshot(runId);
          const point = db.insertTelemetryPoint({
            runId,
            seq: tick.seq,
            tsMs: tick.tsMs,
            elapsedSec: tick.elapsedSec,
            scheduledRps: tick.scheduledRps,
            sent: tick.sent,
            droppedSaturation: tick.droppedSaturation,
            ok: tick.ok,
            err4xx: tick.err4xx,
            err429: tick.err429,
            err5xx: tick.err5xx,
            timeouts: tick.timeouts,
            connResets: tick.connResets,
            badJson: tick.badJson,
            inFlight: tick.inFlight,
            queueLagMsP95: tick.queueLagMsP95,
            p50: tick.p50,
            p95: tick.p95,
            p99: tick.p99,
            p999: tick.p999,
            maxMs: tick.max,
            meanMs: tick.mean,
            proxyRequests: proxyDelta.proxyRequests,
            injectedFaults: proxyDelta.injectedFaults,
            cacheHits: proxyDelta.cacheHits,
            cacheMisses: proxyDelta.cacheMisses,
            cacheStaleFallback: proxyDelta.cacheStaleFallback,
            retryAttempts: proxyDelta.retryAttempts,
            retryAmplification: proxyDelta.retryAmplification,
            breakerState: proxyDelta.breakerState,
            upstreamBytesIn: proxyDelta.upstreamBytesIn,
            upstreamBytesOut: proxyDelta.upstreamBytesOut
          });
          broadcast('run:tick', point);
        },
        onError: (code, message) => {
          logger.error('Run engine error', { runId, code, message });
        },
        onComplete: (summary) => {
          const telemetry = db.getTelemetry(runId);
          const circuitEvents = db.getCircuitEvents(runId);
          const analytics = analyzeRun(telemetry, params.schedule);
          const currentRun = db.getRun(runId) ?? run;
          const report = generateRunReport(currentRun, analytics, circuitEvents);

          const finalStatus: RunRecord['status'] =
            summary.exitReason === 'error'
              ? 'error'
              : summary.exitReason === 'stopped'
                ? 'stopped'
                : 'completed';

          db.updateRunCompleted(
            runId,
            finalStatus,
            summary.exitReason,
            { ...summary, analytics },
            report.json as unknown as Record<string, unknown>,
            finalStatus === 'error' ? 'Engine exited with error' : null
          );
          proxyManager.unregisterRun(runId);

          const updated = db.getRun(runId)!;
          broadcast('run:completed', { run: updated, analytics });
          resolve(updated);
        }
      }
    });

    db.updateRunStarted(runId, handle.engineMode);
    const started = db.getRun(runId)!;
    broadcast('run:started', started);
  });

  return { run: db.getRun(runId)!, done };
}

// ── REST Routes ──────────────────────────────────────────────────────────────

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'chaospulse-api',
    engineMode: isCppEngineAvailable() ? 'cpp' : 'node-fallback',
    uptimeSec: Math.round(process.uptime()),
    wsClients: wss.clients.size
  });
});

app.get('/api/targets', (_req: Request, res: Response) => {
  res.json({ targets: db.listTargets() });
});

app.post('/api/targets', async (req: Request, res: Response) => {
  const parsed = CreateTargetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  const guard = await validateUpstreamTargetUrl(parsed.data.baseUrl);
  if (!guard.ok) {
    res.status(400).json({ error: guard.code, message: guard.message });
    return;
  }
  const target = db.createTarget({
    id: `tgt_${crypto.randomUUID().slice(0, 8)}`,
    ...parsed.data
  });
  res.status(201).json({ target });
});

app.delete('/api/targets/:id', (req: Request, res: Response) => {
  const deleted = db.deleteTarget(req.params.id);
  if (!deleted) {
    res.status(404).json({ error: 'TARGET_NOT_FOUND' });
    return;
  }
  res.json({ ok: true });
});

app.get('/api/runs', (req: Request, res: Response) => {
  const runs = db.listRuns({
    targetId: typeof req.query.targetId === 'string' ? req.query.targetId : undefined,
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    limit: req.query.limit ? Number(req.query.limit) : 50
  });
  res.json({ runs });
});

app.get('/api/runs/:id', (req: Request, res: Response) => {
  const run = db.getRun(req.params.id);
  if (!run) {
    res.status(404).json({ error: 'RUN_NOT_FOUND' });
    return;
  }
  const telemetry = db.getTelemetry(run.id);
  const circuitEvents = db.getCircuitEvents(run.id);
  const analytics = analyzeRun(telemetry, run.scheduleConfig as unknown as EngineScheduleConfig);
  res.json({ run, telemetry, circuitEvents, analytics });
});

app.post('/api/runs', async (req: Request, res: Response) => {
  const parsed = CreateRunSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }
  try {
    const seed = parsed.data.seed === undefined ? 42 : parsed.data.seed;
    const { run } = await launchRunExecution({
      targetId: parsed.data.targetId,
      label: parsed.data.label ?? `${parsed.data.mode} ${parsed.data.schedule.profile} run`,
      mode: parsed.data.mode,
      seed,
      schedule: parsed.data.schedule,
      chaos: parsed.data.chaos,
      resilience: parsed.data.resilience
    });
    res.status(201).json({ run });
  } catch (err) {
    const e = err as Error & { statusCode?: number; code?: string };
    res.status(e.statusCode ?? 500).json({ error: e.code ?? 'RUN_LAUNCH_FAILED', message: e.message });
  }
});

app.post('/api/runs/:id/stop', (req: Request, res: Response) => {
  const stopped = engineRunner.stopRun(req.params.id);
  if (!stopped) {
    res.status(404).json({ error: 'ACTIVE_RUN_NOT_FOUND' });
    return;
  }
  res.json({ ok: true, runId: req.params.id });
});

app.delete('/api/runs/:id', (req: Request, res: Response) => {
  engineRunner.stopRun(req.params.id);
  proxyManager.unregisterRun(req.params.id);
  const ok = db.deleteRun(req.params.id);
  if (!ok) {
    res.status(404).json({ error: 'RUN_NOT_FOUND' });
    return;
  }
  res.json({ ok: true });
});

app.get('/api/runs/:id/telemetry', (req: Request, res: Response) => {
  const run = db.getRun(req.params.id);
  if (!run) {
    res.status(404).json({ error: 'RUN_NOT_FOUND' });
    return;
  }
  const telemetry = db.getTelemetry(run.id);
  if (req.query.format === 'csv') {
    res.type('text/csv').send(telemetryToCsv(telemetry));
    return;
  }
  res.json({ telemetry });
});

app.get('/api/runs/:id/circuit-events', (req: Request, res: Response) => {
  const run = db.getRun(req.params.id);
  if (!run) {
    res.status(404).json({ error: 'RUN_NOT_FOUND' });
    return;
  }
  res.json({ circuitEvents: db.getCircuitEvents(run.id) });
});

app.get('/api/runs/:id/report', (req: Request, res: Response) => {
  const run = db.getRun(req.params.id);
  if (!run) {
    res.status(404).json({ error: 'RUN_NOT_FOUND' });
    return;
  }
  const telemetry = db.getTelemetry(run.id);
  const circuitEvents = db.getCircuitEvents(run.id);
  const analytics = analyzeRun(telemetry, run.scheduleConfig as unknown as EngineScheduleConfig);
  const report = generateRunReport(run, analytics, circuitEvents);

  if (req.query.format === 'markdown') {
    res.type('text/markdown').send(report.markdown);
    return;
  }
  if (req.query.format === 'csv') {
    res.type('text/csv').send(telemetryToCsv(telemetry));
    return;
  }
  res.json({ report: report.json, markdown: report.markdown, analytics });
});

// ── 1-Click A/B Spike Runner ─────────────────────────────────────────────────

app.post('/api/comparisons/ab', async (req: Request, res: Response) => {
  const parsed = AbSpikeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.flatten() });
    return;
  }

  const target = db.getTarget(parsed.data.targetId);
  if (!target) {
    res.status(404).json({ error: 'TARGET_NOT_FOUND' });
    return;
  }

  const seed = parsed.data.seed ?? 20261219;
  const schedule = parsed.data.schedule ?? {
    profile: 'spike' as const,
    durationSec: 18,
    targetRps: 30,
    baselineRps: 20,
    spikeRps: 90,
    spikeStartSec: 5,
    spikeDurationSec: 5,
    concurrency: 35,
    timeoutMs: 3000,
    connectTimeoutMs: 2000,
    gracePeriodMs: 3000,
    expectJson: target.expectJson,
    arrivalJitterRatio: 0.05
  };

  const chaos = parsed.data.chaos ?? {
    connectionResetRate: 0.02,
    latencyMs: 20,
    jitterMs: 15,
    error5xxRate: 0.18,
    malformedJsonRate: 0.02,
    upstreamTimeoutMs: 2500,
    retryAfterSec: 1
  };

  const baselineResilience = ResilienceSchema.parse({
    requestTimeoutBudgetMs: 4000,
    circuitBreaker: { enabled: false },
    retryPolicy: { enabled: false },
    cacheLayer: { enabled: false }
  });

  const hardenedResilience =
    parsed.data.hardenedResilience ??
    ResilienceSchema.parse({
      requestTimeoutBudgetMs: 4000,
      circuitBreaker: {
        enabled: true,
        windowMs: 8000,
        bucketMs: 1000,
        minRequests: 6,
        failureThreshold: 0.35,
        consecutiveThreshold: 4,
        resetTimeoutMs: 3000,
        halfOpenMaxProbes: 2,
        halfOpenSuccessThreshold: 2
      },
      retryPolicy: {
        enabled: true,
        maxRetries: 1,
        baseDelayMs: 40,
        maxDelayMs: 400,
        maxRetryAfterMs: 1500
      },
      cacheLayer: {
        enabled: true,
        maxEntries: 500,
        ttlMs: 8000,
        staleWhileRevalidateMs: 12000,
        maxStaleAgeMs: 60000,
        allowStaleOnOpen: true,
        varyHeaders: []
      }
    });

  try {
    const baselineLaunch = await launchRunExecution({
      targetId: target.id,
      label: `${parsed.data.labelPrefix} — Baseline`,
      mode: 'baseline',
      seed,
      schedule,
      chaos,
      resilience: baselineResilience
    });

    const comparisonId = `cmp_${crypto.randomUUID().slice(0, 8)}`;
    res.status(202).json({
      comparisonId,
      status: 'running',
      phase: 'baseline',
      seed,
      baselineRun: baselineLaunch.run
    });

    // Execute baseline then hardened sequentially in the background with identical seed & schedule
    void (async () => {
      try {
        const baselineFinished = await baselineLaunch.done;
        const hardenedLaunch = await launchRunExecution({
          targetId: target.id,
          label: `${parsed.data.labelPrefix} — Hardened`,
          mode: 'hardened',
          seed,
          schedule,
          chaos,
          resilience: hardenedResilience
        });
        broadcast('comparison:updated', {
          comparisonId,
          status: 'running',
          phase: 'hardened',
          baselineRunId: baselineFinished.id,
          hardenedRunId: hardenedLaunch.run.id
        });

        const hardenedFinished = await hardenedLaunch.done;
        const bTel = db.getTelemetry(baselineFinished.id);
        const hTel = db.getTelemetry(hardenedFinished.id);
        const bAnalytics = analyzeRun(bTel, schedule);
        const hAnalytics = analyzeRun(hTel, schedule);
        const deltas = computeAbDeltas(
          bAnalytics,
          hAnalytics,
          baselineFinished.summary as { overallP50?: number; overallP95?: number; overallP99?: number } | null,
          hardenedFinished.summary as { overallP50?: number; overallP95?: number; overallP99?: number } | null
        );
        const report = generateAbComparisonReport(
          comparisonId,
          baselineFinished,
          hardenedFinished,
          bAnalytics,
          hAnalytics,
          deltas
        );

        const saved = db.createAbComparison({
          id: comparisonId,
          baselineRunId: baselineFinished.id,
          hardenedRunId: hardenedFinished.id,
          targetId: target.id,
          seed,
          deltas: deltas as unknown as Record<string, unknown>,
          report: report.json as unknown as Record<string, unknown>,
          reportMarkdown: report.markdown
        });

        broadcast('comparison:updated', {
          comparisonId,
          status: 'completed',
          comparison: saved
        });
      } catch (err) {
        logger.error('A/B comparison runner failed', {
          comparisonId,
          error: err instanceof Error ? err.message : String(err)
        });
        broadcast('comparison:updated', {
          comparisonId,
          status: 'error',
          error: err instanceof Error ? err.message : String(err)
        });
      }
    })();
  } catch (err) {
    const e = err as Error & { statusCode?: number; code?: string };
    res.status(e.statusCode ?? 500).json({ error: e.code ?? 'AB_LAUNCH_FAILED', message: e.message });
  }
});

app.get('/api/comparisons', (_req: Request, res: Response) => {
  res.json({ comparisons: db.listAbComparisons() });
});

app.get('/api/comparisons/:id', (req: Request, res: Response) => {
  const comparison = db.getAbComparison(req.params.id);
  if (!comparison) {
    res.status(404).json({ error: 'COMPARISON_NOT_FOUND' });
    return;
  }
  const baselineRun = db.getRun(comparison.baselineRunId);
  const hardenedRun = db.getRun(comparison.hardenedRunId);
  const baselineTelemetry = db.getTelemetry(comparison.baselineRunId);
  const hardenedTelemetry = db.getTelemetry(comparison.hardenedRunId);
  res.json({ comparison, baselineRun, hardenedRun, baselineTelemetry, hardenedTelemetry });
});

app.get('/api/comparisons/:id/report', (req: Request, res: Response) => {
  const comparison = db.getAbComparison(req.params.id);
  if (!comparison) {
    res.status(404).json({ error: 'COMPARISON_NOT_FOUND' });
    return;
  }
  if (req.query.format === 'markdown') {
    res.type('text/markdown').send(comparison.reportMarkdown);
    return;
  }
  if (req.query.format === 'csv') {
    const rows = [
      ['metric', 'baseline', 'hardened'],
      ['p50Ms', String((comparison.deltas as Record<string, unknown>).baselineP50), String((comparison.deltas as Record<string, unknown>).hardenedP50)],
      ['p95Ms', String((comparison.deltas as Record<string, unknown>).baselineP95), String((comparison.deltas as Record<string, unknown>).hardenedP95)],
      ['p99Ms', String((comparison.deltas as Record<string, unknown>).baselineP99), String((comparison.deltas as Record<string, unknown>).hardenedP99)],
      ['errorRate', String((comparison.deltas as Record<string, unknown>).baselineErrorRate), String((comparison.deltas as Record<string, unknown>).hardenedErrorRate)],
      ['mttrSec', String((comparison.deltas as Record<string, unknown>).baselineMttrSec ?? 'unrecovered'), String((comparison.deltas as Record<string, unknown>).hardenedMttrSec ?? 'unrecovered')],
      ['cacheHitRate', String((comparison.deltas as Record<string, unknown>).baselineCacheHitRate), String((comparison.deltas as Record<string, unknown>).hardenedCacheHitRate)],
      ['retryAmplification', String((comparison.deltas as Record<string, unknown>).baselineRetryAmplification), String((comparison.deltas as Record<string, unknown>).hardenedRetryAmplification)]
    ];
    res.type('text/csv').send(rows.map((r) => r.join(',')).join('\n'));
    return;
  }
  const rep = comparison.report as unknown as DiagnosticReportJson;
  res.json({ report: rep, markdown: comparison.reportMarkdown, deltas: comparison.deltas });
});

wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ event: 'ws:connected', tsMs: Date.now() }));
});

server.listen(config.port, config.host, () => {
  logger.info('ChaosPulse API started', {
    host: config.host,
    port: config.port,
    dbPath: config.dbPath,
    engineMode: isCppEngineAvailable() ? 'cpp' : 'node-fallback'
  });
});

function shutdown(signal: string): void {
  logger.info('Shutting down ChaosPulse API', { signal });
  wss.close();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
