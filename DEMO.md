# Demo output

Real output of `scripts/demo.sh`, run on 2026-12-06 against `docker compose up --build` (Windows 10, Git Bash,
Docker Desktop). Settings from `docker-compose.yml`: 2 workers x 4 slots, 5 attempts, 1s base backoff, 15s lease.
Times in `started` are database time (UTC).

## 1. Duplicate event: 20 simultaneous deliveries of one `eventId`

`scripts/demo.sh duplicate`: every delivery gets `202`, and there is exactly one `processed_orders` row.

```text
202 202 202 202 202 202 202 202 202 202 202 202 202 202 202 202 202 202 202 202 
    event_id    | rows 
----------------+------
 dup-1796566391 |    1
(1 row)

```

## 2. Temporary failure: `fail_then_succeed:2`

`scripts/demo.sh temporary`: attempts 1 and 2 fail, attempt 3 succeeds. Gaps (1.5s, 2.0s) show the backoff.

```text
202 
    event_id    |  status   | attempt_count | last_error 
----------------+-----------+---------------+------------
 tmp-1796566605 | succeeded |             3 | 
(1 row)

    event_id    | n | worker_id |   started    | result  |                  error                  
----------------+---+-----------+--------------+---------+-----------------------------------------
 tmp-1796566605 | 1 | worker-1  | 14:16:45.494 | failed  | simulated failure: attempt 1 of first 2
 tmp-1796566605 | 2 | worker-2  | 14:16:47.027 | failed  | simulated failure: attempt 2 of first 2
 tmp-1796566605 | 3 | worker-1  | 14:16:49.052 | success | 
(3 rows)

```

## 3. Permanent failure: `always_fail`

`scripts/demo.sh permanent`: stops after 5 attempts with status `failed`. Gaps grow 1.5s, 2.0s, 5.1s, 7.1s
(1s, 2s, 4s, 8s with +/-20% jitter, plus up to 0.5s polling).

```text
202 
    event_id     | status | attempt_count |           last_error           
-----------------+--------+---------------+--------------------------------
 perm-1796566615 | failed |             5 | simulated failure: always_fail
(1 row)

    event_id     | n | worker_id |   started    | result |             error              
-----------------+---+-----------+--------------+--------+--------------------------------
 perm-1796566615 | 1 | worker-1  | 14:16:56.141 | failed | simulated failure: always_fail
 perm-1796566615 | 2 | worker-2  | 14:16:57.668 | failed | simulated failure: always_fail
 perm-1796566615 | 3 | worker-1  | 14:16:59.705 | failed | simulated failure: always_fail
 perm-1796566615 | 4 | worker-2  | 14:17:04.776 | failed | simulated failure: always_fail
 perm-1796566615 | 5 | worker-1  | 14:17:11.859 | failed | simulated failure: always_fail
(5 rows)

```

## 4. Parallel processing: 8 events of `slow:10`

`scripts/demo.sh parallel`: 3s after sending, both workers are running 4 events each. All 8 finished within the
script's 15s wait (sequentially they would take 80s).

```text
202 202 202 202 202 202 202 202 
 worker_id | running_now 
-----------+-------------
 worker-1  |           4
 worker-2  |           4
(2 rows)

     event_id     |  status   | attempt_count | last_error 
------------------+-----------+---------------+------------
 par-1796566466-1 | succeeded |             1 | 
 par-1796566466-2 | succeeded |             1 | 
 par-1796566466-3 | succeeded |             1 | 
 par-1796566466-4 | succeeded |             1 | 
 par-1796566466-5 | succeeded |             1 | 
 par-1796566466-6 | succeeded |             1 | 
 par-1796566466-7 | succeeded |             1 | 
 par-1796566466-8 | succeeded |             1 | 
(8 rows)

```

## 5. Worker crash: `docker kill` on the worker holding a `slow:20` event

`scripts/demo.sh crash`: worker-2 claimed the event and was hard-killed. Its attempt is marked `abandoned`; worker-1
re-claimed it after the lease expired (about 20s after the first start: the last heartbeat plus the 15s lease) and
succeeded. One `processed_orders` row.

```text
202 
claimed by: worker-2  ->  docker kill e925b81863dc391ae7a53b8ee6697725556f75a9f7ed4b981f5b09b6cd8aa8dc
e925b81863dc391ae7a53b8ee6697725556f75a9f7ed4b981f5b09b6cd8aa8dc
waiting for lease to expire and the other worker to recover it...
     event_id     |  status   | attempt_count | last_error 
------------------+-----------+---------------+------------
 crash-1796566494 | succeeded |             2 | 
(1 row)

     event_id     | n | worker_id |   started    |  result   |                error                
------------------+---+-----------+--------------+-----------+-------------------------------------
 crash-1796566494 | 1 | worker-2  | 14:14:54.167 | abandoned | lease expired: worker presumed dead
 crash-1796566494 | 2 | worker-1  | 14:15:14.554 | success   | 
(2 rows)

     event_id     | rows 
------------------+------
 crash-1796566494 |    1
(1 row)

restarting killed worker
 Container surplussassigment-db-1 Waiting 
 Container surplussassigment-db-1 Healthy 
 Container surplussassigment-worker-2-1 Starting 
 Container surplussassigment-worker-2-1 Started 
```

## 6. Burst of 500 events

`scripts/demo.sh burst`: all 500 accepted, all 500 `succeeded`, 500 distinct `processed_orders` rows.
The first output line (500 HTTP codes) is shortened here; counted with `uniq -c` it was `500 202`.
Submission time is dominated by Git Bash starting 500 `curl` processes on Windows.

```text
202 202 202 ... (500 x 202)
submitted in 32s
  status   | count 
-----------+-------
 succeeded |   500
(1 row)

 processed_rows | distinct_events 
----------------+-----------------
            500 |             500
(1 row)

```

## 7. Manual retry of the permanently failed event from scenario 3

`scripts/demo.sh retry perm-1796566615`: the event gets a fresh budget of 5 attempts. Attempt numbers continue at 6
(they are never reset), and it ends `failed` again at 10.

```text
{"retried":true,"eventId":"perm-1796566615"}
    event_id     | status | attempt_count |           last_error           
-----------------+--------+---------------+--------------------------------
 perm-1796566615 | failed |            10 | simulated failure: always_fail
(1 row)

    event_id     | n  | worker_id |   started    | result |             error              
-----------------+----+-----------+--------------+--------+--------------------------------
 perm-1796566615 |  1 | worker-1  | 14:16:56.141 | failed | simulated failure: always_fail
 perm-1796566615 |  2 | worker-2  | 14:16:57.668 | failed | simulated failure: always_fail
 perm-1796566615 |  3 | worker-1  | 14:16:59.705 | failed | simulated failure: always_fail
 perm-1796566615 |  4 | worker-2  | 14:17:04.776 | failed | simulated failure: always_fail
 perm-1796566615 |  5 | worker-1  | 14:17:11.859 | failed | simulated failure: always_fail
 perm-1796566615 |  6 | worker-2  | 14:17:43.717 | failed | simulated failure: always_fail
 perm-1796566615 |  7 | worker-1  | 14:17:45.243 | failed | simulated failure: always_fail
 perm-1796566615 |  8 | worker-2  | 14:17:47.275 | failed | simulated failure: always_fail
 perm-1796566615 |  9 | worker-1  | 14:17:51.318 | failed | simulated failure: always_fail
 perm-1796566615 | 10 | worker-2  | 14:17:59.410 | failed | simulated failure: always_fail
(10 rows)

```

Retry is refused for events that are not permanently failed, and for unknown ids:

```text
$ curl -X POST localhost:3001/events/tmp-1796566605/retry
{"message":"only permanently failed events can be retried","error":"Conflict","statusCode":409}
$ curl -X POST localhost:3001/events/nope/retry
{"message":"event not found","error":"Not Found","statusCode":404}
```

## Automated tests

`cd backend && npm test` against the separate `webhooks_test` database (run 4 times, passed every time):

```text
PASS test/reliability.spec.ts (19.47 s)
  duplicate protection
    √ 100 simultaneous deliveries of one eventId -> 1 event, first payload kept, 1 processed_orders row (809 ms)
  parallel workers
    √ 200 events across 4 concurrent workers: each processed exactly once (1816 ms)
  retries
    √ fail_then_succeed:2 fails twice, then succeeds, with full attempt history (321 ms)
    √ always_fail stops after maxAttempts; manual retry gives a fresh budget and attempt numbers keep growing (1351 ms)
    √ manual retry is refused unless the event is permanently failed (99 ms)
    √ fail_then_succeed:N with N above the retry cap fails permanently (contract holds for awkward values) (342 ms)
  slow events
    √ a slow event longer than the lease is NOT reclaimed while its worker heartbeats (1697 ms)
  crash recovery
    √ event orphaned by a dead worker is recovered; no second processed_orders row even if the row was already written (818 ms)
    √ a stale worker cannot complete after another worker took over (1667 ms)
    √ an event that keeps killing its workers eventually fails instead of looping forever (967 ms)

Tests:       10 passed, 10 total
```
