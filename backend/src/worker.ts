import { Injectable, Logger } from '@nestjs/common';
import { AppConfig } from './config';
import { ClaimedJob, EventsRepository } from './events.repository';

export type Simulation =
  | { kind: 'ok' }
  | { kind: 'fail_then_succeed'; n: number }
  | { kind: 'always_fail' }
  | { kind: 'slow'; seconds: number };

/** Anything we don't recognise is treated as 'ok' (the documented default). */
export function parseSimulation(raw: unknown): Simulation {
  if (typeof raw !== 'string') return { kind: 'ok' };
  const s = raw.trim();
  if (s === 'always_fail') return { kind: 'always_fail' };
  let m = /^fail_then_succeed:(\d+)$/.exec(s);
  if (m) return { kind: 'fail_then_succeed', n: Number(m[1]) };
  m = /^slow:(\d+(?:\.\d+)?)$/.exec(s);
  if (m) return { kind: 'slow', seconds: Number(m[1]) };
  return { kind: 'ok' };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done);
  });
}

/** Sleep in chunks so very long durations never hit the setTimeout 32-bit limit. */
async function sleepLong(totalMs: number, signal: AbortSignal): Promise<void> {
  const end = Date.now() + totalMs;
  while (!signal.aborted && Date.now() < end) {
    await sleep(Math.min(1000, end - Date.now()), signal);
  }
}

/** The simulated work. "Attempt number" is the global, never-reset attempt counter. */
export async function runSimulation(sim: Simulation, attempt: number, signal: AbortSignal): Promise<void> {
  switch (sim.kind) {
    case 'ok':
      return;
    case 'always_fail':
      throw new Error('simulated failure: always_fail');
    case 'fail_then_succeed':
      if (attempt <= sim.n) throw new Error(`simulated failure: attempt ${attempt} of first ${sim.n}`);
      return;
    case 'slow':
      await sleepLong(sim.seconds * 1000, signal);
      return;
  }
}

@Injectable()
export class Worker {
  private readonly log = new Logger('Worker');
  private stopping = false;
  private wake?: () => void;
  private loop?: Promise<void>;

  constructor(private readonly repo: EventsRepository, private readonly cfg: AppConfig) {}

  start(): void {
    this.log.log(`Worker ${this.cfg.workerId} started (concurrency=${this.cfg.workerConcurrency}, lease=${this.cfg.leaseMs}ms)`);
    this.loop = this.run();
  }

  /** Stop claiming new events and wait for in-flight ones to finish. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loop;
  }

  private async run(): Promise<void> {
    const inFlight = new Set<Promise<void>>();
    while (!this.stopping) {
      if (inFlight.size >= this.cfg.workerConcurrency) {
        await Promise.race(inFlight);
        continue;
      }
      let job: ClaimedJob | null = null;
      try {
        job = await this.repo.claim(this.cfg.workerId, this.cfg.leaseMs, this.cfg.maxAttempts);
      } catch (err) {
        this.log.error(`claim failed: ${(err as Error).message}`);
      }
      if (!job) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.cfg.pollMs);
          this.wake = () => { clearTimeout(t); resolve(); };
        });
        continue;
      }
      const p: Promise<void> = this.handle(job).finally(() => { inFlight.delete(p); });
      inFlight.add(p);
    }
    await Promise.allSettled(inFlight);
  }

  private async handle(job: ClaimedJob): Promise<void> {
    const { eventId, attemptNumber } = job;
    const { workerId, leaseMs, heartbeatMs } = this.cfg;
    const abort = new AbortController();
    let leaseLost = false;

    // Keep the lease alive while we work, so long jobs are not reclaimed by another worker.
    const heartbeat = setInterval(async () => {
      try {
        if (!(await this.repo.heartbeat(eventId, workerId, attemptNumber, leaseMs))) {
          leaseLost = true;
          abort.abort();
        }
      } catch (err) {
        this.log.warn(`heartbeat error for ${eventId}: ${(err as Error).message}`);
      }
    }, heartbeatMs);

    try {
      this.log.log(`${eventId} attempt ${attemptNumber} started`);
      const data = job.payload?.data ?? {};
      await runSimulation(parseSimulation(data.simulate), attemptNumber, abort.signal);
      if (leaseLost) return this.log.warn(`${eventId}: lease lost, dropping result`);

      const res = await this.repo.complete(eventId, workerId, attemptNumber, String(data.orderId));
      this.log.log(`${eventId} attempt ${attemptNumber} ${res === 'done' ? 'succeeded' : 'lost lease at completion'}`);
    } catch (err) {
      if (leaseLost) return this.log.warn(`${eventId}: lease lost, dropping failure`);
      try {
        const msg = err instanceof Error ? err.message : String(err);
        const res = await this.repo.fail(
          eventId, workerId, attemptNumber, msg,
          this.cfg.maxAttempts, this.cfg.backoffBaseMs, this.cfg.backoffMaxMs,
        );
        this.log.warn(`${eventId} attempt ${attemptNumber} failed (${res}): ${msg}`);
      } catch (dbErr) {
        // If even recording the failure fails, the lease will expire and another worker recovers it.
        this.log.error(`${eventId}: could not record failure: ${(dbErr as Error).message}`);
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}
