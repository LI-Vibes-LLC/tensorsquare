#!/usr/bin/env bash
# UI hill-climb harness (TensorBank's e2e/hc.sh, ported): a fixture-only demo of the owner's app from a worktree under
# /srv/tensorsquare/work, and the Playwright suite against it. Never touches /srv/tensorsquare/src or real data, and
# nothing of TensorBank's (/srv/tensorbank, its ports 7499-7599, its tb-hc-* files). See e2e/README.md.
#
#   As tensorsquare: bash e2e/hc.sh start <port>          build if the sources changed, start the demo, print its URL
#                    bash e2e/hc.sh stop <port>           stop this worktree's demo and remove its run files
#                    bash e2e/hc.sh status <port>
#   Needs docker:    bash e2e/hc.sh verify <port> [grep]  runs e2e/hc-verify.sh (if this user cannot use docker, a user
#                    who can runs an installed copy instead: ts-hc-verify <worktree> <port> [grep], see hc-verify.sh)
#
# <port> is 7610-7699 (loopback only; the demo also listens on <port>+100, +200, +300, +400 and +500: dev/demo-hc.mjs;
# give each worktree its own port). Run files live
# in /tmp/ts-hc-<port> (pid, owner, logs, the demo's temporary data); /tmp/ts-hc-<port>.lock lets one start, stop or status
# at a time use a port, and /tmp/ts-hc-worktree-<name>.lock keeps a start, a sync and a verify of one worktree apart.
set -euo pipefail

cmd=${1:-}
port=${2:-}
usage() {
  echo 'usage: bash e2e/hc.sh start|stop|status|verify <port> [grep]' >&2
  exit 2
}
refuse() {
  echo "hc.sh: refusing: $*" >&2
  exit 2
}
[[ -n "$cmd" && -n "$port" ]] || usage
[[ "$port" =~ ^76[1-9][0-9]$ ]] || { echo "port must be 7610-7699, not $port" >&2; exit 2; }

# The worktree, by its physical path. The spelling is not enough: a symlink (the worktree, its e2e folder, or a folder
# above them) could lead into the deployed checkout, which a build here would rewrite. It must be a worktree directly under
# /srv/tensorsquare/work, reached without a symlink, and never /srv/tensorsquare/src or inside it; everything below uses
# that resolved path.
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -L)
asked=$(dirname -- "$here")
[[ "$asked" =~ ^/srv/tensorsquare/work/[a-z0-9-]+$ ]] || refuse "hc.sh runs only from a worktree under /srv/tensorsquare/work (this is $asked)"
[[ "$(realpath -e -- /srv/tensorsquare/work)" == /srv/tensorsquare/work ]] || refuse '/srv/tensorsquare/work is not the folder itself'
src=$(realpath -e -- /srv/tensorsquare/src) || refuse 'the deployed checkout cannot be resolved'
[[ ! -L "$asked" && ! -L "$asked/e2e" && ! -L "${BASH_SOURCE[0]}" ]] || refuse "$asked, its e2e folder or hc.sh is a symlink"
root=$(realpath -e -- "$asked") || refuse "$asked cannot be resolved"
[[ "$root" == "$asked" && "$(realpath -e -- "$asked/e2e")" == "$asked/e2e" ]] || refuse "$asked resolves to $root"
case "$root/" in "$src"/* | /srv/tensorsquare/src/*) refuse "$root is the deployed checkout" ;; esac
[[ ! "$root" -ef "$src" ]] || refuse "$root is the deployed checkout"
[[ -e "$root/.git" ]] || refuse "$root is not a git worktree"
here=$root/e2e

run=/tmp/ts-hc-$port
url=http://127.0.0.1:$port

# What the demo's build is made from: every file of the Square's apps and packages, the TensorBank fork's apps (its server
# and web app: the demo runs a TensorBank beside the Square), the shared configuration and the demo, by path and content,
# so a changed, older, added or deleted file all count, whatever its timestamp. Kept identical with fingerprint in
# hc-verify.sh, which checks that the demo it tests is this worktree's current build.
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
# What the installed dependencies are made from: the manifests (the Bank fork's too: it is in the workspace), the
# lockfile and the workspace.
install_fingerprint() {
  (
    cd -- "$1"
    export LC_ALL=C
    {
      for d in apps packages bank/apps; do
        if [[ -d $d ]]; then find "$d" \( -name node_modules -o -name dist \) -prune -o -type f -name package.json -print0; fi
      done
      for f in package.json pnpm-workspace.yaml pnpm-lock.yaml; do
        if [[ -f $f ]]; then printf '%s\0' "$f"; fi
      done
    } | sort -z | xargs -0 -r sha256sum -- | sha256sum | cut -c1-32
  )
}

pid_of() { cat "$run/pid" 2>/dev/null || true; }
# When a process started, in clock ticks since boot: field 22 of /proc/<pid>/stat (the fields after the command name,
# which may hold spaces, start at field 3).
started_at() { sed -E 's/^.*\) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
# The run files' demo, still running: not merely a process with its pid. A pid is reused once the demo has gone (its
# two-hour exit leaves the run files behind), by any process. So the process must also have started when the one
# launched did, run in the owner's worktree, and be this demo; anything else is never signalled.
alive() {
  local pid started owner
  pid=$(pid_of)
  started=$(cat "$run/started" 2>/dev/null || true)
  owner=$(owner_of)
  [[ "$pid" =~ ^[0-9]+$ && -n "$started" && -n "$owner" ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  [[ "$(started_at "$pid")" == "$started" && "$(readlink "/proc/$pid/cwd" 2>/dev/null)" == "$owner" ]] || return 1
  tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q 'dev/demo-hc.mjs'
}
answers() { curl -fsS -o /dev/null --max-time 3 "$url/api/v1/session" 2>/dev/null; }
# Whose demo answers on the port, and of which build: "<worktree> <fingerprint>", as the demo says itself.
demo_id() { curl -fsS --max-time 3 "$url/__hc/id" 2>/dev/null || true; }
# The worktree that started the run files' demo.
owner_of() { cut -d' ' -f1 "$run/owner" 2>/dev/null || true; }

# Stops the run files' demo, if it is still the one launched, and removes the run files (stale ones without a signal).
stop_demo() {
  local pid
  pid=$(pid_of)
  if alive; then
    kill -TERM "$pid" # the demo closes its databases and removes its data dir on SIGTERM
    for _ in $(seq 1 20); do alive || break; sleep 0.5; done
    if alive; then kill -KILL "$pid" || true; fi
  fi
  rm -rf "$run"
}

# The builds a demo runs: the Square's server and web app, and TensorBank's server and web app (built for /bank/).
BUILT=(apps/square-server apps/web bank/apps/server bank/apps/web)

# Whether each of BUILT's dist folders holds the build of these sources ($1: their fingerprint), as their stamps say
# (hc-verify.sh checks them the same way): a demo serves apps/web/dist and bank/apps/web/dist from disk as they are now, so
# a start of this worktree on another port, from other sources, can rebuild them under a demo that still names the first.
built_as() {
  local pkg
  for pkg in "${BUILT[@]}"; do
    [[ "$(cat -- "$root/$pkg/dist/.hc-built" 2>/dev/null || true)" == "$1" ]] || return 1
  done
}

# Installs the dependencies when their manifests or lockfile changed (or there are none), and builds the server (with the
# packages it uses), the web app, TensorBank's server and TensorBank's web app (with the base /bank/, as the root build
# makes it) when the sources differ from those of the last build ($1: their fingerprint).
build_if_needed() {
  local fp=$1 ifp pkg
  cd "$root"
  ifp=$(install_fingerprint "$root")
  if [[ ! -d node_modules || ! -d apps/square-server/node_modules || ! -d apps/web/node_modules || ! -d bank/apps/server/node_modules || ! -d bank/apps/web/node_modules || "$(cat node_modules/.hc-installed 2>/dev/null)" != "$ifp" ]]; then
    echo 'installing dependencies (pnpm install --frozen-lockfile)…'
    pnpm install --frozen-lockfile >"$run/install.log" 2>&1 || { tail -40 "$run/install.log" >&2; return 1; }
    echo "$ifp" >node_modules/.hc-installed
  fi
  if ! built_as "$fp"; then
    echo 'building (the server, the web app and TensorBank)…'
    for pkg in "${BUILT[@]}"; do rm -f "$pkg/dist/.hc-built"; done
    { pnpm --filter '@tensorsquare/square-server...' --filter '@tensorsquare/web...' --filter '@tensorbank/server...' build &&
      pnpm --filter @tensorbank/web exec vite build --base /bank/; } >"$run/build.log" 2>&1 || { tail -40 "$run/build.log" >&2; return 1; }
    for pkg in "${BUILT[@]}"; do echo "$fp" >"$pkg/dist/.hc-built"; done
  fi
}

# The worktree's lock, held by whatever changes its files or relies on them staying as they are: a start, whose build
# rewrites the apps/*/dist that a demo of this worktree serves (on any port); a sync from another copy, which replaces its
# sources and tests; and a verify (hc-verify.sh), from before its checks until its tests end. Always taken before a port's
# lock, never while holding one (hc-verify.sh keeps the same order), so none waits on another that waits on it. Made by
# tensorsquare and readable by all: the verifying user opens it only to read, which is all flock needs.
lock_worktree() {
  local f=/tmp/ts-hc-worktree-${1##*/}.lock
  (umask 022 && { [[ -e $f ]] || : >>"$f"; })
  exec 9<"$f"
  flock -w 3600 9
}
if [[ "$cmd" == start ]]; then
  lock_worktree "$root" || { echo "a sync, start or verify of $root is still busy; try again" >&2; exit 1; }
fi

# One start or stop at a time on a port, whichever worktree asks (the demo itself doesn't hold the lock), and never while
# a verify is testing the demo there: hc-verify.sh holds the lock shared for its whole run, as status does. Readable by
# all, so the verifying user can open it to lock it.
if [[ "$cmd" != verify ]]; then
  exec 8>>"/tmp/ts-hc-$port.lock"
  chmod 644 "/tmp/ts-hc-$port.lock" 2>/dev/null || true
  if [[ "$cmd" == status ]]; then lock=(-s); else lock=(); fi
  flock "${lock[@]}" -w 900 8 || { echo "another hc.sh, or a verify, is still busy with port $port; try again" >&2; exit 1; }
fi

case "$cmd" in
  start)
    fp=$(fingerprint "$root")
    if alive || answers; then
      id=$(demo_id)
      # Its build must still be on disk too: a start on another port, from other sources, rebuilds the dist this demo
      # serves its pages from.
      if [[ "$id" == "$root $fp" ]] && alive && built_as "$fp"; then
        echo "already running: $url (pid $(pid_of))"
        exit 0
      fi
      # This worktree's demo, of sources changed since it was built, or serving a build of other sources since: started
      # again, from a new build. Anything else on the port (another worktree's demo, another program) is left alone.
      if alive && [[ "$(owner_of)" == "$root" ]]; then
        if [[ "$id" == "$root $fp" ]]; then
          echo "restarting: apps/*/dist was rebuilt from other sources since the demo on $port started"
        else
          echo "restarting: the sources changed since the demo on $port was built"
        fi
        stop_demo
      else
        who=${id%% *}
        echo "port $port is in use${who:+ by the demo of $who} (stop it from there, or pick another port)" >&2
        exit 1
      fi
    fi
    # The demo's own ports must be free too (its listener, Grok Fixture, the Road's other Square, TensorBank's two sides).
    for p in "$port" $((port + 100)) $((port + 200)) $((port + 300)) $((port + 400)) $((port + 500)); do
      if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$p/"; then
        echo "something else answers on 127.0.0.1:$p; pick another port" >&2
        exit 1
      fi
    done
    rm -rf "$run"
    mkdir -p "$run"
    chmod 700 "$run"
    # shellcheck disable=SC1091
    source /srv/tensorsquare/toolchain/env.sh
    build_if_needed "$fp" || { rm -rf "$run"; exit 1; }
    cd "$root"
    echo "$root $fp" >"$run/owner"
    # TMPDIR keeps the demo's temporary data inside the run dir. setsid: it outlives this shell (and an SSH session).
    # DEMO_HC_ID: what it answers on /__hc/id, so start, status and verify know whose build it is. env -i: nothing else
    # from this shell reaches it, so it is exactly the build it names (no DEMO_LOGIN, no NODE_OPTIONS). Only the
    # toolchain's PATH is passed.
    env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 TMPDIR="$run" DEMO_PORT="$port" DEMO_TTL_SEC=7200 DEMO_HC_ID="$root $fp" \
      setsid node dev/demo-hc.mjs </dev/null >"$run/demo.log" 2>&1 8>&- 9<&- &
    echo $! >"$run/pid"
    # What the pid names: this process, from when it started (alive checks it, so a reused pid is never taken for it).
    started_at $! >"$run/started" || true
    # Ready once it says whose build it is: the demo answers /__hc/id only after its fixtures are all in place.
    for _ in $(seq 1 120); do
      answers && [[ "$(demo_id)" == "$root $fp" ]] && break
      if ! alive; then
        echo 'the demo exited:' >&2
        tail -40 "$run/demo.log" >&2
        rm -rf "$run"
        exit 1
      fi
      sleep 0.5
    done
    if ! answers || [[ "$(demo_id)" != "$root $fp" ]]; then
      echo "the demo did not answer as this worktree's build (with its fixtures in place) on $url within 60 s" >&2
      tail -40 "$run/demo.log" >&2
      stop_demo
      exit 1
    fi
    # A fixture step that failed is said, not fatal (the demo starts with the rest).
    grep -h 'demo-hc: ' "$run/demo.log" >&2 || true
    echo "$url"
    ;;
  stop)
    if [[ ! -d $run ]]; then
      echo "nothing running on $port (no $run)"
      exit 0
    fi
    owner=$(owner_of)
    if [[ -n "$owner" && "$owner" != "$root" && -d "$owner" ]]; then
      echo "the demo on $port is $owner's; stop it from there" >&2
      exit 1
    fi
    stop_demo
    echo "stopped $port"
    ;;
  status)
    if ! alive || ! answers; then
      echo "not running on $port"
      exit 1
    fi
    id=$(demo_id)
    fp=$(fingerprint "$root")
    if [[ "$id" == "$root $fp" ]] && ! built_as "$fp"; then
      echo "running: $url (pid $(pid_of)), but apps/*/dist has since been rebuilt from other sources: start it again"
      exit 1
    elif [[ "$id" == "$root $fp" ]]; then
      echo "running: $url (pid $(pid_of))"
    elif [[ "${id%% *}" == "$root" ]]; then
      echo "running: $url (pid $(pid_of)), built from older sources: start it again"
      exit 1
    else
      echo "running: $url (pid $(pid_of)), but not this worktree's demo (${id:-an unknown one})"
      exit 1
    fi
    ;;
  verify)
    if docker info >/dev/null 2>&1 || sudo -n docker info >/dev/null 2>&1; then
      exec bash "$here/hc-verify.sh" "$root" "$port" "${3:-}"
    fi
    echo "$(id -un) cannot run docker here. As a user who can, run the installed copy: ts-hc-verify $root $port${3:+ '$3'}" >&2
    exit 3
    ;;
  *) usage ;;
esac
