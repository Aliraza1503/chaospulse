import React, { useMemo, useState } from 'react';
import { History, Search, Trash2 } from 'lucide-react';
import { RunRecord } from '../types';

interface Props {
  runs: RunRecord[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onDeleteRun: (runId: string) => void;
}

export const RunHistory: React.FC<Props> = ({ runs, selectedRunId, onSelectRun, onDeleteRun }) => {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [modeFilter, setModeFilter] = useState('all');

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
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <History size={14} className="text-cyan" />
          Run History ({filtered.length})
        </span>
        <div className="inline-flex">
          <div style={{ position: 'relative' }}>
            <Search size={12} style={{ position: 'absolute', left: 8, top: 8, color: 'var(--text-muted)' }} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search label or ID…"
              style={{ paddingLeft: 26, width: 190 }}
            />
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} style={{ width: 120 }}>
            <option value="all">All Status</option>
            <option value="completed">Completed</option>
            <option value="running">Running</option>
            <option value="stopped">Stopped</option>
            <option value="error">Error</option>
          </select>
          <select value={modeFilter} onChange={(e) => setModeFilter(e.target.value)} style={{ width: 115 }}>
            <option value="all">All Modes</option>
            <option value="baseline">Baseline</option>
            <option value="hardened">Hardened</option>
            <option value="custom">Custom</option>
          </select>
        </div>
      </div>

      <div className="panel-body" style={{ padding: 0, overflowX: 'auto' }}>
        {filtered.length === 0 ? (
          <div className="empty-state">No runs match the current filter.</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Run</th>
                <th>Mode</th>
                <th>Status</th>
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
                const sum = r.summary as { totalSent?: number; overallP95?: number } | null;
                const active = r.id === selectedRunId;
                return (
                  <tr
                    key={r.id}
                    onClick={() => onSelectRun(r.id)}
                    style={{ cursor: 'pointer', background: active ? 'rgba(6,182,212,0.08)' : undefined }}
                  >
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
  );
};
