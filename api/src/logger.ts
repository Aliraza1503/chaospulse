export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

let currentLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

function writeLog(level: LogLevel, msg: string, fields?: Record<string, unknown>): void {
  if (LEVEL_RANK[level] < LEVEL_RANK[currentLevel]) return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(fields ?? {})
  };
  const line = JSON.stringify(entry);
  if (level === 'error' || level === 'warn') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => writeLog('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => writeLog('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => writeLog('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => writeLog('error', msg, fields)
};
