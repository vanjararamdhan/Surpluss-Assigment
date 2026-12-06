import * as os from 'os';

export interface AppConfig {
  databaseUrl: string;
  port: number;
  /** Max attempts per retry budget (a manual retry starts a fresh budget). */
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** How long a claim is valid without a heartbeat before another worker may take it over. */
  leaseMs: number;
  /** How often a worker extends the lease of an event it is still processing. */
  heartbeatMs: number;
  pollMs: number;
  workerConcurrency: number;
  workerId: string;
}

function positiveNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${name}="${raw}": expected a positive number`);
  }
  return n;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const leaseMs = positiveNumber('LEASE_MS', 30_000);
  const base: AppConfig = {
    databaseUrl:
      process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/webhooks',
    port: positiveNumber('PORT', 3001),
    maxAttempts: Math.floor(positiveNumber('MAX_ATTEMPTS', 5)),
    backoffBaseMs: positiveNumber('BACKOFF_BASE_MS', 1_000),
    backoffMaxMs: positiveNumber('BACKOFF_MAX_MS', 60_000),
    leaseMs,
    heartbeatMs: positiveNumber('HEARTBEAT_MS', Math.max(100, Math.floor(leaseMs / 3))),
    pollMs: positiveNumber('POLL_MS', 500),
    workerConcurrency: Math.floor(positiveNumber('WORKER_CONCURRENCY', 4)),
    workerId: process.env.WORKER_ID || `${os.hostname()}-${process.pid}`,
  };
  return { ...base, ...overrides };
}
