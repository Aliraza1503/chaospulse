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
} from '../types';

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) || '';

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {})
    }
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { message?: string; error?: string };
      msg = errBody.message || errBody.error || msg;
    } catch {
      // ignore non-json error body
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  getHealth: () => requestJson<HealthResponse>('/api/health'),
  getOverview: () => requestJson<OverviewResponse>('/api/overview'),

  listTargets: () => requestJson<{ targets: TargetRecord[] }>('/api/targets'),

  createTarget: (payload: {
    name: string;
    baseUrl: string;
    method: string;
    expectJson: boolean;
  }) =>
    requestJson<{ target: TargetRecord }>('/api/targets', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  updateTarget: (
    id: string,
    payload: Partial<{ name: string; baseUrl: string; method: string; expectJson: boolean }>
  ) =>
    requestJson<{ target: TargetRecord }>(`/api/targets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(payload)
    }),

  deleteTarget: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/targets/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  registerLocalTargets: () =>
    requestJson<{ created: TargetRecord[]; targets: TargetRecord[] }>('/api/targets/register-local', {
      method: 'POST'
    }),

  pingTarget: (id: string) =>
    requestJson<{ targetId: string } & TargetPingResult>(`/api/targets/${encodeURIComponent(id)}/ping`, {
      method: 'POST'
    }),

  pingAllTargets: () =>
    requestJson<{ results: Record<string, TargetPingResult> }>('/api/targets/ping-all', {
      method: 'POST'
    }),

  listRuns: (params?: { status?: string; search?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.search) qs.set('search', params.search);
    if (params?.limit) qs.set('limit', String(params.limit));
    const tail = qs.toString();
    return requestJson<{ runs: RunRecord[] }>(`/api/runs${tail ? `?${tail}` : ''}`);
  },

  getRun: (id: string) =>
    requestJson<{
      run: RunRecord;
      telemetry: TelemetryPoint[];
      circuitEvents: CircuitEvent[];
      analytics: RunAnalytics;
    }>(`/api/runs/${encodeURIComponent(id)}`),

  createRun: (payload: {
    targetId: string;
    label: string;
    mode: 'baseline' | 'hardened' | 'custom';
    seed: number | null;
    schedule: ScheduleConfig;
    chaos: ChaosConfig;
    resilience: ResilienceConfig;
  }) =>
    requestJson<{ run: RunRecord }>('/api/runs', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  patchRunChaos: (id: string, patch: Partial<ChaosConfig>) =>
    requestJson<{ ok: boolean; runId: string; chaos: ChaosConfig }>(
      `/api/runs/${encodeURIComponent(id)}/chaos`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch)
      }
    ),

  stopRun: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/runs/${encodeURIComponent(id)}/stop`, { method: 'POST' }),

  deleteRun: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getRunReport: (id: string) =>
    requestJson<{
      report: Record<string, unknown>;
      markdown: string;
      analytics: RunAnalytics;
    }>(`/api/runs/${encodeURIComponent(id)}/report`),

  launchAbSpike: (payload: {
    targetId: string;
    seed: number;
    labelPrefix: string;
    schedule: ScheduleConfig;
    chaos: ChaosConfig;
    hardenedResilience: ResilienceConfig;
  }) =>
    requestJson<{
      comparisonId: string;
      status: string;
      phase: string;
      seed: number;
      baselineRun: RunRecord;
    }>('/api/comparisons/ab', {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  pairComparison: (baselineRunId: string, hardenedRunId: string) =>
    requestJson<{ comparison: AbComparisonRecord }>('/api/comparisons/pair', {
      method: 'POST',
      body: JSON.stringify({ baselineRunId, hardenedRunId })
    }),

  deleteComparison: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/comparisons/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listComparisons: () => requestJson<{ comparisons: AbComparisonRecord[] }>('/api/comparisons'),

  getComparison: (id: string) =>
    requestJson<{
      comparison: AbComparisonRecord;
      baselineRun: RunRecord | null;
      hardenedRun: RunRecord | null;
      baselineTelemetry: TelemetryPoint[];
      hardenedTelemetry: TelemetryPoint[];
    }>(`/api/comparisons/${encodeURIComponent(id)}`),

  exportUrl: (path: string) => `${API_BASE}${path}`
};
