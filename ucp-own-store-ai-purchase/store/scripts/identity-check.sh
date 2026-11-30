#!/usr/bin/env bash
# 会員連携の自前テスト(identity-check.ts)を、手元で起動した店(8185 番)に向けて回す
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT=${PORT:-8185}
TTL=${ACCESS_TOKEN_TTL:-5}
DB_DIR=$ROOT/databases/identity
mkdir -p "$DB_DIR"
if lsof -tiTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $PORT is in use" >&2; exit 1; fi
cd "$ROOT"
PRODUCTS_DB=$DB_DIR/products.db TRANSACTIONS_DB=$DB_DIR/transactions.db npx tsx scripts/seed-aclab.ts >/dev/null
(PORT=$PORT STORE_BASE_URL=http://localhost:$PORT IDENTITY_LINKING=1 ACCESS_TOKEN_TTL=$TTL CONFIRM_ON_STORE_PAGE=0 \
  PRODUCTS_DB=$DB_DIR/products.db TRANSACTIONS_DB=$DB_DIR/transactions.db \
  npx tsx src/index.ts >"$DB_DIR/store.log" 2>&1) &
STORE_PID=$!
cleanup() {
  pkill -P "$STORE_PID" 2>/dev/null || true
  kill "$STORE_PID" 2>/dev/null || true
  sleep 1
  P=$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true); [ -n "$P" ] && kill -9 $P 2>/dev/null || true
}
trap cleanup EXIT
for _ in $(seq 1 30); do curl -sf "http://localhost:$PORT/.well-known/ucp" >/dev/null && break; sleep 1; done
STORE_URL=http://localhost:$PORT ACCESS_TOKEN_TTL=$TTL npx tsx scripts/identity-check.ts
