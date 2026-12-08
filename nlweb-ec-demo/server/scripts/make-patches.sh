#!/usr/bin/env bash
# Regenerate server/patches/*.patch as unified diffs between the pinned upstream files and the
# overrides. The overrides are what the image uses; the patches exist so a reader can see the
# change without a checkout.
#
#   NLWEB_SRC=<checkout at b423f15> bash demos/nlweb/server/scripts/make-patches.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
: "${NLWEB_SRC:?set NLWEB_SRC to a clean nlweb-ai/NLWeb checkout at b423f15}"

# One patch per purpose; a patch may cover several files.
make_patch() {
  local name="$1" out rel tmp
  shift
  out="${HERE}/patches/${name}.patch"
  tmp="$(mktemp)"
  : > "${out}"
  for rel in "$@"; do
    (cd "${NLWEB_SRC}" && git show "HEAD:${rel}") > "${tmp}"
    diff -u --label "a/${rel}" --label "b/${rel}" "${tmp}" "${HERE}/overrides/${rel}" \
      >> "${out}" || true
  done
  rm -f "${tmp}"
  echo "wrote patches/${name}.patch ($(grep -c '^[+-]' "${out}") changed lines)"
}

make_patch P1-anthropic-provider AskAgent/python/llm_providers/anthropic.py
make_patch P2-high-level-limits AskAgent/python/core/llm.py
make_patch P4-auth-shared-secret \
  AskAgent/python/webserver/middleware/auth.py \
  AskAgent/python/core/utils/nlweb_client.py
