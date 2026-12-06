import { Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

export interface ClaimedJob {
  eventId: string;
  type: string;
  payload: any;
  attemptNumber: number;
}

@Injectable()
export class EventsRepository {
  constructor(private readonly pool: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const result = await fn(c);
      await c.query('COMMIT');
      return result;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  /**
   * Persist the event. The PRIMARY KEY on event_id makes this safe under concurrent
   * duplicate deliveries: exactly one insert wins, the rest do nothing (first payload is kept).
   * Returns true if this call created the event.
   */
  async ingest(eventId: string, type: string, payload: unknown): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO events (event_id, type, payload) VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, type, JSON.stringify(payload)],
    );
    return res.rowCount === 1;
  }

  /**
   * Claim one runnable event: either a pending one that is due, or a 'processing' one whose
   * lease expired (its worker is presumed dead). FOR UPDATE SKIP LOCKED means two workers
   * can never claim the same row.
   */
  async claim(workerId: string, leaseMs: number, maxAttempts: number): Promise<ClaimedJob | null> {
    for (let i = 0; i < 50; i++) {
      const result = await this.tx(async (c) => {
        const { rows } = await c.query(
          `SELECT event_id, type, payload, status, attempt_count, budget_base
             FROM events
            WHERE (status = 'pending' AND next_run_at <= now())
               OR (status = 'processing' AND lease_expires_at < now())
            ORDER BY next_run_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED`,
        );
        if (rows.length === 0) return 'none' as const;
        const e = rows[0];

        if (e.status === 'processing') {
          // Crash recovery: the previous attempt never finished.
          await c.query(
            `UPDATE event_attempts
                SET result = 'abandoned', finished_at = now(),
                    error = 'lease expired: worker presumed dead'
              WHERE event_id = $1 AND result = 'running'`,
            [e.event_id],
          );
          if (e.attempt_count - e.budget_base >= maxAttempts) {
            await c.query(
              `UPDATE events
                  SET status = 'failed', locked_by = NULL, lease_expires_at = NULL,
                      last_error = 'lease expired and retry budget exhausted',
                      completed_at = now(), updated_at = now()
                WHERE event_id = $1`,
              [e.event_id],
            );
            return 'exhausted' as const;
          }
        }

        const attempt = e.attempt_count + 1;
        await c.query(
          `UPDATE events
              SET status = 'processing', attempt_count = $2, locked_by = $3,
                  lease_expires_at = now() + $4::float8 * interval '1 millisecond',
                  updated_at = now()
            WHERE event_id = $1`,
          [e.event_id, attempt, workerId, leaseMs],
        );
        await c.query(
          `INSERT INTO event_attempts (event_id, attempt_number, worker_id) VALUES ($1, $2, $3)`,
          [e.event_id, attempt, workerId],
        );
        return { eventId: e.event_id, type: e.type, payload: e.payload, attemptNumber: attempt };
      });

      if (result === 'none') return null;
      if (result === 'exhausted') continue; // look for the next runnable event
      return result;
    }
    return null;
  }

  /** Extend the lease. Returns false if we no longer own the claim. */
  async heartbeat(eventId: string, workerId: string, attempt: number, leaseMs: number): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE events
          SET lease_expires_at = now() + $4::float8 * interval '1 millisecond'
        WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempt_count = $3`,
      [eventId, workerId, attempt, leaseMs],
    );
    return res.rowCount === 1;
  }

  /**
   * Mark the event succeeded AND write the business row in ONE transaction, so there is no
   * window where the work is done but the event is not marked (or vice versa).
   * The UPDATE is fenced by (locked_by, attempt_count): a worker that lost its lease cannot complete.
   * ON CONFLICT DO NOTHING keeps processed_orders at one row per event no matter what.
   */
  async complete(eventId: string, workerId: string, attempt: number, orderId: string): Promise<'done' | 'lost'> {
    return this.tx(async (c) => {
      const upd = await c.query(
        `UPDATE events
            SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL,
                last_error = NULL, completed_at = now(), updated_at = now()
          WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempt_count = $3`,
        [eventId, workerId, attempt],
      );
      if (upd.rowCount !== 1) return 'lost' as const;

      await c.query(
        `INSERT INTO processed_orders (order_id, event_id) VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING`,
        [orderId, eventId],
      );
      await c.query(
        `UPDATE event_attempts SET result = 'success', finished_at = now()
          WHERE event_id = $1 AND attempt_number = $2`,
        [eventId, attempt],
      );
      return 'done' as const;
    });
  }

  /**
   * Record a failed attempt. If the retry budget is used up the event becomes permanently
   * 'failed'; otherwise it goes back to 'pending' with exponential backoff (+/-20% jitter).
   */
  async fail(
    eventId: string, workerId: string, attempt: number, error: string,
    maxAttempts: number, backoffBaseMs: number, backoffMaxMs: number,
  ): Promise<'retry' | 'failed' | 'lost'> {
    const message = error.slice(0, 2000);
    return this.tx(async (c) => {
      const upd = await c.query(
        `UPDATE events
            SET status = CASE WHEN attempt_count - budget_base >= $4 THEN 'failed' ELSE 'pending' END,
                next_run_at = now() + (
                  LEAST($6::float8, $5::float8 * power(2, LEAST(GREATEST(attempt_count - budget_base - 1, 0), 30)))
                  * (0.8 + random() * 0.4)
                ) * interval '1 millisecond',
                completed_at = CASE WHEN attempt_count - budget_base >= $4 THEN now() ELSE NULL END,
                locked_by = NULL, lease_expires_at = NULL,
                last_error = $7, updated_at = now()
          WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempt_count = $3
          RETURNING status`,
        [eventId, workerId, attempt, maxAttempts, backoffBaseMs, backoffMaxMs, message],
      );
      if (upd.rowCount !== 1) return 'lost' as const;

      await c.query(
        `UPDATE event_attempts SET result = 'failed', finished_at = now(), error = $3
          WHERE event_id = $1 AND attempt_number = $2`,
        [eventId, attempt, message],
      );
      return upd.rows[0].status === 'failed' ? ('failed' as const) : ('retry' as const);
    });
  }

  /**
   * Manual retry of a permanently failed event: fresh retry budget, attempt numbers keep growing.
   */
  async manualRetry(eventId: string): Promise<'ok' | 'not_found' | 'not_failed'> {
    const res = await this.pool.query(
      `UPDATE events
          SET status = 'pending', budget_base = attempt_count, next_run_at = now(),
              completed_at = NULL, locked_by = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE event_id = $1 AND status = 'failed'`,
      [eventId],
    );
    if (res.rowCount === 1) return 'ok';
    const exists = await this.pool.query('SELECT 1 FROM events WHERE event_id = $1', [eventId]);
    return exists.rowCount === 1 ? 'not_failed' : 'not_found';
  }

  async list(limit = 200): Promise<any[]> {
    const { rows } = await this.pool.query(
      `SELECT e.event_id, e.type, e.payload, e.status, e.attempt_count, e.budget_base,
              e.next_run_at, e.locked_by, e.last_error, e.received_at, e.completed_at,
              (p.event_id IS NOT NULL) AS processed,
              COALESCE((
                SELECT json_agg(a ORDER BY a.attempt_number)
                  FROM (SELECT attempt_number, worker_id, started_at, finished_at, result, error
                          FROM event_attempts WHERE event_id = e.event_id) a
              ), '[]'::json) AS attempts
         FROM events e
         LEFT JOIN processed_orders p ON p.event_id = e.event_id
        ORDER BY e.received_at DESC
        LIMIT $1`,
      [Math.min(Math.max(limit, 1), 1000)],
    );
    return rows;
  }

  async get(eventId: string): Promise<any | null> {
    const { rows } = await this.pool.query(
      `SELECT e.*, (p.event_id IS NOT NULL) AS processed,
              COALESCE((SELECT json_agg(a ORDER BY a.attempt_number)
                          FROM event_attempts a WHERE a.event_id = e.event_id), '[]'::json) AS attempts
         FROM events e LEFT JOIN processed_orders p ON p.event_id = e.event_id
        WHERE e.event_id = $1`,
      [eventId],
    );
    return rows[0] ?? null;
  }

  async stats(): Promise<Record<string, number>> {
    const { rows } = await this.pool.query(
      `SELECT status, count(*)::int AS n FROM events GROUP BY status`,
    );
    const out: Record<string, number> = { pending: 0, processing: 0, succeeded: 0, failed: 0 };
    for (const r of rows) out[r.status] = r.n;
    return out;
  }
}
