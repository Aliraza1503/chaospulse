import React from 'react';
import { ArrowRight, ShieldAlert, ShieldCheck, ShieldHalf } from 'lucide-react';
import { CircuitEvent, CircuitState, RunRecord, TelemetryPoint } from '../types';

interface Props {
  run: RunRecord | null;
  telemetry: TelemetryPoint[];
  events: CircuitEvent[];
}

export const CircuitBreakerHud: React.FC<Props> = ({ run, telemetry, events }) => {
  const latestPt = telemetry[telemetry.length - 1] ?? null;
  const latestEv = events[events.length - 1] ?? null;
  const state: CircuitState = latestPt?.breakerState ?? latestEv?.toState ?? 'CLOSED';

  const cbCfg = run?.resilienceConfig?.circuitBreaker;
  const thresholdPct = Math.round((cbCfg?.failureThreshold ?? 0.4) * 100);
  const enabled = Boolean(cbCfg?.enabled);

  // Rolling failure rate computed from the most recent 10 telemetry ticks
  const recent = telemetry.slice(-10);
  const recentSent = recent.reduce((acc, p) => acc + p.sent, 0);
  const recentFail = recent.reduce(
    (acc, p) => acc + p.err5xx + p.timeouts + p.connResets + p.badJson,
    0
  );
  const rollingFailureRate = recentSent > 0 ? (recentFail / recentSent) * 100 : 0;

  const StateIcon =
    state === 'OPEN' ? ShieldAlert : state === 'HALF_OPEN' ? ShieldHalf : ShieldCheck;

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <StateIcon size={14} className={state === 'OPEN' ? 'text-red' : state === 'HALF_OPEN' ? 'text-amber' : 'text-emerald'} />
          Circuit Breaker HUD
        </span>
        <span className={`badge ${enabled ? 'badge-ok' : 'badge-warn'}`}>
          {enabled ? 'ACTIVE' : 'BYPASSED'}
        </span>
      </div>

      <div className="panel-body">
        <div className="breaker-banner">
          <div>
            <div style={{ fontSize: 10, textTransform: 'uppercase', color: 'var(--text-muted)', letterSpacing: '0.06em', marginBottom: 4 }}>
              Breaker State
            </div>
            <div className={`breaker-badge ${state}`}>
              <span className={`dot ${state !== 'CLOSED' ? 'pulse' : ''}`} />
              {state}
            </div>
          </div>

          <div style={{ textAlign: 'right' }}>
            <div className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              Transitions: <strong className="text-cyan">{events.length}</strong>
            </div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Last probes OK: {latestEv?.probeSuccesses ?? 0} / {cbCfg?.halfOpenSuccessThreshold ?? 2}
            </div>
            <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Consec fails: {latestEv?.consecutiveFailures ?? 0} / {cbCfg?.consecutiveThreshold ?? 4}
            </div>
          </div>
        </div>

        {/* Rolling failure meter */}
        <div style={{ marginBottom: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}>
            <span className="text-muted">Rolling Failure Rate (last 10s)</span>
            <span className={`mono ${rollingFailureRate >= thresholdPct ? 'text-red' : 'text-emerald'}`}>
              {rollingFailureRate.toFixed(1)}% / trip {thresholdPct}%
            </span>
          </div>
          <div className="meter-track">
            <div
              className="meter-fill"
              style={{
                width: `${Math.min(100, rollingFailureRate)}%`,
                background:
                  rollingFailureRate >= thresholdPct
                    ? 'var(--red)'
                    : rollingFailureRate >= thresholdPct * 0.65
                      ? 'var(--amber)'
                      : 'var(--emerald)'
              }}
            />
            <div className="meter-threshold" style={{ left: `${Math.min(98, thresholdPct)}%` }} />
          </div>
        </div>

        {/* Transition Log */}
        <div className="section-label" style={{ marginTop: 8 }}>State Transition Log</div>
        {events.length === 0 ? (
          <div className="empty-state" style={{ padding: '16px 8px', fontSize: 11 }}>
            No breaker state transitions recorded for this run.
          </div>
        ) : (
          <div className="event-log">
            {[...events].reverse().map((ev) => (
              <div key={ev.id} className="event-item">
                <div>
                  <div className="inline-flex mono" style={{ fontWeight: 600 }}>
                    <span>{ev.fromState}</span>
                    <ArrowRight size={11} className="text-muted" />
                    <span
                      className={
                        ev.toState === 'OPEN'
                          ? 'text-red'
                          : ev.toState === 'HALF_OPEN'
                            ? 'text-amber'
                            : 'text-emerald'
                      }
                    >
                      {ev.toState}
                    </span>
                  </div>
                  <div style={{ color: 'var(--text-muted)', fontSize: 10, marginTop: 2 }}>{ev.reason}</div>
                </div>
                <div style={{ textAlign: 'right' }} className="mono">
                  <div style={{ color: 'var(--cyan)' }}>t={ev.elapsedSec.toFixed(1)}s</div>
                  <div style={{ color: 'var(--text-muted)', fontSize: 10 }}>
                    {(ev.failureRate * 100).toFixed(0)}% ({ev.sampleCount})
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
