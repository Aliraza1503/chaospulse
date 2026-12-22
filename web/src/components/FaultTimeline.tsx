import React from 'react';
import { Flame } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import { TelemetryPoint } from '../types';

interface Props {
  telemetry: TelemetryPoint[];
}

export const FaultTimeline: React.FC<Props> = ({ telemetry }) => {
  const data = telemetry.map((t) => ({
    elapsedSec: `${t.elapsedSec}s`,
    err5xx: t.err5xx,
    timeouts: t.timeouts,
    connResets: t.connResets,
    badJson: t.badJson
  }));

  const totals = telemetry.reduce(
    (acc, t) => ({
      err5xx: acc.err5xx + t.err5xx,
      timeouts: acc.timeouts + t.timeouts,
      connResets: acc.connResets + t.connResets,
      badJson: acc.badJson + t.badJson
    }),
    { err5xx: 0, timeouts: 0, connResets: 0, badJson: 0 }
  );

  return (
    <div className="panel">
      <div className="panel-header">
        <span className="panel-title">
          <Flame size={14} className="text-red" />
          Fault Breakdown Timeline
        </span>
        <span className="panel-subtitle">
          5xx:{totals.err5xx} · TO:{totals.timeouts} · RST:{totals.connResets} · JSON:{totals.badJson}
        </span>
      </div>
      <div className="panel-body">
        {data.length === 0 ? (
          <div className="empty-state" style={{ padding: '32px 8px' }}>
            Fault breakdown appears once 1 Hz telemetry arrives.
          </div>
        ) : (
          <div className="chart-box-sm" style={{ height: 265 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data}>
                <CartesianGrid stroke="rgba(255,255,255,0.05)" strokeDasharray="3 3" />
                <XAxis dataKey="elapsedSec" stroke="#647084" fontSize={10} />
                <YAxis stroke="#647084" fontSize={10} allowDecimals={false} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0b0e14',
                    border: '1px solid rgba(255,255,255,0.14)',
                    borderRadius: '8px',
                    fontSize: '11px',
                    fontFamily: "'JetBrains Mono', monospace"
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 10.5 }} />
                <Bar dataKey="err5xx" stackId="a" name="HTTP 5xx" fill="#f43f5e" radius={[0, 0, 0, 0]} isAnimationActive={false} />
                <Bar dataKey="timeouts" stackId="a" name="Timeouts" fill="#f59e0b" isAnimationActive={false} />
                <Bar dataKey="connResets" stackId="a" name="TCP Resets" fill="#fb7185" isAnimationActive={false} />
                <Bar dataKey="badJson" stackId="a" name="Bad JSON" fill="#a78bfa" radius={[3, 3, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>
    </div>
  );
};
