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

  const recent = telemetry.slice(-10);
  const recentSent = recent.reduce((acc, p) => acc + p.sent, 0);
  const recentFail = recent.reduce(
    (acc, p) => acc + p.err5xx + p.timeouts + p.connResets + p.badJson,
    0
  );
  const rollingFailureRate = recentSent > 0 ? (recentFail / recentSent) * 100 : 0;

  const StateIcon =
    state === 'OPEN' ? ShieldAlert : state === 'HALF_OPEN' ? ShieldHalf : ShieldCheck;

  const activeColor = (node: CircuitState) =>
    node === 'CLOSED' ? '#10b981' : node === 'OPEN' ? '#f43f5e' : '#f59e0b';

  const nodeStyle = (node: CircuitState) => {
    const active = enabled && state === node;
    const color = activeColor(node);
    return {
      fill: active ? `${color}22` : '#0f131a',
      stroke: active ? color : 'rgba(255,255,255,0.14)',
      strokeWidth: active ? 2 : 1,
      textFill: active ? color : '#647084',
      active,
      color
    };
  };

  const closed = nodeStyle('CLOSED');
  const open = nodeStyle('OPEN');
  const half = nodeStyle('HALF_OPEN');

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <StateIcon
            size={14}
            className={
              !enabled
                ? 'text-muted'
                : state === 'OPEN'
                  ? 'text-red'
                  : state === 'HALF_OPEN'
                    ? 'text-amber'
                    : 'text-emerald'
            }
          />
          Circuit Breaker State Machine
        </span>
        <span className={`badge ${enabled ? 'badge-ok' : 'badge-warn'}`}>
          {enabled ? state : 'BYPASSED'}
        </span>
      </div>

      <div className="panel-body">
        <div className="breaker-svg-wrap">
          <svg viewBox="0 0 420 132" width="100%" height="132" role="img" aria-label="Circuit breaker state machine diagram">
            <defs>
              <marker id="arrowDim" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                <path d="M0,0 L6,3 L0,6 Z" fill="#64748b" />
              </marker>
              <marker id="arrowRed" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                <path d="M0,0 L6,3 L0,6 Z" fill="#f43f5e" />
              </marker>
              <marker id="arrowAmber" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                <path d="M0,0 L6,3 L0,6 Z" fill="#f59e0b" />
              </marker>
              <marker id="arrowGreen" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
                <path d="M0,0 L6,3 L0,6 Z" fill="#10b981" />
              </marker>
            </defs>

            <path
              d="M 116 60 L 164 60"
              stroke={latestEv?.fromState === 'CLOSED' && latestEv?.toState === 'OPEN' ? '#f43f5e' : '#475569'}
              strokeWidth={1.6}
              fill="none"
              markerEnd={latestEv?.fromState === 'CLOSED' && latestEv?.toState === 'OPEN' ? 'url(#arrowRed)' : 'url(#arrowDim)'}
            />
            <text x="140" y="51" textAnchor="middle" fill="#98a4b5" fontSize="8.5" fontFamily="JetBrains Mono, monospace">
              ≥{thresholdPct}%
            </text>

            <path
              d="M 262 60 L 304 60"
              stroke={latestEv?.fromState === 'OPEN' && latestEv?.toState === 'HALF_OPEN' ? '#f59e0b' : '#475569'}
              strokeWidth={1.6}
              strokeDasharray="3 2"
              fill="none"
              markerEnd={latestEv?.fromState === 'OPEN' && latestEv?.toState === 'HALF_OPEN' ? 'url(#arrowAmber)' : 'url(#arrowDim)'}
            />
            <text x="283" y="51" textAnchor="middle" fill="#98a4b5" fontSize="8.5" fontFamily="JetBrains Mono, monospace">
              {((cbCfg?.resetTimeoutMs ?? 3000) / 1000).toFixed(1)}s
            </text>

            <path
              d="M 355 84 Q 285 112 213 84"
              stroke={latestEv?.fromState === 'HALF_OPEN' && latestEv?.toState === 'OPEN' ? '#f43f5e' : '#475569'}
              strokeWidth={1.4}
              fill="none"
              markerEnd={latestEv?.fromState === 'HALF_OPEN' && latestEv?.toState === 'OPEN' ? 'url(#arrowRed)' : 'url(#arrowDim)'}
            />
            <text x="284" y="114" textAnchor="middle" fill="#98a4b5" fontSize="8.5" fontFamily="JetBrains Mono, monospace">
              probe fail
            </text>

            <path
              d="M 355 40 Q 210 10 66 40"
              stroke={latestEv?.fromState === 'HALF_OPEN' && latestEv?.toState === 'CLOSED' ? '#10b981' : '#475569'}
              strokeWidth={1.4}
              fill="none"
              markerEnd={latestEv?.fromState === 'HALF_OPEN' && latestEv?.toState === 'CLOSED' ? 'url(#arrowGreen)' : 'url(#arrowDim)'}
            />
            <text x="210" y="16" textAnchor="middle" fill="#98a4b5" fontSize="8.5" fontFamily="JetBrains Mono, monospace">
              {cbCfg?.halfOpenSuccessThreshold ?? 2} probes ok
            </text>

            {closed.active && (
              <rect x="12" y="37" width="104" height="46" rx="10" fill="none" stroke={closed.color} strokeWidth="2" opacity="0.45" className="breaker-node-glow" />
            )}
            <rect x="16" y="41" width="96" height="38" rx="8" fill={closed.fill} stroke={closed.stroke} strokeWidth={closed.strokeWidth} />
            <text x="64" y="64" textAnchor="middle" fill={closed.textFill} fontSize="11" fontWeight="700" fontFamily="JetBrains Mono, monospace">
              CLOSED
            </text>

            {open.active && (
              <rect x="162" y="37" width="102" height="46" rx="10" fill="none" stroke={open.color} strokeWidth="2" opacity="0.55" className="breaker-node-glow" />
            )}
            <rect x="166" y="41" width="94" height="38" rx="8" fill={open.fill} stroke={open.stroke} strokeWidth={open.strokeWidth} />
            <text x="213" y="64" textAnchor="middle" fill={open.textFill} fontSize="11" fontWeight="700" fontFamily="JetBrains Mono, monospace">
              OPEN
            </text>

            {half.active && (
              <rect x="303" y="37" width="105" height="46" rx="10" fill="none" stroke={half.color} strokeWidth="2" opacity="0.55" className="breaker-node-glow" />
            )}
            <rect x="307" y="41" width="97" height="38" rx="8" fill={half.fill} stroke={half.stroke} strokeWidth={half.strokeWidth} />
            <text x="355" y="64" textAnchor="middle" fill={half.textFill} fontSize="10.5" fontWeight="700" fontFamily="JetBrains Mono, monospace">
              HALF_OPEN
            </text>
          </svg>
        </div>

        <div className="field-row" style={{ marginBottom: 10 }}>
          <div style={{ background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 7, padding: '7px 10px' }}>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Transitions</div>
            <div className="mono text-cyan" style={{ fontSize: 16, fontWeight: 700 }}>{events.length}</div>
          </div>
          <div style={{ background: 'var(--bg-input)', border: '1px solid var(--border)', borderRadius: 7, padding: '7px 10px' }}>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Consec Fails</div>
            <div className="mono" style={{ fontSize: 16, fontWeight: 700 }}>
              {latestEv?.consecutiveFailures ?? 0} <span className="text-muted" style={{ fontSize: 11 }}>/ {cbCfg?.consecutiveThreshold ?? 4}</span>
            </div>
          </div>
        </div>

        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}>
            <span className="text-muted">Rolling Failure Rate (10s window)</span>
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

        <div className="section-label">State Transition Log</div>
        {events.length === 0 ? (
          <div className="empty-state" style={{ padding: '14px 8px', fontSize: 11 }}>
            {enabled
              ? 'No transitions yet — run the Brownout Recovery Drill or raise 5xx rate to trigger OPEN.'
              : 'Circuit breaker is bypassed for this run.'}
          </div>
        ) : (
          <div className="event-log">
            {[...events].reverse().map((ev) => (
              <div key={ev.id} className="event-item">
                <div style={{ minWidth: 0 }}>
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
                  <div style={{ color: 'var(--text-muted)', fontSize: 10, marginTop: 2, wordBreak: 'break-word' }}>
                    {ev.reason}
                  </div>
                </div>
                <div style={{ textAlign: 'right', flexShrink: 0 }} className="mono">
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
