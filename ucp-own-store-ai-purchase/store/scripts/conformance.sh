#!/usr/bin/env bash
# 公式適合テスト(Universal-Commerce-Protocol/conformance)を ACLAB Store に向けて回す。
# 1. テスト用の DB を作り直す 2. 店を確認画面オフで起動する 3. テストを 1 ファイルずつ回す(CI と同じ方式)
# 4. 結果を results/conformance/<日時>/ に保存して集計する 5. 店を止める
# 店の名刺の一番上は 8月版なので、公式テスト(4月版)は 4月版の名刺の起点 /v/2026-04-08 に向ける
# pytest 経由だと conftest.py が引数を捨てて ACLAB の設定が効かないので、ファイル単位で回す。
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CONF_DIR=${CONF_DIR:-$ROOT/vendor/conformance}
CONF_SHA=016ecbc22240affdec4429a60d539bedd04ab51b
PORT=${PORT:-8183}
SECRET=${SIMULATION_SECRET:-aclab-conformance-secret}
FIX=${FIX:-$ROOT/conformance/aclab}
STAMP=$(date +%Y%m%dT%H%M%S)
OUT=${OUT:-$ROOT/results/conformance/$STAMP${LABEL:+-$LABEL}}
DB_DIR=$ROOT/databases/conformance

if [ ! -d "$CONF_DIR/.git" ]; then
  git clone -q https://github.com/Universal-Commerce-Protocol/conformance "$CONF_DIR"
fi
git -C "$CONF_DIR" fetch -q origin 2>/dev/null || true
git -C "$CONF_DIR" checkout -q "$CONF_SHA"
# PyPI の ucp-sdk 0.4.6 を使う(README どおり python-sdk の main を使うと 0.5.0 が入り ImportError になる)
(cd "$CONF_DIR" && uv sync --no-sources -q)

for p in 8284 8285 "$PORT"; do
  if lsof -tiTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $p is in use" >&2
    exit 1
  fi
done

mkdir -p "$OUT" "$DB_DIR"
PRODUCTS_DB=$DB_DIR/products.db TRANSACTIONS_DB=$DB_DIR/transactions.db npx tsx scripts/seed-aclab.ts >/dev/null

# 店を起動(確認画面はオフ。公式テストは確定まで進むことを求める)
(cd "$ROOT" && PORT=$PORT CONFIRM_ON_STORE_PAGE=${CONFIRM_ON_STORE_PAGE:-0} SIMULATION_SECRET=$SECRET ALLOW_INSECURE_PROFILE_URLS=true \
  REQUIRE_SIGNATURES=${REQUIRE_SIGNATURES:-false} REJECT_RAW_CARD_NUMBER=${REJECT_RAW_CARD_NUMBER:-0} \
  PRODUCTS_DB=$DB_DIR/products.db TRANSACTIONS_DB=$DB_DIR/transactions.db \
  npx tsx src/index.ts >"$OUT/store.log" 2>&1) &
STORE_PID=$!
cleanup() {
  pkill -P "$STORE_PID" 2>/dev/null || true
  kill "$STORE_PID" 2>/dev/null || true
  for _ in 1 2 3 4 5; do lsof -tiTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 || break; sleep 1; done
  P=$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true); [ -n "$P" ] && kill -9 $P 2>/dev/null || true
}
trap cleanup EXIT
for _ in $(seq 1 30); do curl -sf "http://localhost:$PORT/.well-known/ucp" >/dev/null && break; sleep 1; done

# 追加のテスト(公式に未マージの PR など)を一緒に回す。例: EXTRA_TESTS=conformance/extra/cart_test_pr108.py
EXTRA_COPIES=()
for x in ${EXTRA_TESTS:-}; do
  dest="$CONF_DIR/extra_$(basename "${x%.py}")_test.py"
  cp "$ROOT/$x" "$dest"
  EXTRA_COPIES+=("$dest")
done
trap 'rm -f "${EXTRA_COPIES[@]:-}"; cleanup' EXIT

START=$(date +%s)
for f in $(cd "$CONF_DIR" && ls *_test.py); do
  (cd "$CONF_DIR" && uv run --no-sources python "$f" \
    --server_url="http://localhost:$PORT/v/2026-04-08" \
    --simulation_secret="$SECRET" \
    --conformance_input="$FIX/conformance_input.json" \
    --fixture_config="$FIX/test_fixtures.json" \
    --test_data_dir="$FIX" \
    --xml_output_file="$OUT/${f%.py}.xml") >"$OUT/${f%.py}.log" 2>&1 || true
done
END=$(date +%s)

{
  echo "conformance: $CONF_SHA"
  echo "store: $(git -C "$ROOT" rev-parse --short HEAD)$(git -C "$ROOT" diff --quiet || echo '+dirty')"
  echo "fixtures: $FIX"
  echo "require_signatures: ${REQUIRE_SIGNATURES:-false}"
  echo "confirm_on_store_page: ${CONFIRM_ON_STORE_PAGE:-0}"
  echo "reject_raw_card_number: ${REJECT_RAW_CARD_NUMBER:-0}"
  echo "extra_tests: ${EXTRA_TESTS:-}"
  echo "seconds: $((END - START))"
} >"$OUT/meta.txt"
python3 "$ROOT/scripts/conformance_summary.py" "$OUT" | tee "$OUT/summary.txt"
