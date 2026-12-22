import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Search } from 'lucide-react';

export interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  run: () => void;
}

interface Props {
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
}

export const CommandPalette: React.FC<Props> = ({ open, actions, onClose }) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        (a.hint ?? '').toLowerCase().includes(q)
    );
  }, [actions, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((i) => Math.min(filtered.length - 1, i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter' && filtered[activeIdx]) {
      filtered[activeIdx].run();
      onClose();
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="palette-card" onClick={(e) => e.stopPropagation()} onKeyDown={handleKeyDown}>
        <div style={{ position: 'relative' }}>
          <Search
            size={15}
            style={{ position: 'absolute', left: 16, top: 16, color: 'var(--text-muted)' }}
          />
          <input
            ref={inputRef}
            className="palette-input"
            style={{ paddingLeft: 42 }}
            placeholder="Jump to view, launch preset, ping targets…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        <div className="palette-list">
          {filtered.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>No matching commands.</div>
          ) : (
            filtered.map((a, idx) => (
              <button
                key={a.id}
                type="button"
                className={`palette-item ${idx === activeIdx ? 'selected' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  a.run();
                  onClose();
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  <span style={{ fontWeight: 500 }}>{a.label}</span>
                  <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    {a.group}{a.hint ? ` · ${a.hint}` : ''}
                  </span>
                </div>
                {idx === activeIdx && <CornerDownLeft size={13} />}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
