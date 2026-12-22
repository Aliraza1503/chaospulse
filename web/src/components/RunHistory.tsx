import React, { useMemo, useState } from 'react';
import { GitCompare, History, Search, Trash2 } from 'lucide-react';
import { RunRecord } from '../types';

interface Props {
  runs: RunRecord[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onDeleteRun: (runId: string) => void;
  onComparePair: (baselineId: string, hardenedId: string) => void;
}

export const RunHistory: React.FC<Props> = ({
  runs,
  selectedRunId,
  onSelectRun,
  onDeleteRun,
  onComparePair
}) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [modeFilter, setModeFilter] = useState('all');
  const [checked, setChecked] = useState<string[]>([]);

  const toggleCheck = (id: string) => {
    setChecked((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 2) return [prev[1], id];
      return [...prev, id];
    });
  };

  const filtered = useMemo(
    () =>
      runs.filter((r) => {
        if (statusFilter !== 'all' && r.status !== statusFilter) return false;
        if (modeFilter !== 'all' && r.mode !== modeFilter) return false;
        if (search.trim()) {
          const q = search.toLowerCase();
          return r.label.toLowerCase().includes(q) || r.id.toLowerCase().includes(q);
        }
        return true;
      }),
    [runs, search, statusFilter, modeFilter]
  );

  return (
    <div className="page">
      <div className="flex-between wrap">
        <div>
          <h1 style={{ margin: 0, fontSize: 19, fontWeight: 700, letterSpacing: '-0.025em' }}>
            Run History ({filtered.length})
          </h1>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
            Click any row to inspect telemetry, or check any 2 completed runs to generate an instant A/B comparison.
          </div>
        </div>
        <div className="inline-flex wrap">
          <div style={{ position: 'relative' }}>
            <Search size={12} style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-muted)' }} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search label or ID…"
              style={{ paddingLeft: 28, width: 200 }}
            />
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: 125 }}>
            <option value="all">All Status</option>
            <option value="completed">Completed</option>
            <option value="running">Running</option>
            <option value="stopped">Stopped</option>
            <option value="error">Error</option>
          </select>
          <select value={modeFilter} onChange={(e) => setModeFilter(e.target.value)} style={{ width: 118 }}>
            <option value="all">All Modes</option>
            <option value="baseline">Baseline</option>
            <option value="hardened">Hardened</option>
            <option value="custom">Custom</option>
          </select>
        </div>
      </div>

      <div className="panel">
        <div className="table-wrap">
          {filtered.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon"><History size={18} /></div>
              <div>No runs match the current filter.</div>
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 38 }}>Cmp</th>
                  <th>Run</th>
                  <th>Mode</th>
                  <th>Status</th>
                  <th>SLO</th>
                  <th>Profile</th>
                  <th>Seed</th>
                  <th>Sent</th>
                  <th>p95</th>
                  <th>Engine</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filtered.map((r) => {
                  const sum = r.summary as {
                    totalSent?: number;
                    overallP95?: number;
                    analytics?: { slo?: { passed?: boolean } };
                  } | null;
                  const sloPassed = sum?.analytics?.slo?.passed;
                  const active = r.id === selectedRunId;
                  const isChecked = checked.includes(r.id);
                  return (
                    <tr
                      key={r.id}
                      onClick={() => onSelectRun(r.id)}
                      style={{ cursor: 'pointer', background: active ? 'rgba(34,211,238,0.06)' : undefined }}
                    >
                      <td onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => toggleCheck(r.id)}
                          aria-label={`Select ${r.id} for comparison`}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{r.label}</div>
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
                      <td>
                        {sloPassed === undefined ? (
                          <span className="text-muted mono">—</span>
                        ) : sloPassed ? (
                          <span className="badge badge-ok">PASS</span>
                        ) : (
                          <span className="badge badge-err">BURN</span>
                        )}
                      </td>
                      <td className="mono">{r.scheduleConfig.profile}</td>
                      <td className="mono text-muted">{r.seed ?? '—'}</td>
                      <td className="mono">{sum?.totalSent ?? '—'}</td>
                      <td className="mono text-amber">{sum?.overallP95 !== undefined ? `${sum.overallP95.toFixed(1)}ms` : '—'}</td>
                      <td className="mono text-muted" style={{ fontSize: 10 }}>{r.engineMode}</td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => onDeleteRun(r.id)}
                          title="Delete run"
                        >
                          <Trash2 size={11} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {checked.length === 2 && (
        <div className="floating-bar">
          <span className="mono" style={{ fontSize: 12 }}>
            Compare <strong className="text-cyan">{checked[0]}</strong> vs <strong className="text-emerald">{checked[1]}</strong>
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              onComparePair(checked[0], checked[1]);
              setChecked([]);
            }}
          >
            <GitCompare size={12} /> Compare Pair
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChecked([])}>
            Clear
          </button>
        </div>
      )}
    </div>
  );
};
