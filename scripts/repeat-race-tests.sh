#!/usr/bin/env bash
# Repeat the concurrency / cancel-race / YooKassa webhook suites N times (default 10).
#
# Suites counted by this script (17 Jest cases as of the tests/full-suite merge):
#   backend/test/integration/concurrency.test.ts  — 9 cases
#     (4 parallel trading, 5 cancellation; one of those is it.failing BUG-12,
#      which Jest counts as passed only while the bug is still present)
#   backend/test/api/payments.yookassa.api.test.ts — 8 cases
#     (webhook idempotency / parallel delivery, plus related payment checks;
#      not every case is a race)
#
# Not included: the 1 concurrent daily-bonus test in
# backend/test/integration/economy.test.ts.
#
# Usage (from anywhere in the repo):
#   ./scripts/repeat-race-tests.sh
#   REPEATS=10 ./scripts/repeat-race-tests.sh
#
# Environment is the same as the Jest suite (defaults in backend/test/setup/env.ts):
# Postgres on localhost:5433, database name must contain "test", Redis on 6379 / DB 15.
# Refuses to run against a non-test database. Never points at production.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BACKEND="$ROOT/backend"
REPEATS="${REPEATS:-10}"
DB_NAME="${DB_NAME:-prediction_market_test}"

if ! grep -qi 'test' <<<"$DB_NAME"; then
  echo "Refusing to run against database \"$DB_NAME\" (name must contain \"test\")" >&2
  exit 1
fi

if [ ! -d "$BACKEND/node_modules/jest" ]; then
  echo "jest is not installed in $BACKEND (run npm ci there first)" >&2
  exit 1
fi

FILES=(
  test/integration/concurrency.test.ts
  test/api/payments.yookassa.api.test.ts
)

cd "$BACKEND"

echo "# repeat-race-tests.sh"
echo "# started: $(date -Is)"
echo "# cwd: $BACKEND"
echo "# git: $(git -C "$ROOT" rev-parse --short HEAD) ($(git -C "$ROOT" rev-parse --abbrev-ref HEAD))"
echo "# repeats: $REPEATS"
echo "# files:"
for f in "${FILES[@]}"; do echo "#   $f"; done
echo "# DB_HOST=${DB_HOST:-localhost} DB_PORT=${DB_PORT:-5433} DB_NAME=$DB_NAME REDIS_HOST=${REDIS_HOST:-localhost} REDIS_PORT=${REDIS_PORT:-6379}"
echo

passed=0
failed=0
failed_runs=()

for i in $(seq 1 "$REPEATS"); do
  echo "========== repeat $i / $REPEATS =========="
  if npx jest --ci --runInBand --colors=false "${FILES[@]}"; then
    echo "RESULT repeat $i: PASS"
    passed=$((passed + 1))
  else
    ec=$?
    echo "RESULT repeat $i: FAIL (exit $ec)"
    failed=$((failed + 1))
    failed_runs+=("$i")
  fi
  echo
done

echo "========== summary =========="
echo "finished: $(date -Is)"
echo "repeats: $REPEATS  passed: $passed  failed: $failed"
if [ "$failed" -eq 0 ]; then
  echo "all $REPEATS repeats passed"
  exit 0
else
  echo "failed repeats: ${failed_runs[*]}"
  exit 1
fi
