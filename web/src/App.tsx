import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  FileText,
  GitCompare,
  History,
  LayoutDashboard,
  Menu,
  Radar,
  Search,
  Server,
  Zap
} from 'lucide-react';
import { CircuitBreakerHud } from './components/CircuitBreakerHud';
import { CommandPalette, PaletteAction } from './components/CommandPalette';
import { ComparisonMatrix } from './components/ComparisonMatrix';
import { DiagnosticReport } from './components/DiagnosticReport';
import { FaultTimeline } from './components/FaultTimeline';
import { LiveTelemetry } from './components/LiveTelemetry';
import { OverviewPage } from './components/OverviewPage';
import { RunHistory } from './components/RunHistory';
import { ScenarioBuilder } from './components/ScenarioBuilder';
import { TargetsPage } from './components/TargetsPage';
import { ToastMessage, ToastStack } from './components/Toasts';
import { api } from './lib/api';
import { SCENARIO_PRESETS, ScenarioPreset } from './lib/presets';
import { ChaosSocket } from './lib/socket';
import {
  AbComparisonRecord,
  ChaosConfig,
  CircuitEvent,
  HealthResponse,
  OverviewResponse,
  ResilienceConfig,
  RunAnalytics,
  RunRecord,
  ScheduleConfig,
  TargetPingResult,
  TargetRecord,
  TelemetryPoint
} from './types';

type View = 'overview' | 'live' | 'compare' | 'report' | 'targets' | 'history';

const VIEW_TITLES: Record<View, { title: string; subtitle: string }> = {
  overview: { title: 'Overview', subtitle: 'Resilience lab summary & quick-launch presets' },
  live: { title: 'Live War Room', subtitle: 'Real-time 1 Hz telemetry, SVG breaker & live fault controls' },
  compare: { title: 'A/B Benchmarks', subtitle: 'Deterministic side-by-side baseline vs hardened deltas' },
  report: { title: 'Diagnostic Report', subtitle: 'Root-cause evidence, config patch & CLI replay' },
  targets: { title: 'Upstream Targets', subtitle: 'SSRF-guarded endpoint registry & live health checks' },
  history: { title: 'Run History', subtitle: 'Searchable archive with pairwise comparison' }
};

export const App: React.FC = () => {
  const [view, setView] = useState<View>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [targets, setTargets] = useState<TargetRecord[]>([]);
  const [pingResults, setPingResults] = useState<Record<string, TargetPingResult>>({});
  const [selectedTargetId, setSelectedTargetId] = useState('');

  const defaultPreset = SCENARIO_PRESETS[0];
  const [schedule, setSchedule] = useState<ScheduleConfig>(defaultPreset.schedule);
  const [chaos, setChaos] = useState<ChaosConfig>(defaultPreset.chaos);
  const [resilience, setResilience] = useState<ResilienceConfig>(defaultPreset.resilience);
  const [seed, setSeed] = useState<number>(defaultPreset.seed);
  const [runLabel, setRunLabel] = useState<string>(defaultPreset.name);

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

  const pushToast = useCallback((tone: ToastMessage['tone'], title: string, detail?: string) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, tone, title, detail }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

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

  const refreshAll = useCallback(async () => {
    const [hRes, ovRes, tRes, rRes, cRes] = await Promise.all([
      api.getHealth(),
      api.getOverview(),
      api.listTargets(),
      api.listRuns({ limit: 100 }),
      api.listComparisons()
    ]);
    setHealth(hRes);
    setOverview(ovRes);
    setTargets(tRes.targets);
    setSelectedTargetId((prev) => {
      if (prev && tRes.targets.some((t) => t.id === prev)) return prev;
      // Prefer a local loopback target when running outside Docker
      const local = tRes.targets.find((t) => t.baseUrl.includes('127.0.0.1'));
      return local?.id ?? tRes.targets[0]?.id ?? '';
    });
    setRuns(rRes.runs);
    setComparisons(cRes.comparisons);
    return { runs: rRes.runs, comparisons: cRes.comparisons };
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const { runs: initRuns, comparisons: initCmp } = await refreshAll();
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
  }, [refreshAll, loadRunDetail, loadComparisonDetail]);

  // Global Cmd+K / Ctrl+K listener
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // WebSocket live event stream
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
        pushToast('info', `Run started: ${run.label}`, `${run.mode} · seed=${run.seed ?? 'rand'}`);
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
        if (ev.toState === 'OPEN') {
          pushToast('err', 'Circuit breaker tripped OPEN', ev.reason);
        } else if (ev.toState === 'CLOSED') {
          pushToast('ok', 'Circuit breaker recovered CLOSED', ev.reason);
        }
      } else if (msg.event === 'run:chaos_updated') {
        const p = msg.payload as { runId: string; chaos: ChaosConfig };
        if (p.runId === selectedRunIdRef.current) {
          setChaos(p.chaos);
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
        void api.getOverview().then(setOverview);
        pushToast('ok', `Run ${payload.run.status}: ${payload.run.label}`, `p95 med ${payload.analytics.p95Median.toFixed(1)}ms`);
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
          void api.getOverview().then(setOverview);
          setView('compare');
          pushToast('ok', 'A/B Benchmark Ready', `seed=${payload.comparison.seed}`);
        } else if (payload.status === 'error') {
          setActiveAbStatus(null);
          setErrorBanner(payload.error ?? 'A/B spike runner failed');
          pushToast('err', 'A/B runner failed', payload.error);
        }
      }
    });
    sock.connect();
    return () => {
      unsubStatus();
      unsubMsg();
      sock.disconnect();
    };
  }, [loadComparisonDetail, pushToast]);

  const navigate = (v: View) => {
    setView(v);
    setMobileNavOpen(false);
  };

  const handleLaunchRun = useCallback(
    async (mode: 'baseline' | 'hardened' | 'custom', overrideTargetId?: string, overrideCfg?: {
      label: string;
      seed: number;
      schedule: ScheduleConfig;
      chaos: ChaosConfig;
      resilience: ResilienceConfig;
    }) => {
      setErrorBanner(null);
      const tId = overrideTargetId ?? selectedTargetId;
      if (!tId) {
        pushToast('warn', 'No target selected', 'Add an upstream target first.');
        return;
      }
      try {
        const cfg = overrideCfg ?? { label: runLabel.trim() || `${mode} run`, seed, schedule, chaos, resilience };
        const { run } = await api.createRun({ targetId: tId, mode, ...cfg });
        setSelectedRun(run);
        setActiveRunId(run.id);
        setTelemetry([]);
        setCircuitEvents([]);
        setAnalytics(null);
        setView('live');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorBanner(msg);
        pushToast('err', 'Failed to launch run', msg);
      }
    },
    [selectedTargetId, runLabel, seed, schedule, chaos, resilience, pushToast]
  );

  const handleLaunchAbSpike = useCallback(
    async (overrideTargetId?: string, overrideCfg?: {
      label: string;
      seed: number;
      schedule: ScheduleConfig;
      chaos: ChaosConfig;
      resilience: ResilienceConfig;
    }) => {
      setErrorBanner(null);
      const tId = overrideTargetId ?? selectedTargetId;
      if (!tId) {
        pushToast('warn', 'No target selected', 'Add an upstream target first.');
        return;
      }
      try {
        const cfg = overrideCfg ?? { label: runLabel.trim() || 'A/B Spike', seed, schedule, chaos, resilience };
        setActiveAbStatus('baseline');
        const spikeSchedule: ScheduleConfig =
          cfg.schedule.profile === 'spike' || cfg.schedule.profile === 'ramp' || cfg.schedule.profile === 'constant'
            ? cfg.schedule
            : { ...cfg.schedule, profile: 'spike', baselineRps: 20, spikeRps: 90, spikeStartSec: 5, spikeDurationSec: 5 };
        const res = await api.launchAbSpike({
          targetId: tId,
          seed: cfg.seed,
          labelPrefix: cfg.label,
          schedule: spikeSchedule,
          chaos: cfg.chaos,
          hardenedResilience: cfg.resilience
        });
        setActiveRunId(res.baselineRun.id);
        setSelectedRun(res.baselineRun);
        setTelemetry([]);
        setCircuitEvents([]);
        setView('live');
      } catch (err) {
        setActiveAbStatus(null);
        const msg = err instanceof Error ? err.message : String(err);
        setErrorBanner(msg);
        pushToast('err', 'Failed to start A/B runner', msg);
      }
    },
    [selectedTargetId, runLabel, seed, schedule, chaos, resilience, pushToast]
  );

  const handleApplyPreset = useCallback(
    (preset: ScenarioPreset, autoRunAb: boolean) => {
      setSchedule(preset.schedule);
      setChaos(preset.chaos);
      setResilience(preset.resilience);
      setSeed(preset.seed);
      setRunLabel(preset.name);

      // Smart target match (prefers local 127.0.0.1 target if available!)
      let chosenTarget = selectedTargetId;
      if (preset.preferTargetSubstring) {
        const sub = preset.preferTargetSubstring.toLowerCase();
        const localMatch = targets.find(
          (t) => t.baseUrl.includes('127.0.0.1') && t.baseUrl.toLowerCase().includes(sub)
        );
        const anyMatch = targets.find((t) => t.baseUrl.toLowerCase().includes(sub));
        chosenTarget = localMatch?.id ?? anyMatch?.id ?? selectedTargetId;
        if (chosenTarget) setSelectedTargetId(chosenTarget);
      }

      if (autoRunAb) {
        void handleLaunchAbSpike(chosenTarget, {
          label: preset.name,
          seed: preset.seed,
          schedule: preset.schedule,
          chaos: preset.chaos,
          resilience: preset.resilience
        });
      } else {
        setView('live');
        pushToast('info', `Loaded preset: ${preset.name}`, 'Adjust sliders in Scenario Builder and launch.');
      }
    },
    [selectedTargetId, targets, handleLaunchAbSpike, pushToast]
  );

  const handleLiveChaosPatch = async (patch: Partial<ChaosConfig>) => {
    if (!activeRunId) return;
    try {
      const res = await api.patchRunChaos(activeRunId, patch);
      setChaos(res.chaos);
      pushToast('warn', 'Live chaos updated', `5xx=${Math.round(res.chaos.error5xxRate * 100)}% · lat=${res.chaos.latencyMs}ms · rst=${Math.round(res.chaos.connectionResetRate * 100)}%`);
    } catch (err) {
      pushToast('err', 'Chaos patch failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopRun = async () => {
    if (!activeRunId) return;
    try {
      await api.stopRun(activeRunId);
      pushToast('warn', 'Stop requested', `Draining active sockets for ${activeRunId}`);
    } catch (err) {
      pushToast('err', 'Stop failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handlePingTarget = async (id: string) => {
    const res = await api.pingTarget(id);
    setPingResults((prev) => ({
      ...prev,
      [id]: { reachable: res.reachable, statusCode: res.statusCode, rttMs: res.rttMs, error: res.error }
    }));
    pushToast(
      res.reachable ? 'ok' : 'err',
      res.reachable ? `Target healthy (${res.statusCode})` : 'Target unreachable',
      res.reachable ? `RTT ${res.rttMs}ms` : res.error ?? undefined
    );
  };

  const handlePingAll = async () => {
    const { results } = await api.pingAllTargets();
    setPingResults(results);
    const up = Object.values(results).filter((r) => r.reachable).length;
    pushToast(up > 0 ? 'ok' : 'warn', `Pinged ${Object.keys(results).length} targets`, `${up} reachable`);
  };

  const handleCreateTarget = async (payload: { name: string; baseUrl: string; method: string; expectJson: boolean }) => {
    const { target } = await api.createTarget(payload);
    setTargets((prev) => [...prev, target]);
    setSelectedTargetId(target.id);
    pushToast('ok', 'Target registered', target.baseUrl);
  };

  const handleUpdateTarget = async (
    id: string,
    payload: { name: string; baseUrl: string; method: string; expectJson: boolean }
  ) => {
    const { target } = await api.updateTarget(id, payload);
    setTargets((prev) => prev.map((t) => (t.id === id ? target : t)));
    pushToast('ok', 'Target updated', target.name);
  };

  const handleDeleteTarget = async (id: string) => {
    await api.deleteTarget(id);
    setTargets((prev) => prev.filter((t) => t.id !== id));
    void api.getOverview().then(setOverview);
    pushToast('info', 'Target removed');
  };

  const handleRegisterLocals = async () => {
    const res = await api.registerLocalTargets();
    setTargets(res.targets);
    const firstLocal = res.targets.find((t) => t.baseUrl.includes('127.0.0.1:4001'));
    if (firstLocal) setSelectedTargetId(firstLocal.id);
    pushToast('ok', res.created.length > 0 ? `Added ${res.created.length} local demo APIs` : 'Local demo APIs already registered');
    void handlePingAll();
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
    void api.getOverview().then(setOverview);
    pushToast('info', 'Run deleted', runId);
  };

  const handleComparePair = async (baselineId: string, hardenedId: string) => {
    try {
      const { comparison } = await api.pairComparison(baselineId, hardenedId);
      setComparisons((prev) => [comparison, ...prev]);
      await loadComparisonDetail(comparison.id);
      setView('compare');
      pushToast('ok', 'Custom A/B comparison generated', `${baselineId} vs ${hardenedId}`);
    } catch (err) {
      pushToast('err', 'Comparison failed', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteComparison = async (id: string) => {
    await api.deleteComparison(id);
    const next = comparisons.filter((c) => c.id !== id);
    setComparisons(next);
    if (selectedComparison?.id === id) {
      if (next.length > 0) {
        await loadComparisonDetail(next[0].id);
      } else {
        setSelectedComparison(null);
        setBaselineTel([]);
        setHardenedTel([]);
      }
    }
    void api.getOverview().then(setOverview);
    pushToast('info', 'Comparison deleted', id);
  };

  const isBusy = Boolean(activeRunId || activeAbStatus);

  const paletteActions = useMemo<PaletteAction[]>(
    () => [
      { id: 'nav-overview', group: 'Navigate', label: 'Overview', run: () => navigate('overview') },
      { id: 'nav-live', group: 'Navigate', label: 'Live War Room', run: () => navigate('live') },
      { id: 'nav-compare', group: 'Navigate', label: 'A/B Benchmarks', run: () => navigate('compare') },
      { id: 'nav-report', group: 'Navigate', label: 'Diagnostic Report', run: () => navigate('report') },
      { id: 'nav-targets', group: 'Navigate', label: 'Upstream Targets', run: () => navigate('targets') },
      { id: 'nav-history', group: 'Navigate', label: 'Run History', run: () => navigate('history') },
      { id: 'act-ab', group: 'Actions', label: 'Run 1-Click A/B Spike Runner', hint: `seed=${seed}`, run: () => void handleLaunchAbSpike() },
      { id: 'act-ping', group: 'Actions', label: 'Ping All Upstream Targets', run: () => void handlePingAll() },
      { id: 'act-local', group: 'Actions', label: 'Register Local Demo APIs', run: () => void handleRegisterLocals() },
      ...SCENARIO_PRESETS.map((p) => ({
        id: `preset-${p.id}`,
        group: 'Presets',
        label: `Run ${p.name} (A/B)`,
        hint: p.badge,
        run: () => handleApplyPreset(p, true)
      }))
    ],
    [seed, handleLaunchAbSpike, handleApplyPreset]
  );

  const meta = VIEW_TITLES[view];

  return (
    <div className="shell">
      {/* Left Navigation Sidebar */}
      <aside className={`sidebar ${mobileNavOpen ? 'open' : ''}`}>
        <div className="brand-lockup">
          <div className="brand-icon">
            <Radar size={17} />
          </div>
          <div>
            <div className="brand-name">ChaosPulse</div>
            <div className="brand-tag">resilience lab v1.0</div>
          </div>
        </div>

        <div className="nav-section-label">Workspace</div>
        <nav className="sidebar-nav" aria-label="Main navigation">
          <button type="button" className={`sidebar-item ${view === 'overview' ? 'active' : ''}`} onClick={() => navigate('overview')}>
            <span className="inline-flex"><LayoutDashboard size={15} /> Overview</span>
          </button>
          <button type="button" className={`sidebar-item ${view === 'live' ? 'active' : ''}`} onClick={() => navigate('live')}>
            <span className="inline-flex"><Activity size={15} /> War Room</span>
            {activeRunId && <span className="dot pulse text-cyan" />}
          </button>
          <button type="button" className={`sidebar-item ${view === 'compare' ? 'active' : ''}`} onClick={() => navigate('compare')}>
            <span className="inline-flex"><GitCompare size={15} /> A/B Studio</span>
            <span className="nav-count">{comparisons.length}</span>
          </button>
          <button type="button" className={`sidebar-item ${view === 'report' ? 'active' : ''}`} onClick={() => navigate('report')}>
            <span className="inline-flex"><FileText size={15} /> Reports</span>
          </button>

          <div className="nav-section-label">Registry</div>
          <button type="button" className={`sidebar-item ${view === 'targets' ? 'active' : ''}`} onClick={() => navigate('targets')}>
            <span className="inline-flex"><Server size={15} /> Targets</span>
            <span className="nav-count">{targets.length}</span>
          </button>
          <button type="button" className={`sidebar-item ${view === 'history' ? 'active' : ''}`} onClick={() => navigate('history')}>
            <span className="inline-flex"><History size={15} /> Run History</span>
            <span className="nav-count">{runs.length}</span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <button type="button" className="cmd-trigger" onClick={() => setPaletteOpen(true)}>
            <span className="inline-flex"><Search size={13} /> Quick actions</span>
            <span className="kbd">⌘K</span>
          </button>
          <div className="sidebar-meta">
            <div className="flex-between" style={{ fontSize: 10.5 }}>
              <span className="text-muted">WebSocket</span>
              <span className={`mono ${wsConnected ? 'text-emerald' : 'text-red'}`}>
                {wsConnected ? 'CONNECTED' : 'OFFLINE'}
              </span>
            </div>
            <div className="flex-between" style={{ fontSize: 10.5 }}>
              <span className="text-muted">Engine</span>
              <span className={`mono ${health?.engineMode === 'cpp' ? 'text-emerald' : 'text-amber'}`}>
                {health?.engineMode === 'cpp' ? 'C++20 NATIVE' : 'NODE-FALLBACK'}
              </span>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="main-area">
        <header className="topbar">
          <div className="topbar-title-wrap">
            <button
              type="button"
              className="btn btn-sm btn-ghost mobile-menu-btn"
              onClick={() => setMobileNavOpen((o) => !o)}
              aria-label="Toggle menu"
            >
              <Menu size={16} />
            </button>
            <span className="topbar-title">{meta.title}</span>
            <span className="topbar-crumb">{meta.subtitle}</span>
          </div>

          <div className="topbar-actions">
            <span className={`status-pill ${wsConnected ? 'ok' : 'err'}`}>
              <span className={`dot ${wsConnected ? 'pulse' : ''}`} />
              {wsConnected ? 'LIVE' : 'DISCONNECTED'}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-emerald"
              disabled={isBusy || !selectedTargetId}
              onClick={() => void handleLaunchAbSpike()}
            >
              <Zap size={12} /> Run A/B Spike
            </button>
          </div>
        </header>

        {errorBanner && (
          <div style={{ padding: '14px 24px 0', maxWidth: 1480, width: '100%', margin: '0 auto' }}>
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
          </div>
        )}

        {view === 'overview' && (
          <OverviewPage
            overview={overview}
            engineMode={health?.engineMode ?? 'node-fallback'}
            isBusy={isBusy}
            onApplyPreset={handleApplyPreset}
            onOpenWarRoom={() => navigate('live')}
            onOpenTargets={() => navigate('targets')}
            onSelectRun={(id) => {
              void loadRunDetail(id);
              navigate('live');
            }}
            onOpenComparison={(id) => {
              void loadComparisonDetail(id);
              navigate('compare');
            }}
          />
        )}

        {view === 'live' && (
          <div className="page">
            <div className="war-room-grid">
              <ScenarioBuilder
                targets={targets}
                selectedTargetId={selectedTargetId}
                onSelectTarget={setSelectedTargetId}
                onOpenTargets={() => navigate('targets')}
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
                onLaunchRun={(m) => void handleLaunchRun(m)}
                onLaunchAbSpike={() => void handleLaunchAbSpike()}
                onStopRun={() => void handleStopRun()}
              />

              <div className="stack">
                <LiveTelemetry
                  run={selectedRun}
                  telemetry={telemetry}
                  analytics={analytics}
                  activeRunId={activeRunId}
                  activeAbStatus={activeAbStatus}
                  onLiveChaosPatch={(p) => void handleLiveChaosPatch(p)}
                />
                <div className="two-col">
                  <CircuitBreakerHud run={selectedRun} telemetry={telemetry} events={circuitEvents} />
                  <FaultTimeline telemetry={telemetry} />
                </div>
              </div>
            </div>
          </div>
        )}

        {view === 'compare' && (
          <ComparisonMatrix
            comparisons={comparisons}
            selectedComparison={selectedComparison}
            baselineTelemetry={baselineTel}
            hardenedTelemetry={hardenedTel}
            onSelectComparison={(id) => void loadComparisonDetail(id)}
            onDeleteComparison={(id) => void handleDeleteComparison(id)}
            activeAbStatus={activeAbStatus}
          />
        )}

        {view === 'report' && (
          <DiagnosticReport
            title={
              selectedComparison && reportMarkdown === selectedComparison.reportMarkdown
                ? `Diagnostic Report · ${selectedComparison.id}`
                : selectedRun
                  ? `Diagnostic Report · ${selectedRun.label}`
                  : 'Diagnostic Report'
            }
            markdown={reportMarkdown}
            run={selectedRun}
            comparisonId={
              selectedComparison && reportMarkdown === selectedComparison.reportMarkdown
                ? selectedComparison.id
                : null
            }
            onCopied={(label) => pushToast('ok', label)}
          />
        )}

        {view === 'targets' && (
          <TargetsPage
            targets={targets}
            pingResults={pingResults}
            onPingTarget={handlePingTarget}
            onPingAll={handlePingAll}
            onCreateTarget={handleCreateTarget}
            onUpdateTarget={handleUpdateTarget}
            onDeleteTarget={handleDeleteTarget}
            onRegisterLocals={handleRegisterLocals}
            onSelectForRun={(id) => {
              setSelectedTargetId(id);
              navigate('live');
              pushToast('info', 'Target selected in War Room');
            }}
          />
        )}

        {view === 'history' && (
          <RunHistory
            runs={runs}
            selectedRunId={selectedRun?.id ?? null}
            onSelectRun={(id) => {
              void loadRunDetail(id);
              navigate('live');
            }}
            onDeleteRun={(id) => void handleDeleteRun(id)}
            onComparePair={(b, h) => void handleComparePair(b, h)}
          />
        )}
      </div>

      <CommandPalette
        open={paletteOpen}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
};

export default App;
