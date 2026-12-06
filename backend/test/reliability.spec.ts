import { Pool } from 'pg';
import { AppConfig, loadConfig } from '../src/config';
import { createPool, migrate } from '../src/db';
import { EventsRepository } from '../src/events.repository';
import { Worker } from '../src/worker';

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/webhooks_test';

let pool: Pool;
let repo: EventsRepository;

const cfg = (over: Partial<AppConfig> = {}): AppConfig =>
  loadConfig({
    databaseUrl: DATABASE_URL,
    maxAttempts: 3,
    backoffBaseMs: 20,
    backoffMaxMs: 100,
    leaseMs: 400,
    heartbeatMs: 100,
    pollMs: 20,
    workerConcurrency: 5,
    ...over,
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await sleep(50);
  }
  throw new Error('timed out waiting for condition');
}

const body = (eventId: string, simulate?: string, orderId = `ORD-${eventId}`) => ({
  eventId, type: 'order.created', data: { orderId, customerId: 'CUS-1', ...(simulate ? { simulate } : {}) },
});
const ingest = (b: ReturnType<typeof body>) => repo.ingest(b.eventId, b.type, b);

const isTerminal = async (id: string) => {
  const e = await repo.get(id);
  return e.status === 'succeeded' || e.status === 'failed';
};
const count = async (sql: string, params: any[] = []) =>
  Number((await pool.query(sql, params)).rows[0].n);

function startWorkers(n: number, over: Partial<AppConfig> = {}) {
  const workers = Array.from({ length: n }, (_, i) => new Worker(repo, cfg({ workerId: `w${i + 1}`, ...over })));
  workers.forEach((w) => w.start());
  return async () => { await Promise.all(workers.map((w) => w.stop())); };
}

beforeAll(async () => {
  pool = createPool(DATABASE_URL, 30);
  await migrate(pool);
  repo = new EventsRepository(pool);
});
beforeEach(async () => {
  await pool.query('TRUNCATE processed_orders, event_attempts, events CASCADE');
});
afterAll(async () => {
  await pool.end();
});

describe('duplicate protection', () => {
  it('100 simultaneous deliveries of one eventId -> 1 event, first payload kept, 1 processed_orders row', async () => {
    expect(await ingest(body('evt_dup', undefined, 'ORD-FIRST'))).toBe(true);
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) => ingest(body('evt_dup', undefined, `ORD-LATER-${i}`))),
    );
    expect(results.filter(Boolean)).toHaveLength(0); // none of the later deliveries created anything
    expect(await count('SELECT count(*) n FROM events')).toBe(1);
    expect((await repo.get('evt_dup')).payload.data.orderId).toBe('ORD-FIRST'); // first payload kept

    const stop = startWorkers(4);
    await waitFor(() => isTerminal('evt_dup'));
    await sleep(300);
    await stop();

    expect(await count('SELECT count(*) n FROM processed_orders WHERE event_id = $1', ['evt_dup'])).toBe(1);
    expect(await count('SELECT count(*) n FROM event_attempts WHERE event_id = $1', ['evt_dup'])).toBe(1);
  });
});

describe('parallel workers', () => {
  it('200 events across 4 concurrent workers: each processed exactly once', async () => {
    await Promise.all(Array.from({ length: 200 }, (_, i) => ingest(body(`evt_${i}`))));
    const stop = startWorkers(4);
    await waitFor(async () => (await repo.stats()).succeeded === 200);
    await stop();

    expect(await count('SELECT count(*) n FROM processed_orders')).toBe(200);
    expect(await count('SELECT count(DISTINCT event_id) n FROM processed_orders')).toBe(200);
    // no event was ever claimed twice
    expect(await count('SELECT count(*) n FROM events WHERE attempt_count <> 1')).toBe(0);
    expect(await count('SELECT count(*) n FROM event_attempts')).toBe(200);
  });
});

describe('retries', () => {
  it('fail_then_succeed:2 fails twice, then succeeds, with full attempt history', async () => {
    await ingest(body('evt_flaky', 'fail_then_succeed:2'));
    const stop = startWorkers(2);
    await waitFor(() => isTerminal('evt_flaky'));
    await stop();

    const e = await repo.get('evt_flaky');
    expect(e.status).toBe('succeeded');
    expect(e.attempts.map((a: any) => [a.attempt_number, a.result])).toEqual([
      [1, 'failed'], [2, 'failed'], [3, 'success'],
    ]);
    expect(await count('SELECT count(*) n FROM processed_orders')).toBe(1);
  });

  it('always_fail stops after maxAttempts; manual retry gives a fresh budget and attempt numbers keep growing', async () => {
    await ingest(body('evt_bad', 'always_fail'));
    const stop = startWorkers(2);
    await waitFor(() => isTerminal('evt_bad'));
    await sleep(500); // prove that retries really stop
    let e = await repo.get('evt_bad');
    expect(e.status).toBe('failed');
    expect(e.attempt_count).toBe(3);
    expect(e.last_error).toMatch(/always_fail/);
    expect(await count('SELECT count(*) n FROM processed_orders')).toBe(0);

    expect(await repo.manualRetry('evt_bad')).toBe('ok');
    await waitFor(async () => (await repo.get('evt_bad')).attempt_count === 6 && (await isTerminal('evt_bad')));
    await sleep(300);
    await stop();

    e = await repo.get('evt_bad');
    expect(e.status).toBe('failed');
    expect(e.attempts.map((a: any) => a.attempt_number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await repo.manualRetry('evt_bad')).toBe('ok'); // failed again, so it can be retried again
    expect(await repo.manualRetry('does_not_exist')).toBe('not_found');
  });

  it('manual retry is refused unless the event is permanently failed', async () => {
    await ingest(body('evt_pending'));
    expect(await repo.manualRetry('evt_pending')).toBe('not_failed');
  });

  it('fail_then_succeed:N with N above the retry cap fails permanently (contract holds for awkward values)', async () => {
    await ingest(body('evt_big', 'fail_then_succeed:99'));
    const stop = startWorkers(1);
    await waitFor(() => isTerminal('evt_big'));
    await stop();
    const e = await repo.get('evt_big');
    expect(e.status).toBe('failed');
    expect(e.attempt_count).toBe(3);
  });
});

describe('slow events', () => {
  it('a slow event longer than the lease is NOT reclaimed while its worker heartbeats', async () => {
    await ingest(body('evt_slow', 'slow:1.5')); // lease is 400ms
    const stop = startWorkers(3);
    await waitFor(() => isTerminal('evt_slow'));
    await stop();
    const e = await repo.get('evt_slow');
    expect(e.status).toBe('succeeded');
    expect(e.attempts).toHaveLength(1);
    expect(await count('SELECT count(*) n FROM processed_orders')).toBe(1);
  });
});

describe('crash recovery', () => {
  it('event orphaned by a dead worker is recovered; no second processed_orders row even if the row was already written', async () => {
    await ingest(body('evt_crash'));

    // Worker "dead" claims the event and then vanishes (never heartbeats, never completes).
    const job = await repo.claim('dead', 300, 3);
    expect(job?.eventId).toBe('evt_crash');
    // Worst case: it also did the business action right before dying.
    await pool.query(`INSERT INTO processed_orders (order_id, event_id) VALUES ('ORD-evt_crash', 'evt_crash')`);

    const stop = startWorkers(2);
    await waitFor(() => isTerminal('evt_crash'));
    await stop();

    const e = await repo.get('evt_crash');
    expect(e.status).toBe('succeeded');
    expect(e.attempts.map((a: any) => [a.attempt_number, a.worker_id === 'dead', a.result])).toEqual([
      [1, true, 'abandoned'],
      [2, false, 'success'],
    ]);
    expect(await count('SELECT count(*) n FROM processed_orders WHERE event_id = $1', ['evt_crash'])).toBe(1);

    // The "dead" worker waking up late must not be able to complete or fail anything.
    expect(await repo.complete('evt_crash', 'dead', 1, 'ORD-evt_crash')).toBe('lost');
    expect(await repo.fail('evt_crash', 'dead', 1, 'x', 3, 10, 100)).toBe('lost');
    expect(await count('SELECT count(*) n FROM processed_orders WHERE event_id = $1', ['evt_crash'])).toBe(1);
  });

  it('a stale worker cannot complete after another worker took over', async () => {
    await ingest(body('evt_stale'));
    const a = await repo.claim('A', 150, 3);
    await sleep(250); // A's lease expires
    const b = await repo.claim('B', 5000, 3);
    expect(b?.attemptNumber).toBe(2);
    expect(await repo.complete('evt_stale', 'A', a!.attemptNumber, 'ORD-evt_stale')).toBe('lost');
    expect(await repo.complete('evt_stale', 'B', b!.attemptNumber, 'ORD-evt_stale')).toBe('done');
    expect(await count('SELECT count(*) n FROM processed_orders')).toBe(1);
  });

  it('an event that keeps killing its workers eventually fails instead of looping forever', async () => {
    await ingest(body('evt_poison'));
    for (let i = 0; i < 3; i++) {
      expect(await repo.claim(`dead${i}`, 100, 3)).not.toBeNull();
      await sleep(180);
    }
    expect(await repo.claim('next', 100, 3)).toBeNull(); // budget used up -> marked failed
    const e = await repo.get('evt_poison');
    expect(e.status).toBe('failed');
    expect(e.last_error).toMatch(/budget exhausted/);
  });
});
