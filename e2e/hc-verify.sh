#!/usr/bin/env bash
# Runs the hill-climb Playwright suite (<worktree>/e2e) in the pinned Playwright image against a running demo
# (e2e/hc.sh start <port>), with the host network so 127.0.0.1:<port> is the demo. The container runs as the
# tensorsquare user's uid and gid with HOME in the container's /tmp, so every file it writes (node_modules, out/) belongs to
# tensorsquare and nothing is left owned by root. Results: <worktree>/e2e/out/ (cleared first). Two Playwright passes:
# the main one (desktop and phone projects, in parallel), then the flow walkthroughs (flows-desktop, flows-phone, one at a
# time, since they change the demo); the [grep] applies to both. Exit code: 0 only if both passed.
# One run at a time per worktree, and the demo's port held for the whole run (/tmp/ts-hc-worktree-<name>.lock,
# /tmp/ts-hc-<port>.lock). TensorBank's harness (tb-hc-verify, /tmp/tb-hc-*) is separate and never touched.
#
# Self-contained: on the host it only validates its arguments (reading the worktree as tensorsquare) and calls docker
# (directly, or sudo -n docker), and runs no code from the worktree, so a user who may use docker runs an installed copy
# of it:
#   install (again after this file changes):
#     sudo -n -u tensorsquare cat /srv/tensorsquare/work/<name>/e2e/hc-verify.sh > ~/bin/ts-hc-verify && chmod 755 ~/bin/ts-hc-verify
#   run:
#     ~/bin/ts-hc-verify /srv/tensorsquare/work/<name> <port> [grep]
# TS_E2E_WORKERS=<n> in the environment sets Playwright's worker count (default 2).
set -euo pipefail

IMAGE=mcr.microsoft.com/playwright:v1.64.1-noble
wt=${1:-}
port=${2:-}
grep=${3:-}
[[ "$wt" =~ ^/srv/tensorsquare/work/[a-z0-9-]+$ ]] || { echo "usage: ts-hc-verify /srv/tensorsquare/work/<name> <port> [grep]" >&2; exit 2; }
[[ "$port" =~ ^76[1-9][0-9]$ ]] || { echo "port must be 7610-7699, not $port" >&2; exit 2; }
[[ -z "${TS_E2E_WORKERS:-}" || "$TS_E2E_WORKERS" =~ ^[1-8]$ ]] || { echo 'TS_E2E_WORKERS must be 1-8' >&2; exit 2; }

refuse() {
  echo "ts-hc-verify: refusing: $*" >&2
  exit 2
}
# The worktree is read as tensorsquare, whose files it is (and whoever runs this may not see into /srv/tensorsquare).
as_ts() {
  if [[ "$(id -un)" == tensorsquare ]]; then "$@"; else sudo -n -u tensorsquare -- "$@"; fi
}
uid=$(id -u tensorsquare)
gid=$(id -g tensorsquare)

# What the demo's build is made from: kept identical with fingerprint in hc.sh.
fingerprint() {
  (
    cd -- "$1"
    export LC_ALL=C
    {
      for d in apps packages bank/apps; do
        if [[ -d $d ]]; then find "$d" \( -name node_modules -o -name dist \) -prune -o -type f -print0; fi
      done
      for f in package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json bank/tsconfig.base.json dev/demo-hc.mjs; do
        if [[ -f $f ]]; then printf '%s\0' "$f"; fi
      done
    } | sort -z | xargs -0 -r sha256sum -- | sha256sum | cut -c1-32
  )
}

# The folder mounted writable into the container, by its physical path, as hc.sh checks the worktree it builds: no
# symlink on the way, directly under /srv/tensorsquare/work, never the deployed checkout or inside it.
[[ "$(as_ts realpath -e -- /srv/tensorsquare/work)" == /srv/tensorsquare/work ]] || refuse '/srv/tensorsquare/work is not the folder itself'
src=$(as_ts realpath -e -- /srv/tensorsquare/src) || refuse 'the deployed checkout cannot be resolved'
! as_ts test -L "$wt" -o -L "$wt/e2e" || refuse "$wt or its e2e folder is a symlink"
real=$(as_ts realpath -e -- "$wt") || refuse "$wt does not exist"
e2e=$(as_ts realpath -e -- "$wt/e2e") || refuse "$wt/e2e does not exist"
[[ "$real" == "$wt" && "$e2e" == "$wt/e2e" ]] || refuse "$wt resolves to $real"
case "$real/" in "$src"/* | /srv/tensorsquare/src/*) refuse "$real is the deployed checkout" ;; esac
! as_ts test "$real" -ef "$src" || refuse "$real is the deployed checkout"
as_ts test -e "$real/.git" || refuse "$real is not a git worktree"

if docker info >/dev/null 2>&1; then
  docker=(docker)
elif sudo -n docker info >/dev/null 2>&1; then
  docker=(sudo -n docker)
else
  echo "$(id -un) cannot run docker (directly or with sudo -n)" >&2
  exit 3
fi
# The worktree's lock (hc.sh lock_worktree), held for the whole run: one verify at a time per worktree, as runs share its
# e2e/node_modules and e2e/out; and no start (whose build rewrites the apps/*/dist the demo serves) or sync (which
# replaces the sources and the tests mounted below) until it ends. Then the port's lock (hc.sh's), held shared for the
# whole run: start and stop wait until the run ends, so the demo checked below is the one tested throughout. Taken in that
# order, as hc.sh does. Both files are made by tensorsquare and opened here only to read (flock needs no more).
lockfile() {
  as_ts bash -c 'umask 022; [ -e "$1" ] || : >>"$1"' lockfile "$1" || refuse "cannot make $1"
}
name=${real##*/}
lockfile "/tmp/ts-hc-worktree-$name.lock"
lockfile "/tmp/ts-hc-$port.lock"
exec 6<"/tmp/ts-hc-worktree-$name.lock" 7<"/tmp/ts-hc-$port.lock"
flock -w 3600 6 || { echo "a sync, start or another verify of $real is still running; try again" >&2; exit 1; }
flock -s -w 900 7 || { echo "hc.sh is still busy with port $port; try again" >&2; exit 1; }

if ! curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$port/api/v1/session"; then
  echo "nothing answers on 127.0.0.1:$port; start the demo first (as tensorsquare: bash e2e/hc.sh start $port)" >&2
  exit 2
fi
# The demo there is this worktree's, built from its sources as they are now: not another candidate's, nor one started
# before the last sync.
want="$real $(as_ts bash -c "$(declare -f fingerprint); fingerprint \"\$1\"" fingerprint "$real")"
got=$(curl -fsS --max-time 5 "http://127.0.0.1:$port/__hc/id" 2>/dev/null || true)
if [[ "$got" != "$want" ]]; then
  if [[ "${got%% *}" == "$real" ]]; then
    echo "the demo on $port was built from older sources; start it again (as tensorsquare: bash e2e/hc.sh start $port)" >&2
  else
    echo "the demo on $port is not $real's (${got:-it does not say whose it is}); start this worktree's own (bash e2e/hc.sh start <port>)" >&2
  fi
  exit 2
fi
# And the build it serves is that one: its pages come from apps/web/dist and bank/apps/web/dist as they are now, which a
# start of this worktree on another port, from other sources, rebuilds under it. The stamps hc.sh writes after a build say
# whose it is (built_as there); a dist without them, or rebuilt since, is refused.
for pkg in apps/square-server apps/web bank/apps/server bank/apps/web; do
  if [[ "$(as_ts cat -- "$real/$pkg/dist/.hc-built" 2>/dev/null || true)" != "${want#* }" ]]; then
    echo "$real/$pkg/dist is not the build the demo on $port was started from; start it again (as tensorsquare: bash e2e/hc.sh start $port)" >&2
    exit 2
  fi
done

args=()
[[ -n "$grep" ]] && args=(--grep "$grep")
# --mount (not -v): a missing source is an error, never a root-owned directory created on the host.
"${docker[@]}" run --rm --network host --ipc host --init --user "$uid:$gid" \
  -e HOME=/tmp/home -e CI=1 -e TS_E2E_URL="http://127.0.0.1:$port" -e TS_E2E_WORKERS="${TS_E2E_WORKERS:-2}" \
  --mount "type=bind,src=$e2e,dst=/e2e" -w /e2e "$IMAGE" \
  bash -c 'set -e
    mkdir -p "$HOME"
    # Installed again when the manifest or lockfile says something else, whatever their timestamps.
    want=$(sha256sum package.json package-lock.json)
    if [ "$(cat node_modules/.hc-installed 2>/dev/null)" != "$want" ]; then
      npm ci --no-audit --no-fund --loglevel=error
      printf "%s\n" "$want" > node_modules/.hc-installed
    fi
    rm -rf out
    mkdir -p out
    # Two passes: everything that leaves the demo as it is, in parallel; then the flow walkthroughs, which change it, one
    # at a time (playwright.config.ts). The exit code is 0 only if both passed.
    set +e
    npx playwright test --project=desktop --project=phone "$@"
    main=$?
    TS_E2E_PHASE=flows npx playwright test --project=flows-desktop --project=flows-phone --pass-with-no-tests "$@"
    flows=$?
    echo "hc-verify: main pass exit $main, flows pass exit $flows"
    [ "$main" -eq 0 ] && [ "$flows" -eq 0 ]' hc-verify "${args[@]}"
