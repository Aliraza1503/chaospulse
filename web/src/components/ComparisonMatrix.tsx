import React, { useMemo } from 'react';
import { Download, GitCompare, Trash2 } from 'lucide-react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { api } from '../lib/api';
import { AbComparisonRecord, TelemetryPoint } from '../types';

interface Props {
  comparisons: AbComparisonRecord[];
  selectedComparison: AbComparisonRecord | null;
  baselineTelemetry: TelemetryPoint[];
  hardenedTelemetry: TelemetryPoint[];
  onSelectComparison: (id: string) => void;
  onDeleteComparison: (id: string) => void;
  activeAbStatus: string | null;
}

const TOOLTIP_STYLE = {
  backgroundColor: '#0b0e14',
  border: '1px solid rgba(255,255,255,0.14)',
  borderRadius: '8px',
  fontSize: '11px',
  fontFamily: "'JetBrains Mono', monospace"
};

function fmtDelta(val: number, unit: string, lowerIsBetter = true): { text: string; cls: string } {
  const improved = lowerIsBetter ? val <= 0 : val >= 0;
  const sign = val > 0 ? '+' : '';
  return {
    text: `${sign}${val.toFixed(2)}${unit}`,
    cls: val === 0 ? 'text-muted' : improved ? 'text-emerald' : 'text-red'
  };
}

export const ComparisonMatrix: React.FC<Props> = ({
  comparisons,
  selectedComparison,
  baselineTelemetry,
  hardenedTelemetry,
  onSelectComparison,
  onDeleteComparison,
  activeAbStatus
}) => {
  const overlayData = useMemo(() => {
    const map = new Map<
      number,
      {
        elapsedSec: number;
        baselineP95?: number;
        hardenedP95?: number;
        baselineErrPct?: number;
        hardenedErrPct?: number;
      }
    >();
    const errPctOf = (pt: TelemetryPoint) =>
      pt.sent > 0
        ? Number((((pt.err5xx + pt.timeouts + pt.connResets + pt.badJson + pt.err429) / pt.sent) * 100).toFixed(2))
        : 0;
    for (const pt of baselineTelemetry) {
      map.set(pt.elapsedSec, {
        ...(map.get(pt.elapsedSec) ?? { elapsedSec: pt.elapsedSec }),
        baselineP95: pt.p95,
        baselineErrPct: errPctOf(pt)
      });
    }
    for (const pt of hardenedTelemetry) {
      map.set(pt.elapsedSec, {
        ...(map.get(pt.elapsedSec) ?? { elapsedSec: pt.elapsedSec }),
        hardenedP95: pt.p95,
        hardenedErrPct: errPctOf(pt)
      });
    }
    return [...map.values()].sort((a, b) => a.elapsedSec - b.elapsedSec);
  }, [baselineTelemetry, hardenedTelemetry]);

  if (activeAbStatus && activeAbStatus !== 'completed') {
    return (
      <div className="page">
        <div className="alert alert-info">
          <span className="dot pulse" />
          <span>
            <strong>A/B Spike Runner active:</strong> executing <code>{activeAbStatus}</code> phase with identical seed &amp; schedule…
          </span>
        </div>
      </div>
    );
  }

  if (!selectedComparison) {
    return (
      <div className="page">
        <div className="panel">
          <div className="empty-state">
            <div className="empty-icon"><GitCompare size={18} /></div>
            <div style={{ color: 'var(--text-primary)', fontWeight: 600 }}>No A/B comparisons yet</div>
            <div style={{ fontSize: 12 }}>
              Run <strong>1-Click A/B Spike Runner</strong> in the War Room, or select any 2 runs in <strong>Run History</strong> to compare them.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const d = selectedComparison.deltas;
  const errDropPp = (d.baselineErrorRate - d.hardenedErrorRate) * 100;
  const rows = [
    {
      label: 'p50 Latency',
      base: `${d.baselineP50.toFixed(1)} ms`,
      hard: `${d.hardenedP50.toFixed(1)} ms`,
      delta: fmtDelta(d.deltaP50Ms, ' ms', true),
      extra: d.deltaP50Pct !== null ? `${d.deltaP50Pct > 0 ? '+' : ''}${d.deltaP50Pct.toFixed(1)}%` : '—'
    },
    {
      label: 'p95 Latency',
      base: `${d.baselineP95.toFixed(1)} ms`,
      hard: `${d.hardenedP95.toFixed(1)} ms`,
      delta: fmtDelta(d.deltaP95Ms, ' ms', true),
      extra: d.deltaP95Pct !== null ? `${d.deltaP95Pct > 0 ? '+' : ''}${d.deltaP95Pct.toFixed(1)}%` : '—'
    },
    {
      label: 'p99 Latency',
      base: `${d.baselineP99.toFixed(1)} ms`,
      hard: `${d.hardenedP99.toFixed(1)} ms`,
      delta: fmtDelta(d.deltaP99Ms, ' ms', true),
      extra: d.deltaP99Pct !== null ? `${d.deltaP99Pct > 0 ? '+' : ''}${d.deltaP99Pct.toFixed(1)}%` : '—'
    },
    {
      label: 'Error Rate',
      base: `${(d.baselineErrorRate * 100).toFixed(2)}%`,
      hard: `${(d.hardenedErrorRate * 100).toFixed(2)}%`,
      delta: fmtDelta(d.deltaErrorRate * 100, ' pp', true),
      extra: 'availability impact'
    },
    {
      label: 'Post-Spike MTTR',
      base: d.baselineUnrecovered ? 'UNRECOVERED' : d.baselineMttrSec !== null ? `${d.baselineMttrSec}s` : 'N/A',
      hard: d.hardenedUnrecovered ? 'UNRECOVERED' : d.hardenedMttrSec !== null ? `${d.hardenedMttrSec}s` : 'N/A',
      delta:
        d.deltaMttrSec !== null
          ? fmtDelta(d.deltaMttrSec, 's', true)
          : {
              text: d.baselineUnrecovered && !d.hardenedUnrecovered ? 'RECOVERED' : '—',
              cls: d.baselineUnrecovered && !d.hardenedUnrecovered ? 'text-emerald' : 'text-muted'
            },
      extra: 'stabilization time'
    },
    {
      label: 'Cache Hit Rate',
      base: `${(d.baselineCacheHitRate * 100).toFixed(1)}%`,
      hard: `${(d.hardenedCacheHitRate * 100).toFixed(1)}%`,
      delta: fmtDelta((d.hardenedCacheHitRate - d.baselineCacheHitRate) * 100, ' pp', false),
      extra: 'read offload'
    },
    {
      label: 'Retry Amplification',
      base: `${d.baselineRetryAmplification.toFixed(2)}x`,
      hard: `${d.hardenedRetryAmplification.toFixed(2)}x`,
      delta: fmtDelta(d.hardenedRetryAmplification - d.baselineRetryAmplification, 'x', true),
      extra: 'storm cap ≤ 1.60x'
    },
    {
      label: 'Saturation Cliff',
      base: d.baselineCliffSec !== null ? `t=${d.baselineCliffSec}s` : 'None',
      hard: d.hardenedCliffSec !== null ? `t=${d.hardenedCliffSec}s` : 'None',
      delta: {
        text: d.baselineCliffSec !== null && d.hardenedCliffSec === null ? 'ELIMINATED' : '—',
        cls: d.baselineCliffSec !== null && d.hardenedCliffSec === null ? 'text-emerald' : 'text-muted'
      },
      extra: 'first breach'
    }
  ];

  return (
    <div className="page">
      <div className="flex-between wrap">
        <div>
          <h1 style={{ margin: 0, fontSize: 19, fontWeight: 700, letterSpacing: '-0.025em' }}>
            A/B Benchmark Studio
          </h1>
          <div className="mono text-muted" style={{ fontSize: 11.5, marginTop: 2 }}>
            {selectedComparison.id} · seed={selectedComparison.seed} · {selectedComparison.baselineRunId} vs {selectedComparison.hardenedRunId}
          </div>
        </div>
        <div className="inline-flex wrap">
          <select
            value={selectedComparison.id}
            onChange={(e) => onSelectComparison(e.target.value)}
            style={{ width: 205 }}
          >
            {comparisons.map((c) => (
              <option key={c.id} value={c.id}>
                {c.id} (seed {c.seed})
              </option>
            ))}
          </select>
          <a className="btn btn-sm" href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=json`)} download={`${selectedComparison.id}.json`}>
            <Download size={11} /> JSON
          </a>
          <a className="btn btn-sm" href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=markdown`)} download={`${selectedComparison.id}.md`}>
            <Download size={11} /> MD
          </a>
          <a className="btn btn-sm" href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=csv`)} download={`${selectedComparison.id}.csv`}>
            <Download size={11} /> CSV
          </a>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={() => onDeleteComparison(selectedComparison.id)}
            title="Delete comparison"
          >
            <Trash2 size={11} />
          </button>
        </div>
      </div>

      {/* Hero Delta Cards */}
      <div className="stats-row">
        <div className="kpi-card">
          <div className="kpi-label">p95 Latency Change</div>
          <div className={`kpi-value ${d.deltaP95Ms <= 0 ? 'text-emerald' : 'text-red'}`}>
            {d.deltaP95Pct !== null ? `${d.deltaP95Pct > 0 ? '+' : ''}${d.deltaP95Pct.toFixed(1)}%` : `${d.deltaP95Ms.toFixed(1)}ms`}
          </div>
          <div className="kpi-sub">{d.baselineP95.toFixed(1)}ms → {d.hardenedP95.toFixed(1)}ms</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Error Rate Delta</div>
          <div className={`kpi-value ${errDropPp >= 0 ? 'text-emerald' : 'text-red'}`}>
            {errDropPp >= 0 ? `-${errDropPp.toFixed(1)} pp` : `+${Math.abs(errDropPp).toFixed(1)} pp`}
          </div>
          <div className="kpi-sub">{(d.baselineErrorRate * 100).toFixed(2)}% → {(d.hardenedErrorRate * 100).toFixed(2)}%</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Cache Absorption</div>
          <div className="kpi-value text-cyan">{(d.hardenedCacheHitRate * 100).toFixed(1)}%</div>
          <div className="kpi-sub">baseline: {(d.baselineCacheHitRate * 100).toFixed(1)}%</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">MTTR Outcome</div>
          <div className={`kpi-value ${d.hardenedUnrecovered ? 'text-red' : 'text-emerald'}`}>
            {d.hardenedUnrecovered ? 'UNREC' : d.hardenedMttrSec !== null ? `${d.hardenedMttrSec}s` : 'STABLE'}
          </div>
          <div className="kpi-sub">
            baseline: {d.baselineUnrecovered ? 'UNRECOVERED' : d.baselineMttrSec !== null ? `${d.baselineMttrSec}s` : 'N/A'}
          </div>
        </div>
      </div>

      {/* Overlay Charts */}
      <div className="two-col">
        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">p95 Latency Overlay (ms)</span>
            <span className="panel-subtitle">Baseline vs Hardened</span>
          </div>
          <div className="panel-body">
            <div className="chart-box">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={overlayData}>
                  <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                  <XAxis dataKey="elapsedSec" stroke="#647084" fontSize={10.5} tickFormatter={(v) => `${v}s`} />
                  <YAxis stroke="#647084" fontSize={10.5} tickFormatter={(v) => `${v}ms`} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Line type="monotone" dataKey="baselineP95" name="Baseline p95" stroke="#f43f5e" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="hardenedP95" name="Hardened p95" stroke="#10b981" strokeWidth={2} dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">Error Rate Overlay (%)</span>
            <span className="panel-subtitle">Fault healing delta</span>
          </div>
          <div className="panel-body">
            <div className="chart-box">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={overlayData}>
                  <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                  <XAxis dataKey="elapsedSec" stroke="#647084" fontSize={10.5} tickFormatter={(v) => `${v}s`} />
                  <YAxis stroke="#647084" fontSize={10.5} tickFormatter={(v) => `${v}%`} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Line type="monotone" dataKey="baselineErrPct" name="Baseline Err %" stroke="#f43f5e" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="hardenedErrPct" name="Hardened Err %" stroke="#22d3ee" strokeWidth={2} dot={false} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      </div>

      {/* Full Table */}
      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">
            <GitCompare size={14} className="text-emerald" />
            Side-by-Side Comparison Matrix
          </span>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Metric</th>
                <th>Baseline</th>
                <th>Hardened</th>
                <th>Delta (Δ)</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label}>
                  <td style={{ fontWeight: 600 }}>{r.label}</td>
                  <td className="mono">{r.base}</td>
                  <td className="mono text-cyan">{r.hard}</td>
                  <td className={`mono ${r.delta.cls}`} style={{ fontWeight: 700 }}>{r.delta.text}</td>
                  <td className="mono text-muted" style={{ fontSize: 11 }}>{r.extra}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
