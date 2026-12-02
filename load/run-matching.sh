#!/usr/bin/env bash
# Matching load on the LOCAL stand only: reset the load DB, start the production build,
# seed a deep YES ask book, then fire crossing taker BUYs at 10/50/100 connections x 30 s
# with the global rate limiter off. Usage: ./run-matching.sh
set -euo pipefail
cd "$(dirname "$0")"

# Prefer the same Node 20 used for the previous load runs and CI, if present.
if [ -x /workspace/wellex-testenv/node-v20.20.2-linux-x64/bin/node ]; then
  export PATH="/workspace/wellex-testenv/node-v20.20.2-linux-x64/bin:$PATH"
fi

mkdir -p results/matching
chmod +x start-backend.sh machine-info.sh

# Stop only a backend already bound to the local load port, never other node processes.
stop_local_backend() {
  local pids
  pids="$(ss -ltnp 2>/dev/null | awk '/127.0.0.1:3100|:3100 / {while (match($0, /pid=[0-9]+/)) { print substr($0, RSTART+4, RLENGTH-4); $0=substr($0, RSTART+RLENGTH) }}' | sort -u || true)"
  if [ -n "$pids" ]; then
    echo "stopping previous listener(s) on :3100: $pids"
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    sleep 2
  fi
}

stop_local_backend
RESET_DB=1 RATE_LIMIT=off nohup ./start-backend.sh > /tmp/wellex-load-backend-matching.log 2>&1 &
BACKEND_SH_PID=$!
for i in $(seq 1 90); do
  if curl -sf http://127.0.0.1:3100/health >/dev/null; then
    break
  fi
  if ! kill -0 "$BACKEND_SH_PID" 2>/dev/null && [ "$i" -gt 5 ]; then
    echo "backend failed to start; last log lines:" >&2
    tail -40 /tmp/wellex-load-backend-matching.log >&2
    exit 1
  fi
  sleep 1
done
curl -sf http://127.0.0.1:3100/health >/dev/null || { echo "backend did not become healthy" >&2; tail -40 /tmp/wellex-load-backend-matching.log >&2; exit 1; }

# The start script execs node, so the child may have replaced the shell. Resolve the node pid via the port.
BACKEND_PID="$(ss -ltnp 2>/dev/null | awk '/127.0.0.1:3100|:3100 / {if (match($0, /pid=[0-9]+/)) { print substr($0, RSTART+4, RLENGTH-4); exit }}')"
if [ -z "${BACKEND_PID}" ]; then
  echo "could not resolve backend pid on :3100" >&2
  exit 1
fi
echo "backend pid=$BACKEND_PID"

node seed-matching.js 2>&1 | tee results/matching/seed.log
./machine-info.sh > results/matching/machine.txt
echo "rate limit: off (RATE_LIMIT_MAX_REQUESTS=1000000000)" >> results/matching/machine.txt
echo "scenario: matching (deep pre-seeded YES asks, crossing taker BUY YES @ 0.80)" >> results/matching/machine.txt

MODE=nolimit BACKEND_PID="$BACKEND_PID" node run-matching.js 2>&1 | tee results/matching/run.log
STATUS=${PIPESTATUS[0]}
echo "backend log lines during the run: $(wc -l < /tmp/wellex-load-backend-matching.log)" | tee -a results/matching/run.log
kill "$BACKEND_PID" 2>/dev/null || true
wait "$BACKEND_PID" 2>/dev/null || true
exit "$STATUS"
