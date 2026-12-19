import React, { useMemo } from 'react';
import { Download, GitCompare } from 'lucide-react';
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
  activeAbStatus: string | null;
}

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
  activeAbStatus
}) => {
  const overlayData = useMemo(() => {
    const map = new Map<number, { elapsedSec: number; baselineP95?: number; hardenedP95?: number; baselineP99?: number; hardenedP99?: number }>();
    for (const pt of baselineTelemetry) {
      map.set(pt.elapsedSec, {
        ...(map.get(pt.elapsedSec) ?? { elapsedSec: pt.elapsedSec }),
        baselineP95: pt.p95,
        baselineP99: pt.p99
      });
    }
    for (const pt of hardenedTelemetry) {
      map.set(pt.elapsedSec, {
        ...(map.get(pt.elapsedSec) ?? { elapsedSec: pt.elapsedSec }),
        hardenedP95: pt.p95,
        hardenedP99: pt.p99
      });
    }
    return [...map.values()].sort((a, b) => a.elapsedSec - b.elapsedSec);
  }, [baselineTelemetry, hardenedTelemetry]);

  if (activeAbStatus && activeAbStatus !== 'completed') {
    return (
      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">
            <GitCompare size={14} className="text-cyan" />
            A/B Spike Comparison Matrix
          </span>
        </div>
        <div className="panel-body">
          <div className="alert alert-info">
            <span className="dot pulse" />
            <span>
              <strong>A/B Spike Runner active:</strong> executing <code>{activeAbStatus}</code> phase with identical seed &amp; load curve…
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (!selectedComparison) {
    return (
      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">
            <GitCompare size={14} className="text-cyan" />
            A/B Spike Comparison Matrix
          </span>
        </div>
        <div className="empty-state">
          No A/B comparisons yet. Click <strong>1-Click A/B Spike Runner</strong> in the left Scenario Builder to execute an identical-seed baseline vs. hardened replay.
        </div>
      </div>
    );
  }

  const d = selectedComparison.deltas;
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
      extra: 'lower better'
    },
    {
      label: 'MTTR (Post-Spike)',
      base: d.baselineUnrecovered ? 'UNRECOVERED' : d.baselineMttrSec !== null ? `${d.baselineMttrSec}s` : 'N/A',
      hard: d.hardenedUnrecovered ? 'UNRECOVERED' : d.hardenedMttrSec !== null ? `${d.hardenedMttrSec}s` : 'N/A',
      delta:
        d.deltaMttrSec !== null
          ? fmtDelta(d.deltaMttrSec, 's', true)
          : { text: d.baselineUnrecovered && !d.hardenedUnrecovered ? 'RECOVERED' : '—', cls: d.baselineUnrecovered && !d.hardenedUnrecovered ? 'text-emerald' : 'text-muted' },
      extra: 'spike stabilization'
    },
    {
      label: 'Cache Hit Rate',
      base: `${(d.baselineCacheHitRate * 100).toFixed(1)}%`,
      hard: `${(d.hardenedCacheHitRate * 100).toFixed(1)}%`,
      delta: fmtDelta((d.hardenedCacheHitRate - d.baselineCacheHitRate) * 100, ' pp', false),
      extra: 'higher better'
    },
    {
      label: 'Retry Amplification',
      base: `${d.baselineRetryAmplification.toFixed(2)}x`,
      hard: `${d.hardenedRetryAmplification.toFixed(2)}x`,
      delta: fmtDelta(d.hardenedRetryAmplification - d.baselineRetryAmplification, 'x', true),
      extra: 'storm cap <= 1.60x'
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
    <div className="content-stack">
      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">
            <GitCompare size={14} className="text-emerald" />
            A/B Comparison Matrix — seed={selectedComparison.seed}
          </span>
          <div className="inline-flex">
            <select
              value={selectedComparison.id}
              onChange={(e) => onSelectComparison(e.target.value)}
              style={{ width: 190 }}
            >
              {comparisons.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.id} (seed {c.seed})
                </option>
              ))}
            </select>
            <a
              className="btn btn-sm"
              href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=json`)}
              download={`${selectedComparison.id}.json`}
            >
              <Download size={11} /> JSON
            </a>
            <a
              className="btn btn-sm"
              href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=markdown`)}
              download={`${selectedComparison.id}.md`}
            >
              <Download size={11} /> MD
            </a>
            <a
              className="btn btn-sm"
              href={api.exportUrl(`/api/comparisons/${selectedComparison.id}/report?format=csv`)}
              download={`${selectedComparison.id}.csv`}
            >
              <Download size={11} /> CSV
            </a>
          </div>
        </div>

        <div className="panel-body" style={{ padding: 0 }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Metric</th>
                <th>Baseline ({selectedComparison.baselineRunId})</th>
                <th>Hardened ({selectedComparison.hardenedRunId})</th>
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

      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">Baseline vs Hardened p95 Overlay</span>
          <span className="mono text-muted" style={{ fontSize: 11 }}>Identical Seed &amp; Schedule</span>
        </div>
        <div className="panel-body">
          <div className="chart-box">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={overlayData}>
                <CartesianGrid stroke="#1f2937" strokeDasharray="3 3" />
                <XAxis dataKey="elapsedSec" stroke="#64748b" fontSize={11} tickFormatter={(v) => `${v}s`} />
                <YAxis stroke="#64748b" fontSize={11} tickFormatter={(v) => `${v}ms`} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0d131d',
                    border: '1px solid #334155',
                    borderRadius: '6px',
                    fontSize: '11px',
                    fontFamily: "'JetBrains Mono', monospace"
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Line type="monotone" dataKey="baselineP95" name="Baseline p95 (ms)" stroke="#ef4444" strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line type="monotone" dataKey="hardenedP95" name="Hardened p95 (ms)" stroke="#10b981" strokeWidth={2} dot={false} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
};
