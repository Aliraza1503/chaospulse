import React, { useState } from 'react';
import {
  Dices,
  Flame,
  Gauge,
  Play,
  Shield,
  Sliders,
  Square,
  Target,
  Zap
} from 'lucide-react';
import {
  ChaosConfig,
  LoadProfile,
  ResilienceConfig,
  ScheduleConfig,
  TargetRecord
} from '../types';

type BuilderTab = 'run' | 'load' | 'chaos' | 'heal' | 'slo';

interface Props {
  targets: TargetRecord[];
  selectedTargetId: string;
  onSelectTarget: (id: string) => void;
  onOpenTargets: () => void;
  schedule: ScheduleConfig;
  onChangeSchedule: (s: ScheduleConfig) => void;
  chaos: ChaosConfig;
  onChangeChaos: (c: ChaosConfig) => void;
  resilience: ResilienceConfig;
  onChangeResilience: (r: ResilienceConfig) => void;
  seed: number;
  onChangeSeed: (seed: number) => void;
  runLabel: string;
  onChangeLabel: (label: string) => void;
  activeRunId: string | null;
  isBusy: boolean;
  onLaunchRun: (mode: 'baseline' | 'hardened' | 'custom') => void;
  onLaunchAbSpike: () => void;
  onStopRun: () => void;
}

export const ScenarioBuilder: React.FC<Props> = ({
  targets,
  selectedTargetId,
  onSelectTarget,
  onOpenTargets,
  schedule,
  onChangeSchedule,
  chaos,
  onChangeChaos,
  resilience,
  onChangeResilience,
  seed,
  onChangeSeed,
  runLabel,
  onChangeLabel,
  activeRunId,
  isBusy,
  onLaunchRun,
  onLaunchAbSpike,
  onStopRun
}) => {
  const [subTab, setSubTab] = useState<BuilderTab>('run');

  const setProfile = (profile: LoadProfile) => {
    onChangeSchedule({
      ...schedule,
      profile,
      baselineRps: schedule.baselineRps ?? 20,
      spikeRps: schedule.spikeRps ?? 90,
      spikeStartSec: schedule.spikeStartSec ?? Math.max(2, Math.round(schedule.durationSec * 0.3)),
      spikeDurationSec: schedule.spikeDurationSec ?? Math.max(2, Math.round(schedule.durationSec * 0.25)),
      startRps: schedule.startRps ?? 10,
      endRps: schedule.endRps ?? 80,
      steps: schedule.steps ?? [
        { atSec: 0, rps: 15 },
        { atSec: Math.round(schedule.durationSec * 0.33), rps: 45 },
        { atSec: Math.round(schedule.durationSec * 0.66), rps: 85 }
      ]
    });
  };

  const slo = schedule.slo ?? { availabilityTargetPct: 99.0, p95TargetMs: 150 };

  return (
    <aside className="panel" style={{ position: 'sticky', top: 72 }}>
      <div className="panel-header">
        <span className="panel-title">
          <Sliders size={14} className="text-cyan" />
          Scenario Builder
        </span>
        <span className="mono text-muted" style={{ fontSize: 10 }}>seed:{seed}</span>
      </div>

      {/* Compact 5-tab configurator */}
      <div className="builder-tabs" role="tablist">
        <button type="button" className={`builder-tab ${subTab === 'run' ? 'active' : ''}`} onClick={() => setSubTab('run')}>
          <Target size={13} /> Run
        </button>
        <button type="button" className={`builder-tab ${subTab === 'load' ? 'active' : ''}`} onClick={() => setSubTab('load')}>
          <Gauge size={13} /> Load
        </button>
        <button type="button" className={`builder-tab ${subTab === 'chaos' ? 'active' : ''}`} onClick={() => setSubTab('chaos')}>
          <Flame size={13} /> Chaos
        </button>
        <button type="button" className={`builder-tab ${subTab === 'heal' ? 'active' : ''}`} onClick={() => setSubTab('heal')}>
          <Shield size={13} /> Heal
        </button>
        <button type="button" className={`builder-tab ${subTab === 'slo' ? 'active' : ''}`} onClick={() => setSubTab('slo')}>
          <Zap size={13} /> SLO
        </button>
      </div>

      <div className="panel-body" style={{ minHeight: 280 }}>
        {subTab === 'run' && (
          <>
            <div className="section-label">
              <span>Target Endpoint</span>
              <button type="button" className="btn btn-ghost btn-sm" style={{ padding: '1px 6px' }} onClick={onOpenTargets}>
                Manage
              </button>
            </div>

            <div className="field">
              <label>Upstream Service</label>
              <select value={selectedTargetId} onChange={(e) => onSelectTarget(e.target.value)}>
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label>Experiment Label</label>
              <input
                type="text"
                value={runLabel}
                onChange={(e) => onChangeLabel(e.target.value)}
                placeholder="Flash Sale Spike Replay"
              />
            </div>

            <div className="field">
              <label>
                <span>Deterministic PRNG Seed</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ padding: '1px 6px', fontSize: 10 }}
                  onClick={() => onChangeSeed(Math.floor(Math.random() * 1_000_000_000))}
                >
                  <Dices size={11} /> Randomize
                </button>
              </label>
              <input
                type="number"
                className="mono-input"
                value={seed}
                min={0}
                onChange={(e) => onChangeSeed(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
              />
            </div>

            <div className="alert alert-info" style={{ fontSize: 11, marginTop: 12 }}>
              <span>
                <strong>Fault Mode:</strong> <code className="mono">{chaos.faultPlacement}</code>
                {chaos.spikeOnlyFaults ? ' (surge-only)' : ''} ·{' '}
                {resilience.circuitBreaker.enabled ? 'CB ON' : 'CB OFF'} ·{' '}
                {resilience.retryPolicy.enabled ? `Retry ${resilience.retryPolicy.maxRetries}x` : 'Retry OFF'} ·{' '}
                {resilience.cacheLayer.enabled ? 'Cache ON' : 'Cache OFF'}
              </span>
            </div>
          </>
        )}

        {subTab === 'load' && (
          <>
            <div className="section-label">Traffic Profile</div>
            <div className="field">
              <div className="segmented">
                {(['constant', 'ramp', 'spike', 'step'] as LoadProfile[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    className={schedule.profile === p ? 'active' : ''}
                    onClick={() => setProfile(p)}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            <div className="field-row">
              <div className="field">
                <label>Duration (s)</label>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={schedule.durationSec}
                  onChange={(e) =>
                    onChangeSchedule({ ...schedule, durationSec: Math.max(1, Math.min(120, Number(e.target.value) || 1)) })
                  }
                />
              </div>
              <div className="field">
                <label>Max Concurrency</label>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={schedule.concurrency}
                  onChange={(e) =>
                    onChangeSchedule({ ...schedule, concurrency: Math.max(1, Math.min(200, Number(e.target.value) || 1)) })
                  }
                />
              </div>
            </div>

            {schedule.profile === 'constant' && (
              <div className="field">
                <label>Target RPS <span className="mono text-cyan">{schedule.targetRps}</span></label>
                <input
                  type="range"
                  min={1}
                  max={400}
                  value={Math.min(400, schedule.targetRps)}
                  onChange={(e) => onChangeSchedule({ ...schedule, targetRps: Number(e.target.value) })}
                />
              </div>
            )}

            {schedule.profile === 'ramp' && (
              <div className="field-row">
                <div className="field">
                  <label>Start RPS</label>
                  <input
                    type="number"
                    min={1}
                    max={2000}
                    value={schedule.startRps ?? 10}
                    onChange={(e) => onChangeSchedule({ ...schedule, startRps: Number(e.target.value) || 1 })}
                  />
                </div>
                <div className="field">
                  <label>End RPS</label>
                  <input
                    type="number"
                    min={1}
                    max={2000}
                    value={schedule.endRps ?? 80}
                    onChange={(e) => onChangeSchedule({ ...schedule, endRps: Number(e.target.value) || 1 })}
                  />
                </div>
              </div>
            )}

            {schedule.profile === 'spike' && (
              <>
                <div className="field-row">
                  <div className="field">
                    <label>Baseline RPS</label>
                    <input
                      type="number"
                      min={1}
                      max={2000}
                      value={schedule.baselineRps ?? 20}
                      onChange={(e) => onChangeSchedule({ ...schedule, baselineRps: Number(e.target.value) || 1 })}
                    />
                  </div>
                  <div className="field">
                    <label>Spike RPS</label>
                    <input
                      type="number"
                      min={1}
                      max={2000}
                      value={schedule.spikeRps ?? 90}
                      onChange={(e) => onChangeSchedule({ ...schedule, spikeRps: Number(e.target.value) || 1 })}
                    />
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>Spike Start (s)</label>
                    <input
                      type="number"
                      min={0}
                      max={schedule.durationSec}
                      value={schedule.spikeStartSec ?? 5}
                      onChange={(e) => onChangeSchedule({ ...schedule, spikeStartSec: Number(e.target.value) || 0 })}
                    />
                  </div>
                  <div className="field">
                    <label>Spike Len (s)</label>
                    <input
                      type="number"
                      min={1}
                      max={schedule.durationSec}
                      value={schedule.spikeDurationSec ?? 5}
                      onChange={(e) => onChangeSchedule({ ...schedule, spikeDurationSec: Number(e.target.value) || 1 })}
                    />
                  </div>
                </div>
              </>
            )}

            {schedule.profile === 'step' && (
              <div className="field">
                <label>Stages (sec:rps)</label>
                <input
                  type="text"
                  className="mono-input"
                  value={(schedule.steps ?? []).map((s) => `${s.atSec}:${s.rps}`).join(', ')}
                  onChange={(e) => {
                    const parsed = e.target.value
                      .split(',')
                      .map((tok) => tok.trim().split(':'))
                      .filter((p) => p.length === 2 && !Number.isNaN(Number(p[0])) && !Number.isNaN(Number(p[1])))
                      .map(([a, r]) => ({ atSec: Math.max(0, Number(a)), rps: Math.max(0, Math.min(2000, Number(r))) }));
                    onChangeSchedule({ ...schedule, steps: parsed.length ? parsed : [{ atSec: 0, rps: schedule.targetRps }] });
                  }}
                />
              </div>
            )}

            <div className="field">
              <label>Arrival Jitter <span className="mono">{Math.round(schedule.arrivalJitterRatio * 100)}%</span></label>
              <input
                type="range"
                min={0}
                max={0.45}
                step={0.01}
                value={schedule.arrivalJitterRatio}
                onChange={(e) => onChangeSchedule({ ...schedule, arrivalJitterRatio: Number(e.target.value) })}
              />
            </div>
          </>
        )}

        {subTab === 'chaos' && (
          <>
            <div className="section-label">Fault Placement</div>
            <div className="field">
              <div className="segmented-2">
                <button
                  type="button"
                  className={chaos.faultPlacement === 'upstream' ? 'active' : ''}
                  onClick={() => onChangeChaos({ ...chaos, faultPlacement: 'upstream' })}
                >
                  Upstream (Healable)
                </button>
                <button
                  type="button"
                  className={chaos.faultPlacement === 'ingress' ? 'active' : ''}
                  onClick={() => onChangeChaos({ ...chaos, faultPlacement: 'ingress' })}
                >
                  Ingress (Edge Loss)
                </button>
              </div>
            </div>

            <div className="toggle-row">
              <div className="toggle-label">
                <span>Spike-Only Fault Surge</span>
                <span>Healthy outside spike window</span>
              </div>
              <button
                type="button"
                className={`switch ${chaos.spikeOnlyFaults ? 'on' : ''}`}
                onClick={() => onChangeChaos({ ...chaos, spikeOnlyFaults: !chaos.spikeOnlyFaults })}
              />
            </div>

            <div className="field">
              <label>Base Latency <span className="mono text-amber">{chaos.latencyMs}ms</span></label>
              <input type="range" min={0} max={500} step={5} value={chaos.latencyMs} onChange={(e) => onChangeChaos({ ...chaos, latencyMs: Number(e.target.value) })} />
            </div>
            <div className="field">
              <label>Gaussian Jitter (σ) <span className="mono text-amber">{chaos.jitterMs}ms</span></label>
              <input type="range" min={0} max={250} step={5} value={chaos.jitterMs} onChange={(e) => onChangeChaos({ ...chaos, jitterMs: Number(e.target.value) })} />
            </div>
            <div className="field">
              <label>HTTP 5xx Rate <span className="mono text-red">{Math.round(chaos.error5xxRate * 100)}%</span></label>
              <input type="range" min={0} max={0.9} step={0.01} value={chaos.error5xxRate} onChange={(e) => onChangeChaos({ ...chaos, error5xxRate: Number(e.target.value) })} />
            </div>
            <div className="field">
              <label>Malformed JSON Rate <span className="mono text-violet">{Math.round(chaos.malformedJsonRate * 100)}%</span></label>
              <input type="range" min={0} max={0.5} step={0.01} value={chaos.malformedJsonRate} onChange={(e) => onChangeChaos({ ...chaos, malformedJsonRate: Number(e.target.value) })} />
            </div>
            <div className="field">
              <label>TCP Reset Rate <span className="mono text-red">{Math.round(chaos.connectionResetRate * 100)}%</span></label>
              <input type="range" min={0} max={0.4} step={0.01} value={chaos.connectionResetRate} onChange={(e) => onChangeChaos({ ...chaos, connectionResetRate: Number(e.target.value) })} />
            </div>
          </>
        )}

        {subTab === 'heal' && (
          <>
            <div className="toggle-row">
              <div className="toggle-label">
                <span>Circuit Breaker</span>
                <span>Trip ≥{Math.round(resilience.circuitBreaker.failureThreshold * 100)}% · reset {(resilience.circuitBreaker.resetTimeoutMs / 1000).toFixed(1)}s</span>
              </div>
              <button
                type="button"
                className={`switch ${resilience.circuitBreaker.enabled ? 'on' : ''}`}
                onClick={() =>
                  onChangeResilience({
                    ...resilience,
                    circuitBreaker: { ...resilience.circuitBreaker, enabled: !resilience.circuitBreaker.enabled }
                  })
                }
              />
            </div>

            {resilience.circuitBreaker.enabled && (
              <div className="field-row" style={{ marginBottom: 6 }}>
                <div className="field">
                  <label>Trip %</label>
                  <input
                    type="number"
                    min={10}
                    max={100}
                    value={Math.round(resilience.circuitBreaker.failureThreshold * 100)}
                    onChange={(e) =>
                      onChangeResilience({
                        ...resilience,
                        circuitBreaker: {
                          ...resilience.circuitBreaker,
                          failureThreshold: Math.max(0.05, Math.min(1, (Number(e.target.value) || 35) / 100))
                        }
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>Reset (ms)</label>
                  <input
                    type="number"
                    min={500}
                    max={60000}
                    step={500}
                    value={resilience.circuitBreaker.resetTimeoutMs}
                    onChange={(e) =>
                      onChangeResilience({
                        ...resilience,
                        circuitBreaker: {
                          ...resilience.circuitBreaker,
                          resetTimeoutMs: Math.max(500, Math.min(60000, Number(e.target.value) || 3000))
                        }
                      })
                    }
                  />
                </div>
              </div>
            )}

            <div className="toggle-row">
              <div className="toggle-label">
                <span>Full-Jitter Retries</span>
                <span>Idempotency-gated · max {resilience.retryPolicy.maxRetries} retries</span>
              </div>
              <button
                type="button"
                className={`switch ${resilience.retryPolicy.enabled ? 'on' : ''}`}
                onClick={() =>
                  onChangeResilience({
                    ...resilience,
                    retryPolicy: { ...resilience.retryPolicy, enabled: !resilience.retryPolicy.enabled }
                  })
                }
              />
            </div>

            {resilience.retryPolicy.enabled && (
              <div className="field-row" style={{ marginBottom: 6 }}>
                <div className="field">
                  <label>Max Retries</label>
                  <input
                    type="number"
                    min={0}
                    max={5}
                    value={resilience.retryPolicy.maxRetries}
                    onChange={(e) =>
                      onChangeResilience({
                        ...resilience,
                        retryPolicy: {
                          ...resilience.retryPolicy,
                          maxRetries: Math.max(0, Math.min(5, Math.floor(Number(e.target.value) || 0)))
                        }
                      })
                    }
                  />
                </div>
                <div className="field">
                  <label>Base Delay (ms)</label>
                  <input
                    type="number"
                    min={5}
                    max={2000}
                    value={resilience.retryPolicy.baseDelayMs}
                    onChange={(e) =>
                      onChangeResilience({
                        ...resilience,
                        retryPolicy: {
                          ...resilience.retryPolicy,
                          baseDelayMs: Math.max(5, Math.min(5000, Number(e.target.value) || 40))
                        }
                      })
                    }
                  />
                </div>
              </div>
            )}

            <div className="toggle-row">
              <div className="toggle-label">
                <span>LRU + SWR + Stale-on-Open</span>
                <span>Single-flight coalescing</span>
              </div>
              <button
                type="button"
                className={`switch ${resilience.cacheLayer.enabled ? 'on' : ''}`}
                onClick={() =>
                  onChangeResilience({
                    ...resilience,
                    cacheLayer: { ...resilience.cacheLayer, enabled: !resilience.cacheLayer.enabled }
                  })
                }
              />
            </div>

            {resilience.cacheLayer.enabled && (
              <div className="field">
                <label>Cache TTL <span className="mono">{(resilience.cacheLayer.ttlMs / 1000).toFixed(1)}s</span></label>
                <input
                  type="range"
                  min={500}
                  max={30000}
                  step={500}
                  value={Math.min(30000, resilience.cacheLayer.ttlMs)}
                  onChange={(e) =>
                    onChangeResilience({
                      ...resilience,
                      cacheLayer: { ...resilience.cacheLayer, ttlMs: Number(e.target.value) }
                    })
                  }
                />
              </div>
            )}
          </>
        )}

        {subTab === 'slo' && (
          <>
            <div className="section-label">Service Level Objectives</div>
            <div className="field">
              <label>Availability Target <span className="mono text-emerald">{slo.availabilityTargetPct}%</span></label>
              <input
                type="number"
                step={0.1}
                min={50}
                max={99.99}
                value={slo.availabilityTargetPct}
                onChange={(e) =>
                  onChangeSchedule({
                    ...schedule,
                    slo: { ...slo, availabilityTargetPct: Math.max(50, Math.min(99.999, Number(e.target.value) || 99)) }
                  })
                }
              />
            </div>
            <div className="field">
              <label>p95 Latency Target (ms) <span className="mono text-amber">{slo.p95TargetMs}ms</span></label>
              <input
                type="number"
                min={10}
                max={10000}
                value={slo.p95TargetMs}
                onChange={(e) =>
                  onChangeSchedule({
                    ...schedule,
                    slo: { ...slo, p95TargetMs: Math.max(10, Math.min(60000, Number(e.target.value) || 150)) }
                  })
                }
              />
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.55, marginTop: 8 }}>
              Error budget and burn rate are calculated automatically from your live telemetry ticks and stamped on every run report.
            </div>
          </>
        )}
      </div>

      {/* Primary Action Dock */}
      <div className="builder-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={isBusy || !selectedTargetId}
          onClick={() =>
            onLaunchRun(
              resilience.circuitBreaker.enabled || resilience.cacheLayer.enabled || resilience.retryPolicy.enabled
                ? 'hardened'
                : 'baseline'
            )
          }
        >
          <Play size={13} />
          {isBusy ? 'Experiment Running…' : 'Launch Single Run'}
        </button>

        <button
          type="button"
          className="btn btn-emerald"
          disabled={isBusy || !selectedTargetId}
          onClick={onLaunchAbSpike}
        >
          <Zap size={13} />
          1-Click A/B Spike Runner
        </button>

        {activeRunId && (
          <button type="button" className="btn btn-danger" onClick={onStopRun}>
            <Square size={12} /> Stop Active Run
          </button>
        )}
      </div>
    </aside>
  );
};
