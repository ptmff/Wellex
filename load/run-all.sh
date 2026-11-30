#!/usr/bin/env bash
# Full local load run: fresh DB -> prod backend -> seed -> autocannon. Usage: MODE=nolimit|limit ./run-all.sh
set -euo pipefail
cd "$(dirname "$0")"
MODE="${MODE:-nolimit}"
RL=off; [ "$MODE" = "limit" ] && RL=on
mkdir -p "results/$MODE"
pkill -f "node dist/main.js" 2>/dev/null || true; sleep 2
RESET_DB=1 RATE_LIMIT=$RL nohup ./start-backend.sh > "/tmp/wellex-load-backend-$MODE.log" 2>&1 &
for i in $(seq 1 60); do curl -sf http://127.0.0.1:3100/health >/dev/null && break; sleep 1; done
PID=$(pgrep -f "node dist/main.js" | head -1)
node seed.js
./machine-info.sh > "results/$MODE/machine.txt"
echo "rate limit: $RL (RATE_LIMIT_MAX_REQUESTS=$([ $RL = off ] && echo 1000000000 || echo 'default 300 / 60 s'))" >> "results/$MODE/machine.txt"
MODE=$MODE BACKEND_PID=$PID node run-load.js 2>&1 | tee "results/$MODE/run.log"
echo "backend warnings/errors during the run: $(wc -l < /tmp/wellex-load-backend-$MODE.log) log lines" | tee -a "results/$MODE/run.log"
pkill -f "node dist/main.js" || true
