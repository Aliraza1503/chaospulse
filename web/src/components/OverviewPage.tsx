import React from 'react';
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  GitCompare,
  Play,
  Radar,
  Server,
  ShieldCheck,
  TrendingDown,
  Zap
} from 'lucide-react';
import { SCENARIO_PRESETS, ScenarioPreset } from '../lib/presets';
import { OverviewResponse, RunRecord } from '../types';

interface Props {
  overview: OverviewResponse | null;
  engineMode: 'cpp' | 'node-fallback';
  isBusy: boolean;
  onApplyPreset: (preset: ScenarioPreset, autoRunAb: boolean) => void;
  onOpenWarRoom: () => void;
  onOpenTargets: () => void;
  onSelectRun: (runId: string) => void;
  onOpenComparison: (cmpId: string) => void;
}

export const OverviewPage: React.FC<Props> = ({
  overview,
  engineMode,
  isBusy,
  onApplyPreset,
  onOpenWarRoom,
  onOpenTargets,
  onSelectRun,
  onOpenComparison
}) => {
  const s = overview?.stats;
  const latestCmp = overview?.latestComparison;
  const recentRuns: RunRecord[] = overview?.recentRuns ?? [];

  return (
    <div className="page">
      {/* Executive Hero */}
      <section className="hero-card">
        <div>
          <div className="hero-eyebrow">
            <Radar size={13} />
            Self-Healing Resilience Lab · {engineMode === 'cpp' ? 'C++20 Native Engine' : 'Open-Loop HTTP Engine'}
          </div>
          <h1 className="hero-title">Break your APIs safely. Prove they self-heal.</h1>
          <p className="hero-desc">
            Replay identical traffic spikes and chaos faults against unprotected vs. hardened resilience
            pipelines. Measure coordinated-omission queue lag, circuit breaker trips, single-flight cache
            absorption, MTTR, and SLO burn rates in real time.
          </p>
        </div>

        <div className="inline-flex wrap">
          <button
            type="button"
            className="btn btn-primary"
            disabled={isBusy}
            onClick={() => onApplyPreset(SCENARIO_PRESETS[0], true)}
          >
            <Zap size={14} /> Run Flash Sale A/B
          </button>
          <button type="button" className="btn" onClick={onOpenWarRoom}>
            <Activity size={14} /> Open War Room
          </button>
          <button type="button" className="btn btn-ghost" onClick={onOpenTargets}>
            <Server size={14} /> Manage Targets
          </button>
        </div>
      </section>

      {/* Real SQLite Aggregate Metrics */}
      <section className="stats-row">
        <div className="kpi-card">
          <div className="kpi-label">
            <span>Requests Stress-Tested</span>
            <Activity size={13} className="text-cyan" />
          </div>
          <div className="kpi-value text-cyan">
            {(s?.totalRequestsTested ?? 0).toLocaleString()}
          </div>
          <div className="kpi-sub">
            {s?.completedRuns ?? 0} completed / {s?.totalRuns ?? 0} total runs
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Best A/B Error Drop</span>
            <TrendingDown size={13} className="text-emerald" />
          </div>
          <div className="kpi-value text-emerald">
            {s && s.bestErrorReductionPp > 0 ? `-${s.bestErrorReductionPp.toFixed(1)} pp` : '—'}
          </div>
          <div className="kpi-sub">
            {s?.totalComparisons ?? 0} saved A/B benchmark{(s?.totalComparisons ?? 0) === 1 ? '' : 's'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>Avg Run p95 Latency</span>
            <ShieldCheck size={13} className="text-amber" />
          </div>
          <div className="kpi-value text-amber">
            {s && s.avgP95Ms > 0 ? `${s.avgP95Ms.toFixed(1)}ms` : '—'}
          </div>
          <div className="kpi-sub">
            best p95 gain: {s && s.bestP95ReductionPct > 0 ? `-${s.bestP95ReductionPct.toFixed(1)}%` : '—'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">
            <span>SLO Pass Rate</span>
            <CheckCircle2 size={13} className="text-emerald" />
          </div>
          <div className={`kpi-value ${(s?.sloPassRatePct ?? 0) >= 60 ? 'text-emerald' : 'text-secondary'}`}>
            {s && s.completedRuns > 0 ? `${s.sloPassRatePct.toFixed(0)}%` : '—'}
          </div>
          <div className="kpi-sub">{s?.totalTargets ?? 0} SSRF-guarded target{(s?.totalTargets ?? 0) === 1 ? '' : 's'}</div>
        </div>
      </section>

      {/* Scenario Preset Gallery */}
      <section className="stack">
        <div className="flex-between">
          <div>
            <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: '-0.02em' }}>
              Chaos Scenario Library
            </h2>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              One-click battle-tested experiments — every scenario sends real HTTP requests with a deterministic seed.
            </div>
          </div>
        </div>

        <div className="preset-grid">
          {SCENARIO_PRESETS.map((preset) => (
            <div key={preset.id} className="preset-card">
              <div className="flex-between">
                <span className={`badge badge-${preset.badgeTone}`}>{preset.badge}</span>
                <span className="mono text-muted" style={{ fontSize: 10 }}>
                  {preset.schedule.profile} · {preset.schedule.durationSec}s
                </span>
              </div>
              <h3 className="preset-title">{preset.name}</h3>
              <p className="preset-desc">{preset.description}</p>
              <div className="preset-tags">
                <span className="badge badge-neutral">
                  5xx {Math.round(preset.chaos.error5xxRate * 100)}%
                </span>
                <span className="badge badge-neutral" style={{ textTransform: 'none' }}>
                  {preset.chaos.latencyMs}ms + {preset.chaos.jitterMs}ms jitter
                </span>
                {preset.chaos.spikeOnlyFaults && (
                  <span className="badge badge-ok">surge-only</span>
                )}
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ flex: 1 }}
                  disabled={isBusy}
                  onClick={() => onApplyPreset(preset, true)}
                >
                  <Play size={11} /> Run A/B
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onApplyPreset(preset, false)}
                >
                  Customize
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Bottom 2-col: Latest A/B Spotlight + Recent Runs */}
      <div className="two-col">
        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">
              <GitCompare size={14} className="text-emerald" />
              Latest A/B Benchmark
            </span>
            {latestCmp && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => onOpenComparison(latestCmp.id)}
              >
                Inspect <ArrowRight size={12} />
              </button>
            )}
          </div>
          <div className="panel-body">
            {!latestCmp ? (
              <div className="empty-state" style={{ padding: '24px 12px' }}>
                No A/B comparisons recorded yet. Click <strong>Run A/B</strong> on any scenario above to generate your first benchmark.
              </div>
            ) : (
              <div className="stack" style={{ gap: 12 }}>
                <div className="flex-between">
                  <span className="mono text-secondary" style={{ fontSize: 11.5 }}>
                    {latestCmp.id} · seed={latestCmp.seed}
                  </span>
                  <span className="badge badge-ok">REPRODUCIBLE</span>
                </div>
                <div className="field-row">
                  <div className="kpi-card" style={{ background: 'var(--bg-input)' }}>
                    <div className="kpi-label">Error Rate</div>
                    <div className="kpi-value" style={{ fontSize: 17 }}>
                      <span className="text-red">{(latestCmp.deltas.baselineErrorRate * 100).toFixed(1)}%</span>
                      <span className="text-muted" style={{ fontSize: 13 }}> → </span>
                      <span className="text-emerald">{(latestCmp.deltas.hardenedErrorRate * 100).toFixed(1)}%</span>
                    </div>
                  </div>
                  <div className="kpi-card" style={{ background: 'var(--bg-input)' }}>
                    <div className="kpi-label">p95 Latency</div>
                    <div className="kpi-value" style={{ fontSize: 17 }}>
                      <span className="text-amber">{latestCmp.deltas.baselineP95.toFixed(0)}ms</span>
                      <span className="text-muted" style={{ fontSize: 13 }}> → </span>
                      <span className="text-cyan">{latestCmp.deltas.hardenedP95.toFixed(0)}ms</span>
                    </div>
                  </div>
                </div>
                <div className="flex-between mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  <span>Cache Hit: <strong className="text-emerald">{(latestCmp.deltas.hardenedCacheHitRate * 100).toFixed(1)}%</strong></span>
                  <span>Retry Amp: <strong className="text-secondary">{latestCmp.deltas.hardenedRetryAmplification.toFixed(2)}x</strong></span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <span className="panel-title">
              <Activity size={14} className="text-cyan" />
              Recent Runs
            </span>
          </div>
          <div className="table-wrap">
            {recentRuns.length === 0 ? (
              <div className="empty-state" style={{ padding: '24px 12px' }}>
                No runs executed yet.
              </div>
            ) : (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Mode</th>
                    <th>Status</th>
                    <th>p95</th>
                  </tr>
                </thead>
                <tbody>
                  {recentRuns.map((r) => {
                    const sum = r.summary as { overallP95?: number } | null;
                    return (
                      <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => onSelectRun(r.id)}>
                        <td>
                          <div style={{ fontWeight: 500 }}>{r.label}</div>
                          <div className="mono text-muted" style={{ fontSize: 10 }}>{r.id}</div>
                        </td>
                        <td>
                          <span className={`badge ${r.mode === 'hardened' ? 'badge-ok' : r.mode === 'baseline' ? 'badge-warn' : 'badge-cyan'}`}>
                            {r.mode}
                          </span>
                        </td>
                        <td>
                          <span className={`badge ${r.status === 'completed' ? 'badge-ok' : r.status === 'running' ? 'badge-cyan' : 'badge-err'}`}>
                            {r.status}
                          </span>
                        </td>
                        <td className="mono text-amber">
                          {sum?.overallP95 !== undefined ? `${sum.overallP95.toFixed(1)}ms` : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
