#!/usr/bin/env bash
# Demo scenarios. Usage: scripts/demo.sh <scenario>   (API defaults to http://localhost:3001)
# Scenarios: duplicate | temporary | permanent | parallel | crash | burst | retry <eventId> | counts
set -euo pipefail
API="${API:-http://localhost:3001}"
DB="docker compose exec -T db psql -U postgres -d webhooks"
RUN="$(date +%s)"   # makes event ids unique per run

send() { # send <eventId> [simulate]
  local sim=""; [ -n "${2:-}" ] && sim=", \"simulate\": \"$2\""
  curl -s -o /dev/null -w "%{http_code} " -X POST "$API/webhooks" -H 'content-type: application/json' \
    -d "{\"eventId\":\"$1\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-$1\",\"customerId\":\"CUS-42\"$sim}}"
}
rows() { $DB -c "SELECT event_id, count(*) AS rows FROM processed_orders WHERE event_id LIKE '$1%' GROUP BY 1 ORDER BY 1;"; }
state() { $DB -c "SELECT event_id, status, attempt_count, last_error FROM events WHERE event_id LIKE '$1%' ORDER BY received_at;"; }
history() { $DB -c "SELECT event_id, attempt_number AS n, worker_id, to_char(started_at, 'HH24:MI:SS.MS') AS started, result, error FROM event_attempts WHERE event_id LIKE '$1%' ORDER BY event_id, attempt_number;"; }

case "${1:-}" in
  duplicate)  # same eventId, 20 simultaneous deliveries -> 202 each, ONE processed_orders row
    id="dup-$RUN"; for i in $(seq 20); do send "$id" & done; wait; echo
    sleep 4; rows "$id" ;;
  temporary)  # fails attempts 1 and 2, succeeds on 3
    id="tmp-$RUN"; send "$id" "fail_then_succeed:2"; echo; sleep 8; state "$id"; history "$id" ;;
  permanent)  # always fails -> retries stop after MAX_ATTEMPTS (5) -> failed
    id="perm-$RUN"; send "$id" "always_fail"; echo; sleep 45; state "$id"; history "$id" ;;
  parallel)   # 8 events x 10s: with 2 workers x 4 slots they all run together (~10s total, not 80s)
    for i in $(seq 8); do send "par-$RUN-$i" "slow:10"; done; echo; sleep 3
    $DB -c "SELECT worker_id, count(*) AS running_now FROM event_attempts WHERE event_id LIKE 'par-$RUN%' AND result='running' GROUP BY 1;"
    sleep 12; state "par-$RUN" ;;
  crash)      # slow event; kill the worker holding it; the other worker recovers it after LEASE_MS
    id="crash-$RUN"; send "$id" "slow:20"; echo; sleep 3
    victim=$($DB -At -c "SELECT locked_by FROM events WHERE event_id='$id';")
    [ -n "$victim" ] || { echo "event not claimed yet"; exit 1; }
    container=$(docker compose ps -q "$victim")
    echo "claimed by: $victim  ->  docker kill $container"; docker kill "$container"
    echo "waiting for lease to expire and the other worker to recover it..."; sleep 45
    state "$id"; history "$id"; rows "$id"
    echo "restarting killed worker"; docker compose start "$victim" ;;
  burst)      # 500 events at once
    start=$(date +%s)
    for i in $(seq 500); do send "burst-$RUN-$i" & if (( i % 50 == 0 )); then wait; fi; done; wait; echo
    echo "submitted in $(( $(date +%s) - start ))s"
    until [ "$($DB -At -c "SELECT count(*) FROM events WHERE event_id LIKE 'burst-$RUN%' AND status IN ('pending','processing');")" = "0" ]; do sleep 1; done
    $DB -c "SELECT status, count(*) FROM events WHERE event_id LIKE 'burst-$RUN%' GROUP BY 1;"
    $DB -c "SELECT count(*) AS processed_rows, count(DISTINCT event_id) AS distinct_events FROM processed_orders WHERE event_id LIKE 'burst-$RUN%';" ;;
  retry)      # manual retry of a permanently failed event: scripts/demo.sh retry <eventId>
    curl -s -X POST "$API/events/$2/retry"; echo; sleep 45; state "$2"; history "$2" ;;
  counts)     $DB -c "SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM processed_orders) AS processed_orders;" ;;
  *) echo "usage: $0 duplicate|temporary|permanent|parallel|crash|burst|retry <eventId>|counts"; exit 1 ;;
esac
