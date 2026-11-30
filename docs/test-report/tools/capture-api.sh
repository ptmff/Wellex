#!/usr/bin/env bash
# Real responses of the LOCAL stand (never production): one market and its order book.
set -euo pipefail
BASE="${BASE_URL:-http://127.0.0.1:3100}"
case "$BASE" in http://127.0.0.1*|http://localhost*) ;; *) echo "local stand only"; exit 1;; esac
M=$(node -e "console.log(require('$(dirname "$0")/../../../load/.state.json').markets[0])")
echo "\$ curl -s $BASE/api/v1/markets/$M | jq '.data | {id,title,status,prices,stats,closesAt,creator}'"
curl -s "$BASE/api/v1/markets/$M" | jq '.data | {id,title,status,prices,stats,closesAt,creator}'
echo "\$ curl -s $BASE/api/v1/orders/book/$M | jq '.data | {marketId, yesBids: .yesBids[:4], yesAsks: .yesAsks[:4], spread, midPrice}'"
curl -s "$BASE/api/v1/orders/book/$M" | jq '.data | {marketId, yesBids: .yesBids[:4], yesAsks: .yesAsks[:4], spread, midPrice}'
