#!/usr/bin/env bash
# Starts the PRODUCTION build (node dist/main.js) of the backend on the LOCAL stand for load tests.
# Never point this at production: DB/Redis are local, all secrets below are throw-away values.
#   RATE_LIMIT=off  -> RATE_LIMIT_MAX_REQUESTS=1000000000 (global limiter effectively disabled)
#   RATE_LIMIT=on   -> default from src/config (300 requests / 60 s per key)
set -euo pipefail
cd "$(dirname "$0")/../backend"

export NODE_ENV=production
export PORT="${PORT:-3100}" HOST=127.0.0.1
export DB_HOST="${DB_HOST:-localhost}" DB_PORT="${DB_PORT:-5433}" DB_NAME="${DB_NAME:-prediction_market_load}"
export DB_SSL="${DB_SSL:-false}"  # local PG without TLS (DB_SSL is a documented config option)
export DB_USER="${DB_USER:-postgres}" DB_PASSWORD="${DB_PASSWORD:-secret}"
export REDIS_HOST="${REDIS_HOST:-localhost}" REDIS_PORT="${REDIS_PORT:-6379}" REDIS_DB="${REDIS_DB:-14}"
export JWT_ACCESS_SECRET=load-test-access-secret-0123456789abcdef
export JWT_REFRESH_SECRET=load-test-refresh-secret-0123456789abcde
export ADMIN_SECRET_KEY=load-test-admin-key
export INITIAL_USER_BALANCE=1000000
export SEED_ON_START=true INGEST_ON_START=false
export PAYMENT_PROVIDER=mock AD_PROVIDER=mock
export LOG_LEVEL="${LOG_LEVEL:-warn}" LOG_DIR=/tmp/wellex-load-logs
if [ "${RATE_LIMIT:-off}" = "off" ]; then export RATE_LIMIT_MAX_REQUESTS=1000000000; fi

case "$DB_NAME" in *load*|*test*) ;; *) echo "refusing: DB_NAME must contain 'load' or 'test'"; exit 1;; esac
if [ "${RESET_DB:-0}" = "1" ]; then
  PGPASSWORD="$DB_PASSWORD" psql -q -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" \
    -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
  node -e "const R=require('ioredis');const r=new R({host:process.env.REDIS_HOST,port:+process.env.REDIS_PORT,db:+process.env.REDIS_DB});r.flushdb().then(()=>r.quit())"
fi
exec node dist/main.js
