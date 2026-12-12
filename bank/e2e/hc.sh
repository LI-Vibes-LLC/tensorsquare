#!/usr/bin/env bash
# UI hill-climb harness: a fixture-only demo of the admin GUI from a worktree under /srv/tensorbank/work, and the
# Playwright suite against it. Never touches /srv/tensorbank/src or the real data. See e2e/README.md.
#
#   As tensorbank:  bash e2e/hc.sh start <port>          build if the sources changed, start the demo, print its URL
#                   bash e2e/hc.sh stop <port>           stop this worktree's demo and remove its temp dir
#                   bash e2e/hc.sh status <port>
#   Needs docker:   bash e2e/hc.sh verify <port> [grep]  runs e2e/hc-verify.sh (if this user cannot use docker, a user
#                   who can runs an installed copy instead: tb-hc-verify <worktree> <port> [grep], see hc-verify.sh)
#
# <port> is 7499 or 7500-7599 (loopback only). Run files live in /tmp/tb-hc-<port> (pid, owner, logs, the demo's temp
# data); /tmp/tb-hc-<port>.lock lets one start, stop or status at a time use a port, and
# /tmp/tb-hc-worktree-<name>.lock keeps a start, a sync and a verify of one worktree from overlapping.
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
[[ "$port" =~ ^(7499|75[0-9][0-9])$ ]] || { echo "port must be 7499 or 7500-7599, not $port" >&2; exit 2; }

# The worktree, by its physical path (QC418-2). The spelling is not enough: a symlink (the worktree, its e2e folder, or a
# folder above them) could lead into the deployed checkout, which a build here would rewrite. It must be a worktree
# directly under /srv/tensorbank/work, reached without a symlink, and never /srv/tensorbank/src or inside it; everything
# below uses that resolved path.
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -L)
asked=$(dirname -- "$here")
[[ "$asked" =~ ^/srv/tensorbank/work/[a-z0-9-]+$ ]] || refuse "hc.sh runs only from a worktree under /srv/tensorbank/work (this is $asked)"
[[ "$(realpath -e -- /srv/tensorbank/work)" == /srv/tensorbank/work ]] || refuse '/srv/tensorbank/work is not the folder itself'
src=$(realpath -e -- /srv/tensorbank/src) || refuse 'the deployed checkout cannot be resolved'
[[ ! -L "$asked" && ! -L "$asked/e2e" && ! -L "${BASH_SOURCE[0]}" ]] || refuse "$asked, its e2e folder or hc.sh is a symlink"
root=$(realpath -e -- "$asked") || refuse "$asked cannot be resolved"
[[ "$root" == "$asked" && "$(realpath -e -- "$asked/e2e")" == "$asked/e2e" ]] || refuse "$asked resolves to $root"
case "$root/" in "$src"/* | /srv/tensorbank/src/*) refuse "$root is the deployed checkout" ;; esac
[[ ! "$root" -ef "$src" ]] || refuse "$root is the deployed checkout"
[[ -e "$root/.git" ]] || refuse "$root is not a git worktree"
here=$root/e2e

run=/tmp/tb-hc-$port
url=http://127.0.0.1:$port

# What the build is made from (QC418-5): every file of the workspace packages, the shared configuration and the demo, by
# path and content, so a changed, older, added or deleted file all count, whatever its timestamp. Kept identical with
# fingerprint in hc-verify.sh, which checks that the demo it tests is this worktree's current build.
fingerprint() {
  (
    cd -- "$1"
    export LC_ALL=C
    {
      for d in apps packages; do
        if [[ -d $d ]]; then find "$d" \( -name node_modules -o -name dist \) -prune -o -type f -print0; fi
      done
      for f in package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json dev/demo-admin.mjs; do
        if [[ -f $f ]]; then printf '%s\0' "$f"; fi
      done
    } | sort -z | xargs -0 -r sha256sum -- | sha256sum | cut -c1-32
  )
}
# What the installed dependencies are made from: the manifests, the lockfile and the workspace.
install_fingerprint() {
  (
    cd -- "$1"
    export LC_ALL=C
    {
      for d in apps packages; do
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
# The run files' demo, still running: not merely a process with its pid (QC419-4). A pid is reused once the demo has gone
# (its two-hour exit leaves the run files behind), by any process, another worktree's demo too. So the process must also
# have started when the one launched did, run in the owner's worktree, and be a demo; anything else is never signalled.
alive() {
  local pid started owner
  pid=$(pid_of)
  started=$(cat "$run/started" 2>/dev/null || true)
  owner=$(owner_of)
  [[ "$pid" =~ ^[0-9]+$ && -n "$started" && -n "$owner" ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  [[ "$(started_at "$pid")" == "$started" && "$(readlink "/proc/$pid/cwd" 2>/dev/null)" == "$owner" ]] || return 1
  tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | grep -q 'dev/demo-admin.mjs'
}
answers() { curl -fsS -o /dev/null --max-time 3 "$url/api/session" 2>/dev/null; }
# Whose demo answers on the port, and of which build (QC418-4): "<worktree> <fingerprint>", as the demo says itself.
demo_id() { curl -fsS --max-time 3 "$url/__hc/id" 2>/dev/null || true; }
# The worktree that started the run files' demo.
owner_of() { cut -d' ' -f1 "$run/owner" 2>/dev/null || true; }

# Stops the run files' demo, if it is still the one launched, and removes the run files (stale ones without a signal).
stop_demo() {
  local pid
  pid=$(pid_of)
  if alive; then
    kill -TERM "$pid" # the demo closes its database and removes its data dir on SIGTERM
    for _ in $(seq 1 20); do alive || break; sleep 0.5; done
    if alive; then kill -KILL "$pid" || true; fi
  fi
  rm -rf "$run"
}

# Whether apps/server/dist and apps/web/dist both hold the build of these sources ($1: their fingerprint), as their
# stamps say (QC421-2; hc-verify.sh checks them the same way): a demo serves apps/web/dist from disk as it is now, so a
# start of this worktree on another port, from other sources, can rebuild it under a demo that still names the first.
built_as() {
  local pkg
  for pkg in apps/server apps/web; do
    [[ "$(cat -- "$root/$pkg/dist/.hc-built" 2>/dev/null || true)" == "$1" ]] || return 1
  done
}

# Installs the dependencies when their manifests or lockfile changed (or there are none), and builds apps/server and
# apps/web when the sources differ from those of the last build ($1: their fingerprint), or there is none.
build_if_needed() {
  local fp=$1 ifp
  cd "$root"
  ifp=$(install_fingerprint "$root")
  if [[ ! -d node_modules || ! -d apps/server/node_modules || ! -d apps/web/node_modules || "$(cat node_modules/.hc-installed 2>/dev/null)" != "$ifp" ]]; then
    echo 'installing dependencies (pnpm install --frozen-lockfile)…'
    pnpm install --frozen-lockfile >"$run/install.log" 2>&1 || { tail -40 "$run/install.log" >&2; return 1; }
    echo "$ifp" >node_modules/.hc-installed
  fi
  if ! built_as "$fp"; then
    echo 'building (pnpm -r build)…'
    rm -f apps/server/dist/.hc-built apps/web/dist/.hc-built
    pnpm -r build >"$run/build.log" 2>&1 || { tail -40 "$run/build.log" >&2; return 1; }
    echo "$fp" >apps/server/dist/.hc-built
    echo "$fp" >apps/web/dist/.hc-built
  fi
}

# The worktree's lock (QC420-3), held by whatever changes its files or relies on them staying as they are: a start, whose
# build rewrites the apps/*/dist that a demo of this worktree serves (on any port); a sync from another copy, which
# replaces its sources and tests; and a verify (hc-verify.sh), from before its checks until its tests end. Always taken
# before a port's lock, never while holding one (hc-verify.sh keeps the same order), so none waits on another that waits
# on it. Made by tensorbank and readable by all: the verifying user opens it only to read, which is all flock needs.
lock_worktree() {
  local f=/tmp/tb-hc-worktree-${1##*/}.lock
  (umask 022 && { [[ -e $f ]] || : >>"$f"; })
  exec 9<"$f"
  flock -w 3600 9
}
if [[ "$cmd" == start ]]; then
  lock_worktree "$root" || { echo "a sync, start or verify of $root is still busy; try again" >&2; exit 1; }
fi

# One start or stop at a time on a port, whichever worktree asks (the demo itself doesn't hold the lock), and never while
# a verify is testing the demo there: hc-verify.sh holds the lock shared for its whole run (QC419-5), as status does.
# Readable by all, so the verifying user can open it to lock it.
if [[ "$cmd" != verify ]]; then
  exec 8>>"/tmp/tb-hc-$port.lock"
  chmod 644 "/tmp/tb-hc-$port.lock" 2>/dev/null || true
  if [[ "$cmd" == status ]]; then lock=(-s); else lock=(); fi
  flock "${lock[@]}" -w 900 8 || { echo "another hc.sh, or a verify, is still busy with port $port; try again" >&2; exit 1; }
fi

case "$cmd" in
  start)
    fp=$(fingerprint "$root")
    if alive || answers; then
      id=$(demo_id)
      # Its build must still be on disk too (QC421-2): a start on another port, from other sources, rebuilds the dist
      # this demo serves its pages from.
      if [[ "$id" == "$root $fp" ]] && alive && built_as "$fp"; then
        echo "already running: $url (pid $(pid_of))"
        exit 0
      fi
      # This worktree's demo, of sources changed since it was built, or serving a build of other sources since: started
      # again, from a new build. Anything else on the port (another worktree's demo, one an older harness started,
      # another program) is left alone.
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
    if curl -s -o /dev/null --max-time 2 "$url/"; then
      echo "something else answers on $url; pick another port" >&2
      exit 1
    fi
    rm -rf "$run"
    mkdir -p "$run"
    chmod 700 "$run"
    # shellcheck disable=SC1091
    source /srv/tensorbank/toolchain/env.sh
    build_if_needed "$fp" || { rm -rf "$run"; exit 1; }
    cd "$root"
    echo "$root $fp" >"$run/owner"
    # Realistic fixture data on Today, Operations (queue, yield, Model Lab, workers, schedules, graph health) and Doc Press.
    # TMPDIR keeps the demo's temporary database inside the run dir. setsid: it outlives this shell (and an SSH session).
    # DEMO_HC_ID: what it answers on /__hc/id, so start, status and verify know whose build it is. env -i: nothing else
    # from this shell reaches it (QC419-3), so it is exactly the build it names: no DEMO_WEB_DIR serving another
    # candidate's web build, no NODE_OPTIONS, no DEMO_LOGIN or other variant. Only the toolchain's PATH is passed.
    env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 TMPDIR="$run" DEMO_PORT="$port" DEMO_TTL_SEC=7200 DEMO_HC_ID="$root $fp" \
      DEMO_BOTS=1 DEMO_LAB=1 DEMO_SCHEDULES=1 DEMO_DOCPRESS=1 DEMO_YIELD=1 DEMO_HEALTH=1 \
      setsid node dev/demo-admin.mjs </dev/null >"$run/demo.log" 2>&1 8>&- 9<&- &
    echo $! >"$run/pid"
    # What the pid names: this process, from when it started (alive checks it, so a reused pid is never taken for it).
    started_at $! >"$run/started" || true
    for _ in $(seq 1 120); do
      answers && break
      if ! alive; then
        echo 'the demo exited:' >&2
        tail -40 "$run/demo.log" >&2
        rm -rf "$run"
        exit 1
      fi
      sleep 0.5
    done
    if ! answers || [[ "$(demo_id)" != "$root $fp" ]]; then
      echo "the demo did not answer as this worktree's build on $url within 60 s" >&2
      tail -40 "$run/demo.log" >&2
      stop_demo
      exit 1
    fi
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
    echo "$(id -un) cannot run docker here. As a user who can, run the installed copy: tb-hc-verify $root $port${3:+ '$3'}" >&2
    exit 3
    ;;
  *) usage ;;
esac
