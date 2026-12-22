import React, { useState } from 'react';
import {
  CheckCircle2,
  Edit3,
  Lock,
  Plus,
  Radio,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
  XCircle
} from 'lucide-react';
import { TargetPingResult, TargetRecord } from '../types';

interface Props {
  targets: TargetRecord[];
  pingResults: Record<string, TargetPingResult>;
  onPingTarget: (id: string) => Promise<void>;
  onPingAll: () => Promise<void>;
  onCreateTarget: (payload: { name: string; baseUrl: string; method: string; expectJson: boolean }) => Promise<void>;
  onUpdateTarget: (
    id: string,
    payload: { name: string; baseUrl: string; method: string; expectJson: boolean }
  ) => Promise<void>;
  onDeleteTarget: (id: string) => Promise<void>;
  onRegisterLocals: () => Promise<void>;
  onSelectForRun: (id: string) => void;
}

export const TargetsPage: React.FC<Props> = ({
  targets,
  pingResults,
  onPingTarget,
  onPingAll,
  onCreateTarget,
  onUpdateTarget,
  onDeleteTarget,
  onRegisterLocals,
  onSelectForRun
}) => {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<TargetRecord | null>(null);
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:4001/orders');
  const [method, setMethod] = useState('GET');
  const [expectJson, setExpectJson] = useState(true);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [pingingAll, setPingingAll] = useState(false);

  const openCreate = () => {
    setEditing(null);
    setName('');
    setBaseUrl('http://127.0.0.1:4001/orders');
    setMethod('GET');
    setExpectJson(true);
    setFormErr(null);
    setModalOpen(true);
  };

  const openEdit = (t: TargetRecord) => {
    setEditing(t);
    setName(t.name);
    setBaseUrl(t.baseUrl);
    setMethod(t.method);
    setExpectJson(t.expectJson);
    setFormErr(null);
    setModalOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormErr(null);
    try {
      const payload = { name: name.trim(), baseUrl: baseUrl.trim(), method, expectJson };
      if (editing) {
        await onUpdateTarget(editing.id, payload);
      } else {
        await onCreateTarget(payload);
      }
      setModalOpen(false);
    } catch (err) {
      setFormErr(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePingAll = async () => {
    setPingingAll(true);
    try {
      await onPingAll();
    } finally {
      setPingingAll(false);
    }
  };

  return (
    <div className="page">
      <div className="flex-between wrap">
        <div>
          <h1 style={{ margin: 0, fontSize: 19, fontWeight: 700, letterSpacing: '-0.025em' }}>
            Upstream Targets &amp; Health
          </h1>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
            Register, probe, and verify SSRF-guarded HTTP endpoints before firing chaos traffic.
          </div>
        </div>

        <div className="inline-flex wrap">
          <button type="button" className="btn" onClick={onRegisterLocals}>
            <Sparkles size={13} className="text-cyan" /> Add Local Demo APIs
          </button>
          <button type="button" className="btn" disabled={pingingAll} onClick={handlePingAll}>
            <Radio size={13} className={pingingAll ? 'text-cyan' : ''} />
            {pingingAll ? 'Pinging…' : 'Ping All'}
          </button>
          <button type="button" className="btn btn-primary" onClick={openCreate}>
            <Plus size={13} /> New Target
          </button>
        </div>
      </div>

      {/* SSRF Policy Banner */}
      <div className="panel">
        <div className="panel-body" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '14px 16px' }}>
          <div className="empty-icon" style={{ width: 34, height: 34, marginBottom: 0, color: 'var(--emerald)', borderColor: 'var(--emerald-border)', background: 'var(--emerald-soft)' }}>
            <ShieldCheck size={16} />
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 8 }}>
              Dual-Layer SSRF &amp; Blast-Radius Guardrail
              <span className="badge badge-ok">ENFORCED</span>
            </div>
            <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 3 }}>
              Allows only <code className="mono">http/https</code> targeting loopback (<code className="mono">127.0.0.0/8</code>, <code className="mono">::1</code>), RFC1918 private networks, or allowlisted Docker service names.
              Blocks <code className="mono">169.254.0.0/16</code> cloud metadata, embedded credentials, redirects, and public IPs unless <code className="mono">CHAOSPULSE_ALLOW_PUBLIC=true</code>.
            </div>
          </div>
          <div className="inline-flex wrap" style={{ gap: 6 }}>
            <span className="badge badge-neutral"><Lock size={9} /> RPS ≤ 2000</span>
            <span className="badge badge-neutral">Conc ≤ 200</span>
            <span className="badge badge-neutral">Dur ≤ 120s</span>
          </div>
        </div>
      </div>

      {/* Target Cards Table */}
      <div className="panel">
        <div className="panel-header">
          <span className="panel-title">
            <Server size={14} className="text-cyan" />
            Registered Targets ({targets.length})
          </span>
        </div>
        <div className="table-wrap">
          {targets.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon"><Server size={18} /></div>
              <div>No upstream targets registered yet.</div>
              <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
                <Plus size={12} /> Add your first target
              </button>
            </div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Method</th>
                  <th>Base URL</th>
                  <th>Health</th>
                  <th>JSON Check</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {targets.map((t) => {
                  const ping = pingResults[t.id];
                  return (
                    <tr key={t.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{t.name}</div>
                        <div className="mono text-muted" style={{ fontSize: 10 }}>{t.id}</div>
                      </td>
                      <td>
                        <span className="badge badge-cyan">{t.method}</span>
                      </td>
                      <td className="mono text-secondary" style={{ fontSize: 11.5 }}>{t.baseUrl}</td>
                      <td>
                        {!ping ? (
                          <span className="badge badge-neutral">Unchecked</span>
                        ) : ping.reachable ? (
                          <span className="badge badge-ok">
                            <CheckCircle2 size={10} /> {ping.statusCode} · {ping.rttMs}ms
                          </span>
                        ) : (
                          <span className="badge badge-err" title={ping.error ?? 'Unreachable'}>
                            <XCircle size={10} /> Down
                          </span>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${t.expectJson ? 'badge-ok' : 'badge-neutral'}`}>
                          {t.expectJson ? 'Strict RFC8259' : 'Raw'}
                        </span>
                      </td>
                      <td>
                        <div className="inline-flex" style={{ justifyContent: 'flex-end', width: '100%' }}>
                          <button type="button" className="btn btn-sm" onClick={() => onPingTarget(t.id)}>
                            Ping
                          </button>
                          <button type="button" className="btn btn-sm btn-primary" onClick={() => onSelectForRun(t.id)}>
                            Load Test
                          </button>
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => openEdit(t)} title="Edit target">
                            <Edit3 size={12} />
                          </button>
                          <button type="button" className="btn btn-sm btn-danger" onClick={() => onDeleteTarget(t.id)} title="Delete target">
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {modalOpen && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <div className="panel-header">
              <span className="panel-title">{editing ? 'Edit Target' : 'Register Upstream Target'}</span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => setModalOpen(false)}>
                <X size={14} />
              </button>
            </div>
            <form className="panel-body" onSubmit={handleSubmit}>
              {formErr && <div className="alert alert-err" style={{ marginBottom: 12 }}>{formErr}</div>}
              <div className="field">
                <label>Display Name</label>
                <input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Orders API (Local)" required />
              </div>
              <div className="field">
                <label>Base URL (http:// or https://)</label>
                <input type="url" className="mono-input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required />
              </div>
              <div className="field-row">
                <div className="field">
                  <label>HTTP Method</label>
                  <select value={method} onChange={(e) => setMethod(e.target.value)}>
                    {['GET', 'POST', 'PUT', 'PATCH', 'HEAD', 'DELETE'].map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>Strict JSON Validation</label>
                  <div className="toggle-row" style={{ marginBottom: 0, padding: '6px 9px' }}>
                    <span style={{ fontSize: 11 }}>{expectJson ? 'Enabled' : 'Disabled'}</span>
                    <button
                      type="button"
                      className={`switch ${expectJson ? 'on' : ''}`}
                      onClick={() => setExpectJson(!expectJson)}
                    />
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
                <button type="button" className="btn" onClick={() => setModalOpen(false)}>Cancel</button>
                <button type="submit" className="btn btn-primary">{editing ? 'Save Changes' : 'Create Target'}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
