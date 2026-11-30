#!/usr/bin/env bash
# 署名必須(REQUIRE_SIGNATURES=true)の店を手元で起動し、受信署名の実験(signature-experiment.ts)を回す
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PORT=${PORT:-8184}
DB_DIR=$ROOT/databases/signatures
mkdir -p "$DB_DIR"
for p in "$PORT" 8286; do
  if lsof -tiTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $p is in use" >&2; exit 1; fi
done
cd "$ROOT"
PRODUCTS_DB=$DB_DIR/products.db TRANSACTIONS_DB=$DB_DIR/transactions.db npx tsx scripts/seed-aclab.ts >/dev/null
(PORT=$PORT REQUIRE_SIGNATURES=true ALLOW_INSECURE_PROFILE_URLS=true CONFIRM_ON_STORE_PAGE=0 \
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
STORE_URL=http://localhost:$PORT npx tsx scripts/signature-experiment.ts
