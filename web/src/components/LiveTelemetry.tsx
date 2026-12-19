import React, { useMemo } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { RunAnalytics, RunRecord, TelemetryPoint } from '../types';

interface Props {
  run: RunRecord | null;
  telemetry: TelemetryPoint[];
  analytics: RunAnalytics | null;
}

const CHART_TOOLTIP_STYLE = {
  backgroundColor: '#0d131d',
  border: '1px solid #334155',
  borderRadius: '6px',
  fontSize: '11px',
  fontFamily: "'JetBrains Mono', monospace",
  color: '#f1f5f9'
};

export const LiveTelemetry: React.FC<Props> = ({ run, telemetry, analytics }) => {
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

  return (
    <div>
      {/* KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Achieved RPS</div>
          <div className="kpi-value text-cyan">{latest ? latest.sent : '—'}</div>
          <div className="kpi-sub">sched: {latest ? latest.scheduledRps : '—'} req/s</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">p50 Latency</div>
          <div className="kpi-value text-cyan">{latest ? `${latest.p50.toFixed(1)}ms` : '—'}</div>
          <div className="kpi-sub">median {analytics ? `${analytics.p50Median.toFixed(1)}ms` : '—'}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">p95 Latency</div>
          <div className="kpi-value text-amber">{latest ? `${latest.p95.toFixed(1)}ms` : '—'}</div>
          <div className="kpi-sub">median {analytics ? `${analytics.p95Median.toFixed(1)}ms` : '—'}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">p99 Latency</div>
          <div className="kpi-value text-red">{latest ? `${latest.p99.toFixed(1)}ms` : '—'}</div>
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
          <div className="kpi-label">Queue Lag p95</div>
          <div className={`kpi-value ${queueLagP95 >= 100 ? 'text-red' : queueLagP95 >= 40 ? 'text-amber' : 'text-cyan'}`}>
            {telemetry.length ? `${queueLagP95.toFixed(1)}ms` : '—'}
          </div>
          <div className="kpi-sub">retry amp: <span className={retryAmp > 1.6 ? 'text-red' : 'text-muted'}>{retryAmp.toFixed(2)}x</span></div>
        </div>
      </div>

      {/* Warning Banners */}
      {analytics?.retryStorm?.flagged && (
        <div className="alert alert-err">
          <AlertTriangle size={14} />
          <span>
            <strong>Retry-Storm Risk:</strong> Retry amplification reached{' '}
            <span className="mono">{analytics.retryStorm.peakAmplification.toFixed(2)}x</span> during elevated 5xx windows (t=
            {analytics.retryStorm.affectedSeconds.join(', ')}s).
          </span>
        </div>
      )}

      {analytics?.cliff?.detected && (
        <div className="alert alert-info">
          <Activity size={14} />
          <span>
            <strong>Saturation Cliff Detected</strong> at <span className="mono">t={analytics.cliff.elapsedSec}s</span> ({analytics.cliff.reason})
            {analytics.mttr.applicable && (
              <>
                {' '}· MTTR:{' '}
                <strong className={analytics.mttr.unrecovered ? 'text-red' : 'text-emerald'}>
                  {analytics.mttr.unrecovered ? 'UNRECOVERED' : `${analytics.mttr.mttrSec}s`}
                </strong>
              </>
            )}
          </span>
        </div>
      )}

      <div className="charts-grid">
        {/* Latency Percentile Chart */}
        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">
              <Clock size={14} className="text-cyan" />
              Latency Percentiles (p50 / p95 / p99)
            </span>
            <span className="mono text-muted" style={{ fontSize: 11 }}>
              {run ? `${run.label} · seed=${run.seed ?? 'random'} · ${run.engineMode}` : 'No run loaded'}
            </span>
          </div>
          <div className="panel-body">
            {chartData.length === 0 ? (
              <div className="empty-state">
                Launch a load run or click <strong>1-Click A/B Spike Runner</strong> to stream live 1 Hz telemetry.
              </div>
            ) : (
              <div className="chart-box">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={chartData} syncId="chaospulse">
                    <CartesianGrid stroke="#1f2937" strokeDasharray="3 3" />
                    <XAxis dataKey="elapsedSec" stroke="#64748b" fontSize={11} tickFormatter={(v) => `${v}s`} />
                    <YAxis stroke="#64748b" fontSize={11} tickFormatter={(v) => `${v}ms`} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    {spikeStart !== null && (
                      <ReferenceLine
                        x={spikeStart}
                        stroke="#f59e0b"
                        strokeDasharray="4 4"
                        label={{ value: 'Spike Start', fill: '#f59e0b', fontSize: 10, position: 'insideTopRight' }}
                      />
                    )}
                    {spikeEnd !== null && (
                      <ReferenceLine
                        x={spikeEnd}
                        stroke="#06b6d4"
                        strokeDasharray="4 4"
                        label={{ value: 'Spike End', fill: '#06b6d4', fontSize: 10, position: 'insideTopRight' }}
                      />
                    )}
                    {cliffSec !== null && (
                      <ReferenceLine
                        x={cliffSec}
                        stroke="#ef4444"
                        strokeWidth={2}
                        label={{ value: 'Cliff', fill: '#ef4444', fontSize: 10, position: 'top' }}
                      />
                    )}
                    <Line type="monotone" dataKey="p50" name="p50 (ms)" stroke="#06b6d4" strokeWidth={2} dot={false} isAnimationActive={false} />
                    <Line type="monotone" dataKey="p95" name="p95 (ms)" stroke="#f59e0b" strokeWidth={2} dot={false} isAnimationActive={false} />
                    <Line type="monotone" dataKey="p99" name="p99 (ms)" stroke="#ef4444" strokeWidth={2} dot={false} isAnimationActive={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>

        {/* Outcomes & Cache Hits Stacked Area */}
        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">
              <BarChart3 size={14} className="text-emerald" />
              Request Outcomes, Cache Hits &amp; Saturation Drops
            </span>
            <span className="mono text-muted" style={{ fontSize: 11 }}>1 Hz Window Counts</span>
          </div>
          <div className="panel-body">
            {chartData.length === 0 ? (
              <div className="empty-state">Waiting for telemetry samples…</div>
            ) : (
              <div className="chart-box-sm">
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={chartData} syncId="chaospulse">
                    <CartesianGrid stroke="#1f2937" strokeDasharray="3 3" />
                    <XAxis dataKey="elapsedSec" stroke="#64748b" fontSize={11} tickFormatter={(v) => `${v}s`} />
                    <YAxis stroke="#64748b" fontSize={11} />
                    <Tooltip contentStyle={CHART_TOOLTIP_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Area type="monotone" dataKey="ok" stackId="1" name="2xx OK" stroke="#10b981" fill="#10b981" fillOpacity={0.28} isAnimationActive={false} />
                    <Area type="monotone" dataKey="cacheHits" stackId="2" name="Cache Hits" stroke="#06b6d4" fill="#06b6d4" fillOpacity={0.18} isAnimationActive={false} />
                    <Area type="monotone" dataKey="errors" stackId="1" name="5xx/Timeout/Reset/BadJSON" stroke="#ef4444" fill="#ef4444" fillOpacity={0.35} isAnimationActive={false} />
                    <Area type="monotone" dataKey="droppedSaturation" stackId="1" name="Dropped (Sat)" stroke="#f59e0b" fill="#f59e0b" fillOpacity={0.35} isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
