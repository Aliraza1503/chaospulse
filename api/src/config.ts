import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  dbPath: string;
  publicBaseUrl: string;
  engineBinaryPath: string;
  allowPublicTargets: boolean;
  allowedServiceNames: Set<string>;
  allowNodeEngineFallback: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  corsOrigin: string;
  imageDigests: {
    engine: string;
    api: string;
    web: string;
  };
  limits: {
    maxConcurrency: number;
    maxDurationSec: number;
    maxTargetRps: number;
    maxBodyBytes: number;
  };
}

function parseBool(value: string | undefined, fallback = false): boolean {
  if (!value) return fallback;
  const v = value.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

function parseIntClamped(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function loadConfig(): AppConfig {
  const port = parseIntClamped(process.env.PORT, 3001, 1, 65535);
  const host = process.env.HOST || '0.0.0.0';
  const dbPath =
    process.env.SQLITE_DB_PATH ||
    path.resolve(process.cwd(), 'data', 'chaospulse.db');
  const publicBaseUrl =
    process.env.CHAOSPULSE_SELF_URL ||
    `http://127.0.0.1:${port}`;
  const engineBinaryPath =
    process.env.CHAOSPULSE_ENGINE_BIN ||
    '/usr/local/bin/chaospulse-engine';

  const allowedServiceNames = new Set<string>([
    'flaky-orders-api',
    'uncached-catalog-api',
    'chaospulse-api',
    'api',
    'localhost'
  ]);
  if (process.env.CHAOSPULSE_ALLOWED_HOSTS) {
    for (const part of process.env.CHAOSPULSE_ALLOWED_HOSTS.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed) allowedServiceNames.add(trimmed);
    }
  }

  const rawLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();
  const logLevel: AppConfig['logLevel'] =
    rawLevel === 'debug' || rawLevel === 'warn' || rawLevel === 'error' ? rawLevel : 'info';

  return {
    port,
    host,
    dbPath,
    publicBaseUrl,
    engineBinaryPath,
    allowPublicTargets: parseBool(process.env.CHAOSPULSE_ALLOW_PUBLIC, false),
    allowedServiceNames,
    allowNodeEngineFallback: parseBool(process.env.CHAOSPULSE_ALLOW_NODE_ENGINE_FALLBACK, true),
    logLevel,
    corsOrigin: process.env.CORS_ORIGIN || '*',
    imageDigests: {
      engine: process.env.CHAOSPULSE_ENGINE_DIGEST || 'local-build',
      api: process.env.CHAOSPULSE_API_DIGEST || 'local-build',
      web: process.env.CHAOSPULSE_WEB_DIGEST || 'local-build'
    },
    limits: {
      maxConcurrency: 200,
      maxDurationSec: 120,
      maxTargetRps: 2000,
      maxBodyBytes: 1_048_576
    }
  };
}

export const config = loadConfig();
