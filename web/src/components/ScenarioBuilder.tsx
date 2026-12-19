import React, { useState } from 'react';
import {
  Dices,
  Play,
  Plus,
  Shield,
  Square,
  X,
  Zap
} from 'lucide-react';
import {
  ChaosConfig,
  LoadProfile,
  ResilienceConfig,
  ScheduleConfig,
  TargetRecord
} from '../types';

interface Props {
  targets: TargetRecord[];
  selectedTargetId: string;
  onSelectTarget: (id: string) => void;
  onCreateTarget: (payload: { name: string; baseUrl: string; method: string; expectJson: boolean }) => Promise<void>;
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
  onCreateTarget,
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
  const [showAddTarget, setShowAddTarget] = useState(false);
  const [newName, setNewName] = useState('');
  const [newUrl, setNewUrl] = useState('http://127.0.0.1:4001/orders');
  const [newMethod, setNewMethod] = useState('GET');
  const [targetErr, setTargetErr] = useState<string | null>(null);

  const handleAddTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    setTargetErr(null);
    try {
      await onCreateTarget({
        name: newName.trim() || 'Custom Target',
        baseUrl: newUrl.trim(),
        method: newMethod,
        expectJson: true
      });
      setShowAddTarget(false);
      setNewName('');
    } catch (err) {
      setTargetErr(err instanceof Error ? err.message : String(err));
    }
  };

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

  return (
    <aside className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <Zap size={14} className="text-cyan" />
          Scenario Builder
        </span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => setShowAddTarget(true)}
          title="Register upstream target"
        >
          <Plus size={12} /> Target
        </button>
      </div>

      <div className="panel-body">
        {/* Target & Label */}
        <div className="section-label">Target &amp; Reproducibility</div>

        <div className="field">
          <label>Upstream Target</label>
          <select value={selectedTargetId} onChange={(e) => onSelectTarget(e.target.value)}>
            {targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field-row">
          <div className="field">
            <label>Run Label</label>
            <input
              type="text"
              value={runLabel}
              onChange={(e) => onChangeLabel(e.target.value)}
              placeholder="Spike stress test"
            />
          </div>
          <div className="field">
            <label>
              <span>PRNG Seed</span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ padding: '1px 5px', fontSize: 10 }}
                onClick={() => onChangeSeed(Math.floor(Math.random() * 1_000_000_000))}
                title="Randomize deterministic seed"
              >
                <Dices size={10} />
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
        </div>

        {/* Traffic Profile */}
        <div className="section-label">Traffic Schedule</div>

        <div className="field">
          <label>Load Profile</label>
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
            <label>Duration (s) <span className="mono">{schedule.durationSec}s</span></label>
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
            <label>Concurrency <span className="mono">{schedule.concurrency}</span></label>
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
              max={500}
              value={Math.min(500, schedule.targetRps)}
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
            <label>Step Stages (sec:rps, comma-separated)</label>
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

        {/* Chaos Fault Injection Sliders */}
        <div className="section-label">
          <span>Chaos Fault Proxy</span>
          <span className="mono text-red">INJECTION</span>
        </div>

        <div className="field">
          <label>Latency Base <span className="mono text-amber">{chaos.latencyMs}ms</span></label>
          <input
            type="range"
            min={0}
            max={500}
            step={5}
            value={chaos.latencyMs}
            onChange={(e) => onChangeChaos({ ...chaos, latencyMs: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label>Gaussian Jitter (σ) <span className="mono text-amber">{chaos.jitterMs}ms</span></label>
          <input
            type="range"
            min={0}
            max={250}
            step={5}
            value={chaos.jitterMs}
            onChange={(e) => onChangeChaos({ ...chaos, jitterMs: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label>HTTP 5xx Rate <span className="mono text-red">{Math.round(chaos.error5xxRate * 100)}%</span></label>
          <input
            type="range"
            min={0}
            max={0.8}
            step={0.01}
            value={chaos.error5xxRate}
            onChange={(e) => onChangeChaos({ ...chaos, error5xxRate: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label>Malformed JSON Rate <span className="mono text-amber">{Math.round(chaos.malformedJsonRate * 100)}%</span></label>
          <input
            type="range"
            min={0}
            max={0.5}
            step={0.01}
            value={chaos.malformedJsonRate}
            onChange={(e) => onChangeChaos({ ...chaos, malformedJsonRate: Number(e.target.value) })}
          />
        </div>

        <div className="field">
          <label>TCP Reset Rate <span className="mono text-red">{Math.round(chaos.connectionResetRate * 100)}%</span></label>
          <input
            type="range"
            min={0}
            max={0.4}
            step={0.01}
            value={chaos.connectionResetRate}
            onChange={(e) => onChangeChaos({ ...chaos, connectionResetRate: Number(e.target.value) })}
          />
        </div>

        {/* Self-Healing Resilience Toggles */}
        <div className="section-label">
          <span className="inline-flex"><Shield size={11} className="text-emerald" /> Self-Healing Pipeline</span>
        </div>

        <div className="toggle-row">
          <div className="toggle-label">
            <span>Circuit Breaker</span>
            <span>Sliding window {resilience.circuitBreaker.windowMs / 1000}s · trip ≥{Math.round(resilience.circuitBreaker.failureThreshold * 100)}%</span>
          </div>
          <button
            type="button"
            aria-label="Toggle circuit breaker"
            className={`switch ${resilience.circuitBreaker.enabled ? 'on' : ''}`}
            onClick={() =>
              onChangeResilience({
                ...resilience,
                circuitBreaker: { ...resilience.circuitBreaker, enabled: !resilience.circuitBreaker.enabled }
              })
            }
          />
        </div>

        <div className="toggle-row">
          <div className="toggle-label">
            <span>Full-Jitter Retry Policy</span>
            <span>Idempotency-gated · max {resilience.retryPolicy.maxRetries} retries</span>
          </div>
          <button
            type="button"
            aria-label="Toggle retry policy"
            className={`switch ${resilience.retryPolicy.enabled ? 'on' : ''}`}
            onClick={() =>
              onChangeResilience({
                ...resilience,
                retryPolicy: { ...resilience.retryPolicy, enabled: !resilience.retryPolicy.enabled }
              })
            }
          />
        </div>

        <div className="toggle-row">
          <div className="toggle-label">
            <span>LRU + SWR + Stale-on-Open</span>
            <span>TTL {resilience.cacheLayer.ttlMs / 1000}s · single-flight coalescing</span>
          </div>
          <button
            type="button"
            aria-label="Toggle cache layer"
            className={`switch ${resilience.cacheLayer.enabled ? 'on' : ''}`}
            onClick={() =>
              onChangeResilience({
                ...resilience,
                cacheLayer: { ...resilience.cacheLayer, enabled: !resilience.cacheLayer.enabled }
              })
            }
          />
        </div>

        {/* Actions */}
        <div className="btn-stack">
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
            {isBusy ? 'Run In Progress...' : 'Launch Load Run'}
          </button>

          <button
            type="button"
            className="btn btn-ab"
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
      </div>

      {showAddTarget && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <div className="panel-header">
              <span className="panel-title">Register Upstream Target</span>
              <button type="button" className="btn btn-sm" onClick={() => setShowAddTarget(false)}>
                <X size={12} />
              </button>
            </div>
            <form className="panel-body" onSubmit={handleAddTarget}>
              {targetErr && <div className="alert alert-err">{targetErr}</div>}
              <div className="field">
                <label>Display Name</label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Orders API (Local)"
                  required
                />
              </div>
              <div className="field">
                <label>Base URL (SSRF-guarded: loopback / RFC1918 / service names)</label>
                <input
                  type="url"
                  value={newUrl}
                  onChange={(e) => setNewUrl(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label>Method</label>
                <select value={newMethod} onChange={(e) => setNewMethod(e.target.value)}>
                  {['GET', 'POST', 'PUT', 'PATCH', 'HEAD'].map((m) => (
                    <option key={m} value={m}>{m}</option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
                <button type="button" className="btn" onClick={() => setShowAddTarget(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary">Save Target</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </aside>
  );
};
