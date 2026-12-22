import React, { useMemo } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Clock,
  Flame,
  Gauge,
  RotateCcw,
  ShieldAlert
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { ChaosConfig, RunAnalytics, RunRecord, TelemetryPoint } from '../types';

interface Props {
  run: RunRecord | null;
  telemetry: TelemetryPoint[];
  analytics: RunAnalytics | null;
  activeRunId: string | null;
  activeAbStatus: string | null;
  onLiveChaosPatch: (patch: Partial<ChaosConfig>) => void;
}

const CHART_TOOLTIP_STYLE = {
  backgroundColor: '#0b0e14',
  border: '1px solid rgba(255,255,255,0.14)',
  borderRadius: '8px',
  fontSize: '11px',
  fontFamily: "'JetBrains Mono', monospace",
  color: '#eef2f6'
};

export const LiveTelemetry: React.FC<Props> = ({
  run,
  telemetry,
  analytics,
  activeRunId,
  activeAbStatus,
  onLiveChaosPatch
}) => {
  const chartData = useMemo(
    () =>
      telemetry.map((pt) => ({
        elapsedSec: pt.elapsedSec,
        p50: pt.p50,
        p95: pt.p95,
        p99: pt.p99,
        ok: pt.ok,
        cacheHits: pt.cacheHits + pt.cacheStaleFallback,
        errors: pt.err5xx + pt.timeouts + pt.connResets + pt.badJson + pt.err429,
        droppedSaturation: pt.droppedSaturation,
        scheduledRps: pt.scheduledRps,
        achievedRps: pt.sent,
        queueLagMsP95: pt.queueLagMsP95
      })),
    [telemetry]
  );

  const latest = telemetry[telemetry.length - 1] ?? null;
  const totalSent = analytics?.totalSent ?? telemetry.reduce((a, b) => a + b.sent, 0);
  const totalErrs =
    analytics?.totalErrors ??
    telemetry.reduce((a, b) => a + b.err5xx + b.timeouts + b.connResets + b.badJson + b.err429, 0);
  const errPct = totalSent > 0 ? (totalErrs / totalSent) * 100 : 0;
  const cacheHitPct = (analytics?.cacheHitRate ?? 0) * 100;
  const queueLagP95 = latest?.queueLagMsP95 ?? 0;
  const retryAmp = analytics?.peakRetryAmplification ?? latest?.retryAmplification ?? 1.0;

  const isSpike = run?.scheduleConfig?.profile === 'spike';
  const spikeStart = isSpike ? run?.scheduleConfig?.spikeStartSec ?? null : null;
  const spikeEnd =
    isSpike && spikeStart !== null
      ? spikeStart + (run?.scheduleConfig?.spikeDurationSec ?? 0)
      : null;
  const cliffSec = analytics?.cliff?.detected ? analytics.cliff.elapsedSec : null;
  const slo = analytics?.slo;
  const p95Target = run?.scheduleConfig?.slo?.p95TargetMs ?? slo?.p95TargetMs ?? 150;

  const duration = run?.scheduleConfig?.durationSec ?? 18;
  const elapsed = latest?.elapsedSec ?? 0;
  const progressPct = Math.min(100, Math.round((elapsed / Math.max(1, duration)) * 100));

  const isLive = Boolean(activeRunId);
  const runSummary = run?.summary as {
    achievedRps?: number;
    overallP50?: number;
    overallP95?: number;
    overallP99?: number;
  } | null;

  const displayRps = isLive
    ? latest ? latest.sent : '—'
    : runSummary?.achievedRps !== undefined
      ? runSummary.achievedRps.toFixed(1)
      : latest ? latest.sent : '—';
  const displayP50 = isLive
    ? latest ? `${latest.p50.toFixed(1)}ms` : '—'
    : runSummary?.overallP50 !== undefined
      ? `${runSummary.overallP50.toFixed(1)}ms`
      : analytics ? `${analytics.p50Median.toFixed(1)}ms` : '—';
  const displayP95 = isLive
    ? latest ? `${latest.p95.toFixed(1)}ms` : '—'
    : runSummary?.overallP95 !== undefined
      ? `${runSummary.overallP95.toFixed(1)}ms`
      : analytics ? `${analytics.p95Median.toFixed(1)}ms` : '—';
  const displayP99 = isLive
    ? latest ? `${latest.p99.toFixed(1)}ms` : '—'
    : runSummary?.overallP99 !== undefined
      ? `${runSummary.overallP99.toFixed(1)}ms`
      : analytics ? `${analytics.p99Max.toFixed(1)}ms` : '—';

  return (
    <div className="stack">
      {/* Live Run Progress Bar */}
      {(activeRunId || activeAbStatus) && (
        <div className="run-progress">
          <div className="flex-between">
            <span className="inline-flex mono" style={{ fontSize: 12, fontWeight: 600 }}>
              <span className="dot pulse text-cyan" />
              {activeAbStatus
                ? `A/B Replay · Phase: ${activeAbStatus.toUpperCase()}`
                : `Live Run · ${run?.label ?? activeRunId}`}
            </span>
            <span className="mono text-secondary" style={{ fontSize: 11.5 }}>
              {elapsed}s / {duration}s ({progressPct}%)
            </span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      )}

      {/* Mid-Run Live Chaos Injection Controls */}
      {activeRunId && (
        <div className="live-chaos-bar">
          <span className="inline-flex" style={{ fontSize: 11.5, fontWeight: 600, color: '#fecdd3' }}>
            <Flame size={13} className="text-red" />
            Live Fault Injection (Mid-Flight)
          </span>
          <div className="inline-flex wrap" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              onClick={() => onLiveChaosPatch({ error5xxRate: 0.65, spikeOnlyFaults: false })}
            >
              65% 5xx Surge
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onLiveChaosPatch({ latencyMs: 250, jitterMs: 80, spikeOnlyFaults: false })}
            >
              +250ms Latency
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onLiveChaosPatch({ connectionResetRate: 0.15, spikeOnlyFaults: false })}
            >
              15% TCP Resets
            </button>
            <button
              type="button"
              className="btn btn-sm btn-emerald"
              onClick={() =>
                onLiveChaosPatch({
                  error5xxRate: 0,
                  latencyMs: 0,
                  jitterMs: 0,
                  connectionResetRate: 0,
                  malformedJsonRate: 0
                })
              }
            >
              <RotateCcw size={11} /> Heal Upstream
            </button>
          </div>
        </div>
      )}

      {/* KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">{isLive ? 'Live RPS' : 'Avg RPS'}</div>
          <div className="kpi-value text-cyan">{displayRps}</div>
          <div className="kpi-sub">{isLive ? `sched: ${latest ? latest.scheduledRps : '—'} req/s` : `${totalSent} total reqs`}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">p50 Latency</div>
          <div className="kpi-value text-cyan">{telemetry.length ? displayP50 : '—'}</div>
          <div className="kpi-sub">med {analytics ? `${analytics.p50Median.toFixed(1)}ms` : '—'}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">p95 Latency</div>
          <div className="kpi-value text-amber">{telemetry.length ? displayP95 : '—'}</div>
          <div className="kpi-sub">target ≤ {p95Target}ms</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">p99 Latency</div>
          <div className="kpi-value text-red">{telemetry.length ? displayP99 : '—'}</div>
          <div className="kpi-sub">peak {analytics ? `${analytics.p99Max.toFixed(1)}ms` : '—'}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Error Rate</div>
          <div className={`kpi-value ${errPct >= 5 ? 'text-red' : errPct >= 1 ? 'text-amber' : 'text-emerald'}`}>
            {telemetry.length ? `${errPct.toFixed(2)}%` : '—'}
          </div>
          <div className="kpi-sub">{totalErrs} / {totalSent} reqs</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Cache Hit Rate</div>
          <div className="kpi-value text-emerald">{telemetry.length ? `${cacheHitPct.toFixed(1)}%` : '—'}</div>
          <div className="kpi-sub">stale fb: {analytics?.staleFallbackCount ?? 0}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>SLO Status</span>
            {slo ? (
              slo.passed ? <CheckCircle2 size={12} className="text-emerald" /> : <ShieldAlert size={12} className="text-red" />
            ) : null}
          </div>
          <div className={`kpi-value ${!slo ? 'text-muted' : slo.passed ? 'text-emerald' : 'text-red'}`}>
            {!telemetry.length || !slo ? '—' : slo.passed ? 'PASS' : 'BURN'}
          </div>
          <div className="kpi-sub">
            {slo ? `budget: ${slo.errorBudgetRemainingPct}% · ${slo.burnRate}x` : 'no samples'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Queue Lag p95</div>
          <div className={`kpi-value ${queueLagP95 >= 100 ? 'text-red' : queueLagP95 >= 40 ? 'text-amber' : 'text-cyan'}`}>
            {telemetry.length ? `${queueLagP95.toFixed(1)}ms` : '—'}
          </div>
          <div className="kpi-sub">
            retry amp: <span className={retryAmp > 1.6 ? 'text-red' : 'text-secondary'}>{retryAmp.toFixed(2)}x</span>
          </div>
        </div>
      </div>

      {/* Warning Banners */}
      {analytics?.retryStorm?.flagged && (
        <div className="alert alert-err">
          <AlertTriangle size={14} />
          <span>
            <strong>Retry-Storm Risk Flagged:</strong> Retry amplification peaked at{' '}
            <span className="mono">{analytics.retryStorm.peakAmplification.toFixed(2)}x</span> during elevated 5xx windows (t=
            {analytics.retryStorm.affectedSeconds.join(', ')}s).
          </span>
        </div>
      )}

      {analytics?.cliff?.detected && (
        <div className="alert alert-warn">
          <Activity size={14} />
          <span>
            <strong>Saturation Cliff</strong> at <span className="mono">t={analytics.cliff.elapsedSec}s</span> ({analytics.cliff.reason})
            {analytics.mttr.applicable && (
              <>
                {' '}· Post-Spike MTTR:{' '}
                <strong className={analytics.mttr.unrecovered ? 'text-red' : 'text-emerald'}>
                  {analytics.mttr.unrecovered ? 'UNRECOVERED' : `${analytics.mttr.mttrSec}s`}
                </strong>
              </>
            )}
          </span>
        </div>
      )}

      {/* Latency Chart */}
      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">
            <Clock size={14} className="text-cyan" />
            Latency Percentiles (p50 / p95 / p99)
          </span>
          <span className="panel-subtitle">
            {run ? `${run.label} · ${run.mode} · seed=${run.seed ?? 'rand'} · ${run.chaosConfig?.faultPlacement ?? 'upstream'}` : 'Ready'}
          </span>
        </div>
        <div className="panel-body">
          {chartData.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon"><Activity size={18} /></div>
              <div>No telemetry streamed yet.</div>
              <div style={{ fontSize: 12 }}>Click <strong>Launch Single Run</strong> or <strong>1-Click A/B Spike Runner</strong> to begin streaming live 1 Hz data.</div>
            </div>
          ) : (
            <div className="chart-box">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData} syncId="chaospulse">
                  <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                  <XAxis dataKey="elapsedSec" stroke="#647084" fontSize={10.5} tickFormatter={(v) => `${v}s`} />
                  <YAxis stroke="#647084" fontSize={10.5} tickFormatter={(v) => `${v}ms`} />
                  <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <ReferenceLine
                    y={p95Target}
                    stroke="#f59e0b"
                    strokeOpacity={0.35}
                    strokeDasharray="6 4"
                    label={{ value: `SLO ${p95Target}ms`, fill: '#f59e0b', fontSize: 9.5, position: 'insideBottomRight' }}
                  />
                  {spikeStart !== null && (
                    <ReferenceLine
                      x={spikeStart}
                      stroke="#f59e0b"
                      strokeDasharray="4 4"
                      label={{ value: 'Spike Start', fill: '#f59e0b', fontSize: 9.5, position: 'insideTopRight' }}
                    />
                  )}
                  {spikeEnd !== null && (
                    <ReferenceLine
                      x={spikeEnd}
                      stroke="#22d3ee"
                      strokeDasharray="4 4"
                      label={{ value: 'Spike End', fill: '#22d3ee', fontSize: 9.5, position: 'insideTopRight' }}
                    />
                  )}
                  {cliffSec !== null && (
                    <ReferenceLine
                      x={cliffSec}
                      stroke="#f43f5e"
                      strokeWidth={1.8}
                      label={{ value: 'Cliff', fill: '#f43f5e', fontSize: 9.5, position: 'top' }}
                    />
                  )}
                  <Line type="monotone" dataKey="p50" name="p50 (ms)" stroke="#22d3ee" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="p95" name="p95 (ms)" stroke="#f59e0b" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="p99" name="p99 (ms)" stroke="#f43f5e" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </div>

      {/* Synchronized Outcomes + Queue Lag / RPS */}
      <div className="two-col">
        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">
              <BarChart3 size={14} className="text-emerald" />
              Outcomes &amp; Cache Hits
            </span>
            <span className="panel-subtitle">1 Hz counts</span>
          </div>
          <div className="panel-body">
            {chartData.length === 0 ? (
              <div className="empty-state" style={{ padding: '28px 10px' }}>Waiting for samples…</div>
            ) : (
              <div className="chart-box-sm">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData} syncId="chaospulse">
                    <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                    <XAxis dataKey="elapsedSec" stroke="#647084" fontSize={10} tickFormatter={(v) => `${v}s`} />
                    <YAxis stroke="#647084" fontSize={10} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 10.5 }} />
                    <Area type="monotone" dataKey="ok" stackId="1" name="2xx OK" stroke="#10b981" fill="#10b981" fillOpacity={0.25} isAnimationActive={false} />
                    <Area type="monotone" dataKey="cacheHits" stackId="2" name="Cache/Stale" stroke="#22d3ee" fill="#22d3ee" fillOpacity={0.14} isAnimationActive={false} />
                    <Area type="monotone" dataKey="errors" stackId="1" name="Errors" stroke="#f43f5e" fill="#f43f5e" fillOpacity={0.32} isAnimationActive={false} />
                    <Area type="monotone" dataKey="droppedSaturation" stackId="1" name="Dropped" stroke="#f59e0b" fill="#f59e0b" fillOpacity={0.35} isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">
              <Gauge size={14} className="text-amber" />
              Scheduled vs Achieved RPS &amp; Queue Lag
            </span>
            <span className="panel-subtitle">coordinated omission</span>
          </div>
          <div className="panel-body">
            {chartData.length === 0 ? (
              <div className="empty-state" style={{ padding: '28px 10px' }}>Waiting for samples…</div>
            ) : (
              <div className="chart-box-sm">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={chartData} syncId="chaospulse">
                    <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                    <XAxis dataKey="elapsedSec" stroke="#647084" fontSize={10} tickFormatter={(v) => `${v}s`} />
                    <YAxis yAxisId="left" stroke="#647084" fontSize={10} />
                    <YAxis yAxisId="right" orientation="right" stroke="#f59e0b" fontSize={10} tickFormatter={(v) => `${v}ms`} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 10.5 }} />
                    <Area yAxisId="left" type="monotone" dataKey="achievedRps" name="Achieved RPS" stroke="#22d3ee" fill="#22d3ee" fillOpacity={0.14} isAnimationActive={false} />
                    <Line yAxisId="left" type="stepAfter" dataKey="scheduledRps" name="Scheduled RPS" stroke="#98a4b5" strokeDasharray="4 3" dot={false} isAnimationActive={false} />
                    <Line yAxisId="right" type="monotone" dataKey="queueLagMsP95" name="Queue Lag p95" stroke="#f59e0b" strokeWidth={1.8} dot={false} isAnimationActive={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
