import React from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

export interface ToastMessage {
  id: string;
  tone: 'ok' | 'err' | 'warn' | 'info';
  title: string;
  detail?: string;
}

export const ToastStack: React.FC<{
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
}> = ({ toasts, onDismiss }) => {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => {
        const Icon =
          t.tone === 'ok'
            ? CheckCircle2
            : t.tone === 'err'
              ? XCircle
              : t.tone === 'warn'
                ? AlertTriangle
                : Info;
        const cls =
          t.tone === 'ok'
            ? 'text-emerald'
            : t.tone === 'err'
              ? 'text-red'
              : t.tone === 'warn'
                ? 'text-amber'
                : 'text-cyan';
        return (
          <div key={t.id} className={`toast ${t.tone}`}>
            <Icon size={15} className={cls} style={{ flexShrink: 0, marginTop: 1 }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{t.title}</div>
              {t.detail && (
                <div style={{ color: 'var(--text-secondary)', fontSize: 11, marginTop: 2 }}>
                  {t.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ padding: 2 }}
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss notification"
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
};
