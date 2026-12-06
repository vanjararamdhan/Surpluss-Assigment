# Reliable Webhook Processor

NestJS API + PostgreSQL-backed workers + a Next.js operations page. TypeScript everywhere.

```bash
docker compose up --build        # db, api (:3001), 2 workers, frontend (:3000)
```

Open http://localhost:3000 for the operations page. No other setup is needed: the schema is created
automatically at start-up. Demo scenarios: `scripts/demo.sh <scenario>` (see "Demo scenarios").

## Architecture

```
sender --POST /webhooks--> [ API ] --INSERT ... ON CONFLICT DO NOTHING--> events (Postgres)
                                                                              ^
                    [ worker-1 ]  [ worker-2 ]  --claim (FOR UPDATE SKIP LOCKED)--+
                          |             |
                          +-- heartbeat lease --> complete / fail (one transaction each)
                                                  complete = mark succeeded + INSERT processed_orders
```

- **API** (`backend/src/main.ts`): `POST /webhooks` validates, persists, then returns `202` for new *and* duplicate
  deliveries. It also serves the read endpoints and manual retry for the UI.
- **Workers** (`backend/src/worker-main.ts`): separate processes (one container each) that poll Postgres.
  Each runs up to `WORKER_CONCURRENCY` events in parallel.
- **Database is the queue.** Table `events` holds state; `event_attempts` is the attempt history;
  `processed_orders` is the business record.
- **Claiming:** one transaction does `SELECT ... FOR UPDATE SKIP LOCKED`, sets `status='processing'`, bumps
  `attempt_count`, sets a lease (`lease_expires_at`) and inserts an attempt row. Two workers can never claim
  the same row.
- **Lease + heartbeat:** while a worker runs an event it extends the lease every `LEASE_MS/3`. A long event
  (`slow:N` with N > lease) is therefore *not* reclaimed. If a worker dies, heartbeats stop, the lease expires and
  any other worker re-claims the event (the dead attempt is marked `abandoned`).
- **Fencing:** `complete`/`fail`/`heartbeat` only apply if `(locked_by, attempt_count)` still match the claim.
  A worker that lost its lease (paused, partitioned, slow) cannot overwrite the new owner's result.
- **Completion is atomic:** marking the event `succeeded` and inserting the `processed_orders` row happen in the
  *same transaction*, so there is no "work done but not recorded" window.
- **Retries:** on failure the event returns to `pending` with `next_run_at = now + base * 2^(n-1)` (capped, +/-20% jitter)
  until `MAX_ATTEMPTS` is used up, then it becomes `failed`.
- **Manual retry:** `POST /events/:id/retry` (also a button in the UI) sets `budget_base = attempt_count` and
  re-queues a `failed` event. The budget restarts; attempt numbers keep increasing.

## Libraries

| Library | Why |
|---|---|
| NestJS (`@nestjs/*`) | Required stack; DI keeps API and worker sharing one repository. |
| `pg` (node-postgres), raw SQL | The correctness lives in a few SQL statements (`SKIP LOCKED`, fenced updates, `ON CONFLICT`). An ORM would hide exactly the part that has to be explicit. |
| Next.js 14 | Required stack; one client page polling the API. |
| Jest + ts-jest | Tests run against a real Postgres, because mocks cannot prove concurrency behaviour. |

No Redis or job library: Postgres alone gives transactional claim + completion, which is the property that matters here.

## Correctness guarantees (and why)

1. **Duplicate deliveries never create a second event.** `events.event_id` is the primary key and ingestion is
   `INSERT ... ON CONFLICT DO NOTHING`. Concurrent duplicates are serialised by the unique index; the first payload wins.
2. **`processed_orders` has at most one row per event, even under crashes.** Primary key on `event_id`, written with
   `ON CONFLICT DO NOTHING` in the same transaction that marks the event succeeded. A crash can't land between the two,
   and a recovered event that already has a row (tested explicitly) still ends with exactly one.
3. **No two workers process one event at the same time** while the lease is healthy (`SKIP LOCKED` + lease + heartbeat).
4. **A dead worker's event is recovered** once its lease expires (at most `LEASE_MS` after the last heartbeat, plus
   up to one `POLL_MS` for another worker to pick it up). Lease expiry uses the database clock (`now()`),
   so worker clock skew doesn't matter.
5. **Stale workers can't corrupt state** (fencing on `locked_by` + `attempt_count`).
6. **Retries are bounded**, including crash loops: an abandoned attempt counts against the budget, so a poison event
   that keeps killing workers ends as `failed` instead of looping forever.
7. **Simulation contract:** `fail_then_succeed:N` is keyed on the global attempt number, so `N` larger than the cap ends
   `failed` (and succeeds only after enough manual retries); `slow:N` of any length works because of the heartbeat.

## Known limitations

- **If a worker is alive but cannot reach Postgres for longer than `LEASE_MS`** (heartbeats fail), another worker will
  reclaim the event while the first may still be executing it. `processed_orders` stays correct (PK + fencing: the
  stale worker's completion is rejected), but any *other* side effect of processing would run twice. A real downstream
  call would need its own idempotency key (derived from `eventId`).
- The "business action" is only the `processed_orders` insert; there is no external call to protect.
- **Workers poll** every `POLL_MS` (500ms). Idle latency is up to that; there is no `LISTEN/NOTIFY` wake-up.
- **Unrecognised `simulate` values** (e.g. `"banana"`, `"slow:abc"`, negative numbers) are treated as `ok`.
- **Validation:** `eventId`, `type`, `data` and `data.orderId` are required; anything else gets `400`.
- A second delivery with the same `eventId` but a different payload is silently ignored (reported as `duplicate: true`).
- `docker kill` mid-event delays that event by up to `LEASE_MS` + `POLL_MS` (about 15.5s in compose) before another
  worker takes over. The recovered attempt starts immediately, without backoff.
- **Deduplication is by `eventId` only.** Two different `eventId`s carrying the same `orderId` produce two
  `processed_orders` rows (`order_id` is not unique).
- **A database error while completing** (e.g. a dropped connection during `complete`) is recorded as a failed attempt
  and uses up retry budget, the same as a business failure.
- **No query timeouts.** A hung database connection can block one worker slot indefinitely; the event itself is still
  recovered by another worker when the lease expires.
- **Postgres is a single point of failure.** If it is down, `POST /webhooks` returns `500` and the sender must retry.
  Nothing that got a `202` is lost, because `202` is only sent after the insert commits.
- No retention: `events` and `event_attempts` grow forever.
- The retry endpoint and UI have no authentication (out of scope). The UI shows the latest 300 events, no pagination.
- `SIGTERM` stops claiming and waits for in-flight events; a very long event can outlast Docker's stop timeout and is
  then recovered through the lease like a crash.

## Decisions (where the brief was open)

- **Postgres as the queue** instead of Redis: one system, and "mark done + write business row" can be a single transaction.
- **Lease + heartbeat** instead of a fixed visibility timeout, so long jobs don't need a huge timeout to be safe.
- **Retry budget** is `attempt_count - budget_base`; attempt numbers are never reset (matches the brief for manual retry).
- **Defaults** (`docker-compose.yml`): 5 attempts, 1s base backoff (cap 30s), 15s lease, 4 concurrent events per worker.
- **Schema is applied at start-up** by every process under an advisory lock, so there is no migration step.
- **`202` for duplicates** with `{"duplicate": true}` in the body.

## What I'd do next, in this order

1. Idempotency keys on real downstream calls (or an outbox) - the main remaining duplicate-risk is outside the DB.
2. Metrics/alerts on `failed` count, oldest `pending` age and abandoned attempts - failures should page someone.
3. `LISTEN/NOTIFY` to cut idle latency, then HTTP-level tests and CI.
4. Auth on the retry endpoint, pagination/filtering in the UI.

## Tests

Tests need a Postgres. Use a **separate** database (the tests truncate tables):

```bash
docker compose up -d db
docker compose exec db createdb -U postgres webhooks_test
cd backend && npm install
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/webhooks_test npm test
```

That URL is also the default, so plain `npm test` works too (including from PowerShell). Port 5432 must not be taken
by a local Postgres.

`backend/test/reliability.spec.ts` covers: 100 simultaneous duplicate deliveries; 200 events over 4 concurrent workers
(each processed exactly once); retry + backoff + permanent failure + manual retry (attempt numbers keep growing);
slow event longer than the lease; crash recovery (including a row already written before the crash); stale-worker
fencing; and a poison event that exhausts its budget.

## Demo scenarios

Run from the repo root against a running stack. The script needs bash (Git Bash or WSL on Windows) and uses
`docker compose exec` to query Postgres. Real output from a run is in [DEMO.md](DEMO.md).

| Scenario | Command | Expected |
|---|---|---|
| Duplicate event (20 simultaneous) | `scripts/demo.sh duplicate` | all `202`, one `processed_orders` row |
| Temporary failure | `scripts/demo.sh temporary` | attempts 1-2 failed, 3 succeeded |
| Permanent failure | `scripts/demo.sh permanent` | stops at 5 attempts, status `failed` |
| Parallel processing | `scripts/demo.sh parallel` | both workers show running events at once |
| Worker crash | `scripts/demo.sh crash` | `docker kill` on the worker holding the event; its attempt `abandoned`, other worker succeeds, one row |
| Burst of 500 | `scripts/demo.sh burst` | all 500 `succeeded`, 500 distinct rows |
| Manual retry | `scripts/demo.sh retry <eventId>` | fresh budget of 5, attempt numbers continue (6-10) |

Or by hand:

```bash
curl -i -X POST localhost:3001/webhooks -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
docker kill $(docker compose ps -q worker-1)      # hard-kill that worker container
```
