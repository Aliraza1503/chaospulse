import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  FileText,
  GitCompare,
  History,
  Radar
} from 'lucide-react';
import { CircuitBreakerHud } from './components/CircuitBreakerHud';
import { ComparisonMatrix } from './components/ComparisonMatrix';
import { DiagnosticReport } from './components/DiagnosticReport';
import { FaultTimeline } from './components/FaultTimeline';
import { LiveTelemetry } from './components/LiveTelemetry';
import { RunHistory } from './components/RunHistory';
import { ScenarioBuilder } from './components/ScenarioBuilder';
import { api } from './lib/api';
import { ChaosSocket } from './lib/socket';
import {
  AbComparisonRecord,
  ChaosConfig,
  CircuitEvent,
  HealthResponse,
  ResilienceConfig,
  RunAnalytics,
  RunRecord,
  ScheduleConfig,
  TargetRecord,
  TelemetryPoint
} from './types';

type Tab = 'live' | 'compare' | 'report' | 'history';

const DEFAULT_SCHEDULE: ScheduleConfig = {
  profile: 'spike',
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
  expectJson: true,
  arrivalJitterRatio: 0.05
};

const DEFAULT_CHAOS: ChaosConfig = {
  connectionResetRate: 0.02,
  latencyMs: 20,
  jitterMs: 15,
  error5xxRate: 0.18,
  malformedJsonRate: 0.02,
  upstreamTimeoutMs: 2500,
  retryAfterSec: 1
};

const DEFAULT_RESILIENCE: ResilienceConfig = {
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
};

export const App: React.FC = () => {
  const [tab, setTab] = useState<Tab>('live');
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [targets, setTargets] = useState<TargetRecord[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState('');
  const [schedule, setSchedule] = useState<ScheduleConfig>(DEFAULT_SCHEDULE);
  const [chaos, setChaos] = useState<ChaosConfig>(DEFAULT_CHAOS);
  const [resilience, setResilience] = useState<ResilienceConfig>(DEFAULT_RESILIENCE);
  const [seed, setSeed] = useState<number>(20261219);
  const [runLabel, setRunLabel] = useState<string>('Spike Stress Replay');

  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [selectedRun, setSelectedRun] = useState<RunRecord | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetryPoint[]>([]);
  const [circuitEvents, setCircuitEvents] = useState<CircuitEvent[]>([]);
  const [analytics, setAnalytics] = useState<RunAnalytics | null>(null);
  const [reportMarkdown, setReportMarkdown] = useState<string>('');

  const [comparisons, setComparisons] = useState<AbComparisonRecord[]>([]);
  const [selectedComparison, setSelectedComparison] = useState<AbComparisonRecord | null>(null);
  const [baselineTel, setBaselineTel] = useState<TelemetryPoint[]>([]);
  const [hardenedTel, setHardenedTel] = useState<TelemetryPoint[]>([]);
  const [activeAbStatus, setActiveAbStatus] = useState<string | null>(null);

  const selectedRunIdRef = useRef<string | null>(null);
  selectedRunIdRef.current = selectedRun?.id ?? null;

  const loadRunDetail = useCallback(async (runId: string) => {
    try {
      const detail = await api.getRun(runId);
      setSelectedRun(detail.run);
      setTelemetry(detail.telemetry);
      setCircuitEvents(detail.circuitEvents);
      setAnalytics(detail.analytics);
      const rep = await api.getRunReport(runId);
      setReportMarkdown(rep.markdown);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadComparisonDetail = useCallback(async (comparisonId: string) => {
    try {
      const detail = await api.getComparison(comparisonId);
      setSelectedComparison(detail.comparison);
      setBaselineTel(detail.baselineTelemetry);
      setHardenedTel(detail.hardenedTelemetry);
      setReportMarkdown(detail.comparison.reportMarkdown);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshLists = useCallback(async () => {
    const [hRes, tRes, rRes, cRes] = await Promise.all([
      api.getHealth(),
      api.listTargets(),
      api.listRuns({ limit: 100 }),
      api.listComparisons()
    ]);
    setHealth(hRes);
    setTargets(tRes.targets);
    setSelectedTargetId((prev) => prev || tRes.targets[0]?.id || '');
    setRuns(rRes.runs);
    setComparisons(cRes.comparisons);
    return { runs: rRes.runs, comparisons: cRes.comparisons };
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const { runs: initRuns, comparisons: initCmp } = await refreshLists();
        if (initRuns.length > 0) {
          await loadRunDetail(initRuns[0].id);
        }
        if (initCmp.length > 0) {
          await loadComparisonDetail(initCmp[0].id);
        }
      } catch (err) {
        setErrorBanner(`API connection failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }, [refreshLists, loadRunDetail, loadComparisonDetail]);

  useEffect(() => {
    const sock = new ChaosSocket();
    const unsubStatus = sock.onStatusChange(setWsConnected);
    const unsubMsg = sock.subscribe((msg) => {
      if (msg.event === 'run:started') {
        const run = msg.payload as RunRecord;
        setActiveRunId(run.id);
        setSelectedRun(run);
        setTelemetry([]);
        setCircuitEvents([]);
        setAnalytics(null);
        setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
      } else if (msg.event === 'run:tick') {
        const pt = msg.payload as TelemetryPoint;
        if (pt.runId === selectedRunIdRef.current) {
          setTelemetry((prev) => [...prev, pt]);
        }
      } else if (msg.event === 'run:circuit') {
        const ev = msg.payload as CircuitEvent;
        if (ev.runId === selectedRunIdRef.current) {
          setCircuitEvents((prev) => [...prev, ev]);
        }
      } else if (msg.event === 'run:completed') {
        const payload = msg.payload as { run: RunRecord; analytics: RunAnalytics };
        setActiveRunId((prev) => (prev === payload.run.id ? null : prev));
        setRuns((prev) => [payload.run, ...prev.filter((r) => r.id !== payload.run.id)]);
        if (payload.run.id === selectedRunIdRef.current) {
          setSelectedRun(payload.run);
          setAnalytics(payload.analytics);
          void api.getRunReport(payload.run.id).then((r) => setReportMarkdown(r.markdown));
        }
      } else if (msg.event === 'comparison:updated') {
        const payload = msg.payload as {
          comparisonId: string;
          status: string;
          phase?: string;
          comparison?: AbComparisonRecord;
          error?: string;
        };
        if (payload.status === 'running') {
          setActiveAbStatus(payload.phase ?? 'running');
        } else if (payload.status === 'completed' && payload.comparison) {
          setActiveAbStatus(null);
          setComparisons((prev) => [payload.comparison!, ...prev.filter((c) => c.id !== payload.comparison!.id)]);
          void loadComparisonDetail(payload.comparison.id);
          setTab('compare');
        } else if (payload.status === 'error') {
          setActiveAbStatus(null);
          setErrorBanner(payload.error ?? 'A/B spike runner failed');
        }
      }
    });
    sock.connect();
    return () => {
      unsubStatus();
      unsubMsg();
      sock.disconnect();
    };
  }, [loadComparisonDetail]);

  const handleLaunchRun = async (mode: 'baseline' | 'hardened' | 'custom') => {
    setErrorBanner(null);
    try {
      const { run } = await api.createRun({
        targetId: selectedTargetId,
        label: runLabel.trim() || `${mode} ${schedule.profile} run`,
        mode,
        seed,
        schedule,
        chaos,
        resilience
      });
      setSelectedRun(run);
      setActiveRunId(run.id);
      setTelemetry([]);
      setCircuitEvents([]);
      setAnalytics(null);
      setTab('live');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleLaunchAbSpike = async () => {
    setErrorBanner(null);
    try {
      setActiveAbStatus('baseline');
      const spikeSchedule: ScheduleConfig =
        schedule.profile === 'spike'
          ? schedule
          : {
              ...schedule,
              profile: 'spike',
              baselineRps: 20,
              spikeRps: 90,
              spikeStartSec: Math.max(2, Math.round(schedule.durationSec * 0.3)),
              spikeDurationSec: Math.max(2, Math.round(schedule.durationSec * 0.25))
            };
      const res = await api.launchAbSpike({
        targetId: selectedTargetId,
        seed,
        labelPrefix: runLabel.trim() || 'A/B Spike',
        schedule: spikeSchedule,
        chaos,
        hardenedResilience: resilience
      });
      setActiveRunId(res.baselineRun.id);
      setSelectedRun(res.baselineRun);
      setTelemetry([]);
      setCircuitEvents([]);
      setTab('live');
    } catch (err) {
      setActiveAbStatus(null);
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopRun = async () => {
    if (!activeRunId) return;
    try {
      await api.stopRun(activeRunId);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateTarget = async (payload: { name: string; baseUrl: string; method: string; expectJson: boolean }) => {
    const { target } = await api.createTarget(payload);
    setTargets((prev) => [...prev, target]);
    setSelectedTargetId(target.id);
  };

  const handleDeleteRun = async (runId: string) => {
    await api.deleteRun(runId);
    setRuns((prev) => prev.filter((r) => r.id !== runId));
    if (selectedRun?.id === runId) {
      setSelectedRun(null);
      setTelemetry([]);
      setCircuitEvents([]);
      setAnalytics(null);
      setReportMarkdown('');
    }
  };

  const isBusy = Boolean(activeRunId || activeAbStatus);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Radar size={18} />
          </div>
          <div>
            <div className="brand-title">
              ChaosPulse
              <span className="badge badge-cyan" style={{ fontSize: 9 }}>WAR ROOM</span>
            </div>
            <div className="brand-sub">Self-Healing API Chaos &amp; Load-Testing Sandbox</div>
          </div>
        </div>

        <nav className="nav-tabs" aria-label="Workspace views">
          <button type="button" className={`nav-tab ${tab === 'live' ? 'active' : ''}`} onClick={() => setTab('live')}>
            <Activity size={13} /> Live Telemetry
          </button>
          <button type="button" className={`nav-tab ${tab === 'compare' ? 'active' : ''}`} onClick={() => setTab('compare')}>
            <GitCompare size={13} /> A/B Matrix
          </button>
          <button type="button" className={`nav-tab ${tab === 'report' ? 'active' : ''}`} onClick={() => setTab('report')}>
            <FileText size={13} /> Diagnostic Report
          </button>
          <button type="button" className={`nav-tab ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
            <History size={13} /> Run History
          </button>
        </nav>

        <div className="topbar-status">
          <span className={`status-pill ${wsConnected ? 'ok' : 'err'}`}>
            <span className={`dot ${wsConnected ? 'pulse' : ''}`} />
            {wsConnected ? 'WS LIVE' : 'WS OFFLINE'}
          </span>
          <span className={`status-pill ${health?.engineMode === 'cpp' ? 'ok' : 'warn'}`}>
            ENGINE: {health?.engineMode === 'cpp' ? 'C++20' : 'NODE-FB'}
          </span>
        </div>
      </header>

      <main className="workspace">
        <ScenarioBuilder
          targets={targets}
          selectedTargetId={selectedTargetId}
          onSelectTarget={setSelectedTargetId}
          onCreateTarget={handleCreateTarget}
          schedule={schedule}
          onChangeSchedule={setSchedule}
          chaos={chaos}
          onChangeChaos={setChaos}
          resilience={resilience}
          onChangeResilience={setResilience}
          seed={seed}
          onChangeSeed={setSeed}
          runLabel={runLabel}
          onChangeLabel={setRunLabel}
          activeRunId={activeRunId}
          isBusy={isBusy}
          onLaunchRun={handleLaunchRun}
          onLaunchAbSpike={handleLaunchAbSpike}
          onStopRun={handleStopRun}
        />

        <section className="content-stack">
          {errorBanner && (
            <div className="alert alert-err">
              <span>{errorBanner}</span>
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: 'auto' }}
                onClick={() => setErrorBanner(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {activeAbStatus && (
            <div className="alert alert-info">
              <span className="dot pulse" />
              <span>
                <strong>1-Click A/B Spike Runner:</strong> running <code>{activeAbStatus}</code> phase with seed{' '}
                <code className="mono">{seed}</code>. Matrix opens automatically when both runs finish.
              </span>
            </div>
          )}

          {tab === 'live' && (
            <>
              <LiveTelemetry run={selectedRun} telemetry={telemetry} analytics={analytics} />
              <div className="two-col-grid">
                <CircuitBreakerHud run={selectedRun} telemetry={telemetry} events={circuitEvents} />
                <FaultTimeline telemetry={telemetry} />
              </div>
            </>
          )}

          {tab === 'compare' && (
            <ComparisonMatrix
              comparisons={comparisons}
              selectedComparison={selectedComparison}
              baselineTelemetry={baselineTel}
              hardenedTelemetry={hardenedTel}
              onSelectComparison={loadComparisonDetail}
              activeAbStatus={activeAbStatus}
            />
          )}

          {tab === 'report' && (
            <DiagnosticReport
              title={selectedComparison && tab === 'report' ? `Diagnostic Report (${selectedRun?.id ?? selectedComparison.id})` : 'Diagnostic Report'}
              markdown={reportMarkdown}
              runId={selectedRun?.id ?? null}
              comparisonId={selectedComparison && reportMarkdown === selectedComparison.reportMarkdown ? selectedComparison.id : null}
            />
          )}

          {tab === 'history' && (
            <RunHistory
              runs={runs}
              selectedRunId={selectedRun?.id ?? null}
              onSelectRun={(id) => {
                void loadRunDetail(id);
                setTab('live');
              }}
              onDeleteRun={handleDeleteRun}
            />
          )}
        </section>
      </main>
    </div>
  );
};

export default App;
