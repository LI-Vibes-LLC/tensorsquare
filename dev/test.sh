#!/usr/bin/env bash
# Install, build, typecheck and test this checkout: the repository this script is in, never another one (QC-a1-7).
# Each step's full output goes to ${TMPDIR:-/tmp}/ts-check/<step>.log; only failures and the test summary are shown.
# Exits non-zero if any step fails. Node 24 and pnpm come from PATH (or, on a host that has it, the toolchain's env.sh).
#   bash dev/test.sh
set -uo pipefail
# The script's own file, through any symlink to it (QC-a1-rc-20); none when read from stdin, which is refused.
self=$(readlink -f -- "${BASH_SOURCE[0]:-}" 2>/dev/null) && [ -f "$self" ] || { echo "can't find this script's own file (run it as a file: bash dev/test.sh)" >&2; exit 1; }
root=$(cd "$(dirname -- "$self")/.." && pwd -P) || { echo "can't find the repository" >&2; exit 1; }
# A TensorSquare checkout, not any pnpm workspace: the Square's package name and its server.
{ [ -f "$root/pnpm-workspace.yaml" ] && [ -d "$root/apps/square-server" ] && grep -qE '^  "name": "tensorsquare",?$' "$root/package.json"; } ||
  { echo "$root is not a TensorSquare checkout" >&2; exit 1; }
if [ -f /srv/tensorsquare/toolchain/env.sh ]; then . /srv/tensorsquare/toolchain/env.sh || exit 1; fi
cd "$root" || exit 1
logs="${TMPDIR:-/tmp}/ts-check"
mkdir -p "$logs" || exit 1
failed=0
step() {
  local name=$1
  shift
  if "$@" >"$logs/$name.log" 2>&1; then
    echo "ok    $name"
  else
    echo "FAIL  $name (full log: $logs/$name.log)"
    grep -E "error|Error|FAIL|×|Expected|Received" "$logs/$name.log" | head -n 60
    failed=1
  fi
}
step install pnpm install --frozen-lockfile --reporter=append-only
step build pnpm build
step typecheck pnpm -r typecheck
# The Square's packages, then the Bank fork's own suite (TensorBank's tests, plus the fork's).
step test pnpm -r --filter '!./bank/**' test
step test-bank pnpm --filter @tensorbank/server test
grep -E "Tests " "$logs/test.log" "$logs/test-bank.log" || true
exit $failed
