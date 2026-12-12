#!/usr/bin/env bash
# Copies the Bank fork's credential detector into packages/policy/src/detector (B17), unchanged. Run after a TensorBank
# subtree pull that changes any of these files; packages/policy/test/detector.test.ts fails until it is run.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
for f in secrets.ts secretscan.ts html-entities.ts textmemo.ts; do
  cp "$root/bank/apps/server/src/$f" "$root/packages/policy/src/detector/$f"
done
# TensorBank's timing rules for the Square's schedules (B21), unchanged too: apps/square-server/test/b21.test.ts checks.
cp "$root/bank/apps/server/src/cron.ts" "$root/apps/square-server/src/schedule/cron.ts"
echo "detector and timing rules copied from bank/apps/server/src"
