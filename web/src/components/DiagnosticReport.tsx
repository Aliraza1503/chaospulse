import React, { useState } from 'react';
import { Check, Copy, Download, FileText } from 'lucide-react';
import { api } from '../lib/api';

interface Props {
  title: string;
  markdown: string;
  runId: string | null;
  comparisonId?: string | null;
}

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={idx}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function SafeMarkdownView({ markdown }: { markdown: string }) {
  const lines = markdown.split('\n');
  const nodes: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      nodes.push(
        <pre key={`code-${i}`}>
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    if (line.startsWith('|') && i + 1 < lines.length && lines[i + 1].includes('---')) {
      const headers = line.split('|').slice(1, -1).map((c) => c.trim());
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].startsWith('|')) {
        bodyRows.push(lines[i].split('|').slice(1, -1).map((c) => c.trim()));
        i += 1;
      }
      nodes.push(
        <table key={`tbl-${i}`} className="data-table" style={{ marginBottom: 12 }}>
          <thead>
            <tr>{headers.map((h, hi) => <th key={hi}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {bodyRows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => (
                  <td key={ci}>{renderInline(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
      continue;
    }

    if (line.startsWith('# ')) {
      nodes.push(<h1 key={`h1-${i}`}>{line.slice(2)}</h1>);
    } else if (line.startsWith('## ')) {
      nodes.push(<h2 key={`h2-${i}`}>{line.slice(3)}</h2>);
    } else if (line.startsWith('> ')) {
      nodes.push(<blockquote key={`bq-${i}`}>{renderInline(line.slice(2))}</blockquote>);
    } else if (line.startsWith('- [x] ') || line.startsWith('- [ ] ')) {
      const checked = line.startsWith('- [x] ');
      nodes.push(
        <div key={`chk-${i}`} className="md-check">
          <span className={`badge ${checked ? 'badge-ok' : 'badge-warn'}`}>{checked ? 'PASS' : 'GAP'}</span>
          <span>{renderInline(line.slice(6))}</span>
        </div>
      );
    } else if (line.startsWith('- ')) {
      nodes.push(
        <div key={`li-${i}`} style={{ paddingLeft: 12, fontSize: 12, marginBottom: 2 }}>
          • {renderInline(line.slice(2))}
        </div>
      );
    } else if (line.trim() !== '') {
      nodes.push(<p key={`p-${i}`} style={{ margin: '6px 0' }}>{renderInline(line)}</p>);
    }

    i += 1;
  }

  return <div className="md-view">{nodes}</div>;
}

export const DiagnosticReport: React.FC<Props> = ({ title, markdown, runId, comparisonId }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(markdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadMd = () => {
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${comparisonId ?? runId ?? 'chaospulse-report'}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportBase = comparisonId
    ? `/api/comparisons/${comparisonId}/report`
    : runId
      ? `/api/runs/${runId}/report`
      : null;

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <FileText size={14} className="text-cyan" />
          {title}
        </span>
        {markdown && (
          <div className="inline-flex">
            <button type="button" className="btn btn-sm" onClick={handleCopy}>
              {copied ? <Check size={11} className="text-emerald" /> : <Copy size={11} />}
              {copied ? 'Copied' : 'Copy MD'}
            </button>
            <button type="button" className="btn btn-sm" onClick={handleDownloadMd}>
              <Download size={11} /> .md
            </button>
            {exportBase && (
              <>
                <a className="btn btn-sm" href={api.exportUrl(`${exportBase}?format=json`)} download="report.json">
                  <Download size={11} /> .json
                </a>
                <a className="btn btn-sm" href={api.exportUrl(`${exportBase}?format=csv`)} download="telemetry.csv">
                  <Download size={11} /> .csv
                </a>
              </>
            )}
          </div>
        )}
      </div>
      <div className="panel-body">
        {!markdown ? (
          <div className="empty-state">
            Select a completed run or A/B comparison to inspect the deterministic root-cause report and config patch.
          </div>
        ) : (
          <SafeMarkdownView markdown={markdown} />
        )}
      </div>
    </div>
  );
};
