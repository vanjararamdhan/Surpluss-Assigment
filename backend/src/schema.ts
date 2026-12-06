/**
 * Schema is idempotent (IF NOT EXISTS) and applied at start-up by every process
 * under a Postgres advisory lock, so `docker compose up` needs no separate migration step.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  event_id         text PRIMARY KEY,
  type             text        NOT NULL,
  payload          jsonb       NOT NULL,
  status           text        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')),
  -- Monotonic, never reset. Also the fencing token for a claim.
  attempt_count    integer     NOT NULL DEFAULT 0,
  -- attempt_count at the start of the current retry budget (bumped by manual retry).
  budget_base      integer     NOT NULL DEFAULT 0,
  next_run_at      timestamptz NOT NULL DEFAULT now(),
  locked_by        text,
  lease_expires_at timestamptz,
  last_error       text,
  received_at      timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);

CREATE INDEX IF NOT EXISTS events_pending_idx
  ON events (next_run_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS events_processing_idx
  ON events (lease_expires_at) WHERE status = 'processing';
CREATE INDEX IF NOT EXISTS events_received_idx ON events (received_at DESC);

-- The record of real work done. PRIMARY KEY (event_id) is the duplicate-protection backstop.
CREATE TABLE IF NOT EXISTS processed_orders (
  order_id     text        NOT NULL,
  event_id     text        NOT NULL PRIMARY KEY REFERENCES events (event_id),
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_attempts (
  id             bigserial   PRIMARY KEY,
  event_id       text        NOT NULL REFERENCES events (event_id),
  attempt_number integer     NOT NULL,
  worker_id      text        NOT NULL,
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  result         text        NOT NULL DEFAULT 'running'
                 CHECK (result IN ('running', 'success', 'failed', 'abandoned')),
  error          text,
  UNIQUE (event_id, attempt_number)
);
`;
