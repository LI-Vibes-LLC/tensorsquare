#!/usr/bin/env bash
# The Compose trial (the owner kept Compose, consult 2 Q1), as one process the run sheet only calls (consult 3 T4, T6,
# T8; the owner's answer Q6). As tensorsquare, rootless, no systemd session.
#   bash deploy/test/compose-trial.sh run <release.env>    the whole trial: checks, deploy, the sheet's checks, cleanup
#   bash deploy/test/compose-trial.sh down <token>         the sweep after a run that was killed
# T4: ownership is the token and the record. A run's token is `ct` and eight hex digits, fixed before anything is made.
#   Every name the trial makes is one of exactly four (the container tsq-<token>, the volume tsq-<token>-data,
#   Compose's pod pod_tsq-<token> and network tsq-<token>_default) and its folder compose-trial-<token> is the record.
#   Its settings file names them (TS_CONTAINER, TS_VOLUME), so no product default is reached. `down` takes only a
#   token of that form whose folder exists, and removes only those four names (QC-j1-r5-1 = o8).
# T6: nothing is written before the port, the names and the Compose provider are checked (the provider check's scratch
#   is compose-trial-<token>.provider, which `down` sweeps); then the run's lock (compose-trial-<token>.lock, held
#   from before the record to the end, inherited by everything it starts), the folder, the release's clone,
#   `deploy.sh compose --first`, and the sheet's checks C2 to C9.
# T5: on any exit, cleanup is list, act, list (drill-lib.sh engine_cleanup): removed only when the second listing of the
#   token is empty and the folder is gone; otherwise the folder stays and `down <token>` runs again. The run holds
#   the lock, and `down` takes it for its whole sweep or refuses (QC-j1-r5-24, QC-j1-r6-19). T8: the release's
#   image is never refused on, recorded or removed: it stays in the image store. A run killed inside the image build
#   can leave the builder's working container, which carries no token (`podman ps -a --external`; disk only): the run
#   sheet names it (QC-j1-r5-o11).
# TRIAL_PODMAN (default podman), TRIAL_FROM (the repository holding the release; default this one), TRIAL_PORT (7730),
# TRIAL_ROOT (the work folder, default /srv/tensorsquare/work), TRIAL_TOKEN (a fixed token of the run's form, for the
# test).
set -uo pipefail
no() { echo "compose-trial: $*" >&2; exit 1; }
self=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")
here=$(cd "$(dirname "$self")/../.." && pwd)
from=${TRIAL_FROM:-$here}
P=${TRIAL_PODMAN:-podman}
ROOT=${TRIAL_ROOT:-/srv/tensorsquare/work}
PORT=${TRIAL_PORT:-7730}
names() { # names <token>: a run's token only (QC-j1-r5-1 = o8), and the trial's four names
  [[ "$1" =~ ^ct[0-9a-f]{8}$ ]] || no "not a Compose trial token: $1 (a run's token is ct and eight hex digits): nothing removed"
  TOK=$1 C=tsq-$1 V=tsq-$1-data T=$ROOT/compose-trial-$1
  OWN=("$C" "$V" "pod_$C" "${C}_default")
}
lib() { # lib [commit]: the shared helpers; with a commit, only the release's own copy (QC-j1-r5-36)
  if [ -n "${1:-}" ]; then
    if git -C "$from" show "$1:deploy/test/drill-lib.sh" | cmp -s - "$here/deploy/test/drill-lib.sh"; then :; else no "deploy/test/drill-lib.sh is not the release's own copy: nothing made"; fi
  fi
  # shellcheck source=deploy/test/drill-lib.sh
  . "$here/deploy/test/drill-lib.sh"
}
sweep() { # T5: list, act, list; the folder only once nothing carries the token, and "removed" only once it is gone
  local rc=0
  if [ -f "$T/containers.conf" ]; then export CONTAINERS_CONF_OVERRIDE="$T/containers.conf"; fi
  engine_cleanup "$TOK" "${OWN[@]}" || rc=$?
  if [ "$rc" = 0 ]; then
    if rm -rf -- "$T" && [ ! -e "$T" ] && rm -rf -- "$T.provider" "$T.lock" && [ ! -e "$T.provider" ] && [ ! -e "$T.lock" ]; then
      # QC-j1-r7-21: "removed" only once the folder, its scratch and its lock are all gone.
      echo "compose trial $TOK removed (the release's image stays)"
    else
      echo "compose trial $TOK: the engine holds nothing of it, but its folder $T couldn't be removed (QC-j1-r5-25)" >&2; rc=1
    fi
  else
    echo "compose trial $TOK: something carrying the token is left (above): its folder $T stays; run: bash deploy/test/compose-trial.sh down $TOK" >&2
  fi
  return "$rc"
}

case "${1:-}" in
run)
  rel=${2:?usage: run <release.env>}
  commit=$(tr -d '\r' < "$rel" | sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p')
  [ "${#commit}" = 40 ] || no "$rel names no commit"
  rel=$(cd "$(dirname "$rel")" && pwd)/$(basename "$rel")
  if git -C "$from" show "$commit:deploy/test/compose-trial.sh" | cmp -s - "$self"; then :; else no "this script is not the release's own copy"; fi
  lib "$commit"
  names "${TRIAL_TOKEN:-ct$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')}"
  # T6 (QC-j1-r4-34): the port, the names and the provider, before anything is written.
  command -v flock > /dev/null || no "flock (util-linux) is needed for the run's lock: nothing made"
  trial_ports_free "$PORT" || no "port $PORT is in use, or couldn't be checked: nothing made"
  [ ! -e "$T" ] || no "$T exists: nothing made"
  held=$(engine_listing "$TOK") || no "couldn't list the engine's containers, pods, volumes or networks: nothing made"
  [ -z "$held" ] || no "something already carries the token $TOK ($held): nothing made"
  # QC-j1-r6-19: the run's lock, from before anything is made to the end; until the record exists, a stop takes back
  # the lock and the scratch.
  pv_made=
  trap 'if [ -n "$pv_made" ]; then rm -rf "$T.provider"; fi; rm -f "$T.lock"' EXIT
  trap 'exit 143' INT TERM HUP
  exec 9> "$T.lock" && flock -n 9 || no "couldn't take $T.lock: nothing made"
  # The Compose provider by name (QC-j1-r4-o7), in a scratch folder named by the token (QC-j1-r5-22), checked before
  # anything is made.
  pv=$T.provider
  mkdir "$pv" || no "$pv exists, or couldn't be made: nothing made"
  pv_made=1
  printf '[engine]\ncgroup_manager = "cgroupfs"\nevents_logger = "file"\ncompose_providers = ["podman-compose"]\n' > "$pv/containers.conf"
  export CONTAINERS_CONF_OVERRIDE="$pv/containers.conf" BUILDAH_ISOLATION=chroot
  [ "$($P info --format '{{.Host.CgroupManager}} {{.Host.EventLogger}}')" = "cgroupfs file" ] || { rm -rf "$pv"; no "podman did not take the trial's containers.conf: nothing made"; }
  $P compose version > "$pv/compose-version" 2>&1 || { rm -rf "$pv"; no "podman compose has no provider: nothing made"; }
  grep -q 'podman-compose' "$pv/compose-version" || { cat "$pv/compose-version" >&2; rm -rf "$pv"; no "podman compose runs another provider than podman-compose: nothing made"; }
  # The record: the token and the folder, made first; from here every exit cleans up by the token.
  mkdir "$T" || { rm -rf "$pv"; no "couldn't make $T"; }
  trap - EXIT
  trap 'rc0=$?; sweep; rc=$?; [ "$rc0" = 0 ] && [ "$DRILL_FAILED" = 0 ] && [ "$rc" = 0 ]; exit $?' EXIT
  mv "$pv/containers.conf" "$pv/compose-version" "$T/" && rmdir "$pv" || no "couldn't move the provider check into $T"
  # QC-j1-r6-29: the release file read once: the run's own copy, the commit it names checked, for deploy.sh too.
  tr -d '\r' < "$rel" > "$T/release.env" && [ "$(sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p' "$T/release.env")" = "$commit" ] || no "$rel changed while the run started: nothing deployed"
  export CONTAINERS_CONF_OVERRIDE="$T/containers.conf"
  DRILL_TMP=$T drill_init compose-trial
  # QC-j1-r5-23: the trap keeps the status the run exits with (drill_init set its own: put back).
  trap 'rc0=$?; sweep; rc=$?; [ "$rc0" = 0 ] && [ "$DRILL_FAILED" = 0 ] && [ "$rc" = 0 ]; exit $?' EXIT
  trap 'DRILL_FAILED=1; exit 143' INT TERM HUP
  echo "compose trial $TOK in $T"
  git clone --quiet --no-checkout "$from" "$T/src" && git -C "$T/src" checkout --quiet --detach "$commit" || no "couldn't clone the release"
  printf '%s\n' "TS_PUBLIC_URL=http://127.0.0.1:$PORT" "PORT=$PORT" TS_TIMESTAMPS=off TS_HANDLE=compose-trial "TS_VOLUME=$V" "TS_CONTAINER=$C" > "$T/square.env"
  # The sheet's checks, each a line here (C1 above, before anything was made).
  c2_renders() {
    TS_COMMIT=$commit TS_CONTAINER=$C TS_VOLUME=$V $P compose -p "$C" -f "$T/src/deploy/container/compose.yaml" --env-file "$T/square.env" config > "$T/config.out" || return 1
    for want in "image: localhost/tensorsquare:$commit" "container_name: $C" "name: $V" "external: true" 'no-new-privileges:true' 'stop_grace_period: 30s'; do
      grep -qF -- "$want" "$T/config.out" || { echo "C2: $want not in the rendered file"; return 1; }
    done
    # QC-j1-r5-33: podman-compose prints the merged file through PyYAML, which quotes the word off with single quotes;
    # Docker's Compose uses double quotes. Either is the string, never the boolean.
    grep -qE -- "TS_TIMESTAMPS: (\"off\"|'off')\$" "$T/config.out" || { echo "C2: TS_TIMESTAMPS as the string off not in the rendered file"; return 1; }
  }
  check compose.c2.renders c2_renders
  # QC-j1-r6-20 = o4: deploy.sh's own locks inside the record too.
  c3_deploys() { ENGINE="$P" DEPLOY_LOCKS="$T/locks" sh "$T/src/deploy/container/deploy.sh" compose "$T/release.env" "$T/square.env" --first --points "$T/points" > "$T/deploy.log" 2>&1 || { tail -n 8 "$T/deploy.log"; return 1; }; }
  check compose.c3.deploys needs compose.c2.renders c3_deploys
  c4_loopback() { observe "$W/ss" ss -Hltn "sport = :$PORT" || return 2; [ -s "$W/ss" ] && ! grep -vq "127.0.0.1:$PORT" "$W/ss"; }
  check compose.c4.loopback-only needs compose.c3.deploys c4_loopback
  c5_hardening() {
    observe "$W/c5" $P inspect "$C" --format '{{.HostConfig.CapDrop}} {{.HostConfig.CapAdd}} {{.HostConfig.SecurityOpt}} {{.Config.StopTimeout}} {{.HostConfig.RestartPolicy.Name}}' || return 2
    for want in ALL CHOWN DAC_OVERRIDE FOWNER SETUID SETGID KILL no-new-privileges 30 always; do grep -q "$want" "$W/c5" || { echo "C5: $want missing"; return 1; }; done
  }
  check compose.c5.hardening needs compose.c3.deploys c5_hardening
  c6_two_users() { observe "$W/c6" $P top "$C" user args || return 2; found tsq "$W/c6" && found tsb "$W/c6" && found root "$W/c6"; }
  check compose.c6.two-users needs compose.c3.deploys c6_two_users
  c7_timestamps() { observe "$W/c7" $P inspect "$C" --format '{{range .Config.Env}}{{println .}}{{end}}' || return 2; found TS_TIMESTAMPS=off "$W/c7"; }
  check compose.c7.timestamps-off needs compose.c3.deploys c7_timestamps
  c8_link_out_of_log() {
    observe "$W/c8" $P exec "$C" tensorsquare owner:invite || return 2
    local f; f=$(sed -n 's#.*\(/data/keys/owner-invite-[A-Za-z0-9-]*\.txt\).*#\1#p' "$W/c8" | head -n 1)
    [ -n "$f" ] || { echo "C8: no file named"; return 1; }
    observe "$W/c8log" $P logs "$C" || return 2
    $P exec "$C" rm "$f" || return 1
    found '/setup#' "$W/c8log"; [ $? = 1 ]
  }
  check compose.c8.link-out-of-log needs compose.c3.deploys c8_link_out_of_log
  c9_stop_start() {
    $P stop -t 30 "$C" > /dev/null || return 1
    [ "$($P inspect "$C" --format '{{.State.ExitCode}}')" = 0 ] || { echo "C9: not a clean stop"; return 1; }
    $P start "$C" > /dev/null || return 1
    for _ in $(seq 1 36); do if curl -fsS --max-time 5 "http://127.0.0.1:$PORT/healthz" > "$W/c9" 2> /dev/null; then break; fi; sleep 5; done
    found '"ok":true' "$W/c9" && $P exec "$C" ls /data/keys/manifest.json > /dev/null
  }
  check compose.c9.stop-start-keeps-the-volume needs compose.c3.deploys c9_stop_start
  # The checks' own output, kept beside the folder's summary for the sheet's record (made-up data only).
  cp "$LOG" "$ROOT/compose-trial-$TOK.checks.log" 2> /dev/null || true
  echo "compose trial checks: $([ "$DRILL_FAILED" = 0 ] && echo passed || echo FAILED)"
  ;;
down)
  names "${2:?usage: down <token>}"
  [ -e "$T" ] || [ -e "$T.lock" ] || [ -e "$T.provider" ] || no "no record of a run $TOK ($T): nothing to remove"
  # QC-j1-r6-19: the run's lock, held for the whole sweep; refused while the run (or anything it started) holds it.
  exec 9>> "$T.lock" && flock -n 9 || no "the run $TOK is still going (it holds $T.lock): nothing removed"
  # The provider check's scratch of a run killed before its record (QC-j1-r5-22): named by the token, nothing else.
  rm -rf -- "$T.provider"
  [ ! -e "$T.provider" ] || no "couldn't remove $T.provider"
  lib
  if [ ! -d "$T" ]; then
    # No record: no run of this token made anything here (the folder is made before anything else and goes last).
    rm -f -- "$T.lock"
    held=$(engine_listing "$TOK") || no "no record ($T), and couldn't list the engine: nothing removed"
    [ -z "$held" ] || no "no record ($T), yet something carries $TOK ($held): not a trial's, nothing removed"
    no "no record of a run $TOK ($T): nothing to remove"
  fi
  sweep
  ;;
*) no "usage: compose-trial.sh run <release.env> | down <token>" ;;
esac
