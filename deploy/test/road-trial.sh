#!/usr/bin/env bash
# The two-Square Road trial (B4, plan §6 item 5; consult 2 T2): two trial Squares on this host, from the release named
# in release.env, reaching each other on loopback; the second is stopped and started for the delivery test. Made-up data
# only. Every name it makes carries the run's random token (units tsq<token>@, Squares ra<token> and rb<token>, its own
# folder road-<token> and journal road-<token>.journal), the journal is opened before the first write, and `down`
# removes what carries the token and nothing else: never the candidate's code root (the release that the candidate
# clone's own promote.sh prepared), never another trial.
#   bash deploy/test/road-trial.sh up <release.env>      from a clean clone of the release (deploy/preflight.sh passes);
#                                                        prints the token
#   bash deploy/test/road-trial.sh owner <token> a|b     that Square's first-owner link, into a 0600 file it names
#   bash deploy/test/road-trial.sh key <token> a|b       that Square's trial agent key, read from stdin (never an argument)
#   bash deploy/test/road-trial.sh agent <token> a|b <road-agent.mjs action and args>   act as that agent
#   bash deploy/test/road-trial.sh stop <token>          the second Square down, its socket too (nothing listens)
#   bash deploy/test/road-trial.sh start <token>         and up again
#   bash deploy/test/road-trial.sh down <token>          remove what carries the token
# ROAD_TS (default /srv/tensorsquare) and ROAD_PORT_A, ROAD_PORT_B (7750, 7753; three ports each). For the self-test
# only: ROAD_ROOT (a temporary root), ROAD_STOP_AFTER (stop after: state, prepare, a or b), ROAD_KILL_AT (SIGKILL at
# copy or uncopy, the /tmp copy's step boundaries), ROAD_PREFLIGHT, ROAD_PREPARE, ROAD_INSTALL and
# ROAD_HEALTHY (stand-ins for the host commands), and drill-lib's TRIAL_SYSTEMCTL=":".
set -uo pipefail
HERE=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
CLONE=$(cd "$HERE/../.." && pwd)
. "$HERE/drill-lib.sh"
ROOT=${ROAD_ROOT:-/}; R=${ROOT%/}
TS=${ROAD_TS:-/srv/tensorsquare}
SC=${TRIAL_SYSTEMCTL:-systemctl}
NODE=${ROAD_NODE:-$TS/toolchain/node/bin/node}   # ROAD_NODE: a stand-in, for the self-test only
LIVE_SRC=/srv/tensorsquare/src   # the live code root, as the examples and units name it (deploy/units.sh)
APORT=${ROAD_PORT_A:-7750}; BPORT=${ROAD_PORT_B:-7753}
[ -n "${ROAD_ROOT:-}" ] || [ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
# The enable links sit one level down (*.wants) and a persistent timer leaves a stamp (QC-j1-r3-15): watched too.
WATCH=(etc/systemd/system etc/systemd/system/multi-user.target.wants etc/systemd/system/sockets.target.wants
  etc/systemd/system/timers.target.wants var/lib/systemd/timers run/systemd/system "${TS#/}" "${TS#/}/keys" "${TS#/}/config"
  "${TS#/}/config/bank" "${TS#/}/offsite" "${TS#/}/cutover/state" var/lib/private/tensorsquare var/lib/private/tensorsquare-bank
  var/lib/tensorsquare var/lib/tensorsquare-bank run/tensorsquare-hold var/lib/tensorsquare-hold)
# Not /tmp (QC-j1-r8-18): it isn't the trial's, and other entries there may hold the token. The run's one file there,
# the preflight's copy, is journaled by its exact name before it is made (exclusively), so `down` removes it by that
# name after a kill; once `up` has removed it, the name leaves the journal (QC-j1-r9-15).
stop_after() { [ "${ROAD_STOP_AFTER:-}" = "$1" ] && { journal || exit 1; echo "stopped after $1" >&2; exit 3; }; return 0; }
kill_at() { [ "${ROAD_KILL_AT:-}" != "$1" ] || kill -KILL $$; }   # self-test only: a kill at a step boundary
# What carries the token, added to the journal. A listing that fails (status 2, drill-lib) is never "nothing": the run
# stops, and `down` (which lists again) removes what is there (j1-r5, A's item 27).
journal() {
  local l
  l=$(trial_listing "$ROOT" "$TOK" "${WATCH[@]}") || { echo "STOP: couldn't list what carries $TOK" >&2; return 1; }
  [ -z "$l" ] || printf '%s\n' "$l" >> "$J"
}
# The run's own record (state folder), once made: its token, release, handles and ports.
load() {
  TOK=$1; trial_token_ok "$TOK" || exit 2
  J="$R$TS/cutover/state/road-$TOK.journal"; S="$R$TS/cutover/state/road-$TOK"
  [ -f "$S/run.env" ] || { echo "no trial $TOK here" >&2; exit 1; }
  # The run's lock, shared (QC-j1-r9-17): owner, key, agent, start and stop hold it for their length (agent's node and
  # owner's systemd-run keep fd 200 through exec), never while `up` or `down` holds it alone; `down` waits for none.
  exec 200< "$J" && flock -s -n 200 || { echo "STOP: up or down is running for $TOK (it holds the run's lock)" >&2; exit 1; }
  . "$S/run.env"
}
which_square() { case "${1:-}" in a) H=$A; PORT=$APORT ;; b) H=$B; PORT=$BPORT ;; *) echo "a or b" >&2; exit 64 ;; esac; }

up() {
  local rel=${1:?usage: up <release.env>} h p f held rel_text kept
  [ -f "$rel" ] || { echo "no release file at $rel" >&2; exit 1; }
  # Read once (QC-j1-r5-38, r3-22's rule), into this run's memory (QC-j1-r7-31): the commit, and below the preflight's
  # copy, both come from this one read, so a file replaced after it can't name another candidate, and nothing is
  # written before the token exists.
  rel_text=$(< "$rel") || exit 1
  C=$(printf '%s\n' "$rel_text" | tr -d '\r' | sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p')
  [ -n "$C" ] || { echo "$rel names no full commit" >&2; exit 1; }
  # A failed or uncertain port check stops the run before anything is written (QC-j1-r2-30).
  trial_ports_free "$APORT" $((APORT + 1)) $((APORT + 2)) "$BPORT" $((BPORT + 1)) $((BPORT + 2)) >&2 || { echo "STOP: the ports aren't free (or couldn't be checked)" >&2; exit 1; }
  TOK=$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')
  held=$(trial_listing "$ROOT" "$TOK" "${WATCH[@]}") || { echo "STOP: couldn't look for $TOK: nothing written" >&2; exit 1; }
  [ -z "$held" ] || { echo "something already carries $TOK" >&2; exit 1; }
  P="tsq$TOK"; A="ra$TOK"; B="rb$TOK"
  J="$R$TS/cutover/state/road-$TOK.journal"; S="$R$TS/cutover/state/road-$TOK"
  # The journal first, before anything else is written (QC-j1-r2-18, -19).
  [ -d "$R$TS/cutover/state" ] || install -d -m 0700 "$R$TS/cutover/state" || exit 1   # an existing folder keeps its mode
  ( umask 077; : > "$J" ) || exit 1
  # The run's lock (QC-j1-r8-30): held on the journal for as long as `up` or a child of it runs; `down` takes it first.
  # fd 200 (QC-j1-r9-16): promote.sh and recovery.sh reopen fd 9 for their own locks; nothing in the release opens 200.
  exec 200< "$J" && flock -n 200 || { echo "STOP: couldn't take the run's lock" >&2; exit 1; }
  echo "token $TOK"
  trap 'journal || exit 1' EXIT
  # The clone this script came from is that release, with nothing else in it (the shared preflight, as the clone's
  # owner). The preflight reads a file: the one read above, written under the token's name in a watched folder
  # (QC-j1-r7-31), so a run killed here leaves it to `down`. One commit, no secret: readable by the clone's owner.
  REL="$R/tmp/road-$TOK.release"
  # Made exclusively (QC-j1-r9-15): anything already at this name (a file, a folder, a link) isn't this run's: refused
  # and kept, and the journal goes, so nothing is left. noclobber covers a file made between the look and the write.
  if [ -e "$REL" ] || [ -L "$REL" ] || ! ( set -C; umask 022; printf '%s\n' "$rel_text" > "$REL" ) 2> /dev/null; then
    rm -f -- "$J"; trap - EXIT; echo "STOP: $REL is already there and isn't this run's: kept; nothing left" >&2; exit 1
  fi
  kill_at copy
  # Journaled only now that it is this run's (QC-j1-r10-3): a kill before this line leaves the copy (one commit, no
  # secret) and never a journal line over something that was there.
  printf '%s\n' "$REL" >> "$J" || exit 1
  if [ -n "${ROAD_PREFLIGHT:-}" ]; then $ROAD_PREFLIGHT "$REL"
  else sudo -u "$(stat -c %U "$CLONE")" sh -c 'cd "$1" && sh deploy/preflight.sh "$2"' _ "$CLONE" "$REL"; fi ||
    { rm -f -- "$REL" "$J"; trap - EXIT; echo "STOP: the preflight failed: nothing left" >&2; exit 1; }
  # Its name leaves the journal before it goes (QC-j1-r9-15, QC-j1-r10-3), so `down` never removes a later file at that
  # name; a kill between the two leaves the copy. Rewritten in place: the run's lock is held on this file.
  kept=$(grep -vxF -- "$REL" "$J"); printf '%s\n' "$kept" > "$J" || exit 1
  kill_at uncopy
  rm -f -- "$REL" || exit 1
  install -d -m 0700 "$S" && journal || exit 1
  printf 'P=%s\nA=%s\nB=%s\nC=%s\nAPORT=%s\nBPORT=%s\n' "$P" "$A" "$B" "$C" "$APORT" "$BPORT" > "$S/run.env" || exit 1
  stop_after state
  # The candidate's code root: the release prepared by the clone's own promote.sh, beside the live ones. It carries no
  # token, so `down` never removes it.
  CAND="$R$TS/releases/$C"
  if [ -n "${ROAD_PREPARE:-}" ]; then $ROAD_PREPARE "$C" "$CLONE" || exit 1
  else bash "$CLONE/deploy/promote.sh" prepare "$C" "$CLONE" || exit 1; fi
  [ -f "$CAND/deploy/install.sh" ] || { echo "no prepared release at $CAND" >&2; exit 1; }
  stop_after prepare
  for h in "$A" "$B"; do
    p=$([ "$h" = "$A" ] && echo "$APORT" || echo "$BPORT")
    # Its settings, written before install.sh (which keeps a file that is there): install.sh's own values, every path
    # under the live code root moved to the candidate's, public timestamps off, loopback peers allowed (QC-j1-r2-17).
    [ -d "$R$TS/config/bank" ] || install -d -m 0755 "$R$TS/config/bank" || exit 1
    sed -e "s/^TS_HANDLE=.*/TS_HANDLE=$h/" -e "s#^TS_DATA_DIR=.*#TS_DATA_DIR=/var/lib/tensorsquare/$h#" \
        -e "s/^TS_PORT=.*/TS_PORT=$p/" -e "s#^TS_PUBLIC_URL=.*#TS_PUBLIC_URL=http://127.0.0.1:$p#" \
        -e "s#^TS_BANK_ADMIN_URL=.*#TS_BANK_ADMIN_URL=http://127.0.0.1:$((p + 2))/#" -e "s#^TS_BANK_MCP_URL=.*#TS_BANK_MCP_URL=http://127.0.0.1:$((p + 1))/mcp#" \
        -e "s#^TS_TIMESTAMPS=.*#TS_TIMESTAMPS=off#" -e "s#$LIVE_SRC#${CAND#$R}#g" \
        "$CAND/deploy/instance.env.example" > "$R$TS/config/$h.env" || exit 1
    echo 'TS_ALLOW_PRIVATE_AGENT_URLS=1' >> "$R$TS/config/$h.env"
    sed -e "s#/var/lib/tensorsquare-bank/alice/#/var/lib/tensorsquare-bank/$h/#" \
        -e "s#^TB_PUBLIC_URL=.*#TB_PUBLIC_URL=http://127.0.0.1:$((p + 1))#" \
        -e "s/^TB_PUBLIC_PORT=.*/TB_PUBLIC_PORT=$((p + 1))/" -e "s/^TB_ADMIN_PORT=.*/TB_ADMIN_PORT=$((p + 2))/" \
        -e "s#^TB_SQUARE_UI_URL=.*#TB_SQUARE_UI_URL=http://127.0.0.1:$p/bank#" -e "s#^TB_SQUARE_URL=.*#TB_SQUARE_URL=http://127.0.0.1:$p#" \
        -e "s#$LIVE_SRC#${CAND#$R}#g" \
        "$CAND/deploy/bank.env.example" > "$R$TS/config/bank/$h.env" || exit 1
    journal || exit 1
    for f in "$R$TS/config/$h.env" "$R$TS/config/bank/$h.env"; do
      if grep -q "$LIVE_SRC" "$f"; then echo "STOP: $f still names the live code root" >&2; exit 1; fi
    done
    grep -qx 'TS_TIMESTAMPS=off' "$R$TS/config/$h.env" || { echo "STOP: timestamps not off for $h" >&2; exit 1; }
    # install.sh in trial mode renders every unit for the candidate from its first start (consult 2 T1).
    if [ -n "${ROAD_INSTALL:-}" ]; then TS_SRC="${CAND#$R}" TS_UNIT_PREFIX=$P $ROAD_INSTALL "$h" "$p" || exit 1
    else TS_SRC=$CAND TS_UNIT_PREFIX=$P bash "$CAND/deploy/install.sh" "$h" "$p" > /dev/null || exit 1; fi
    journal || exit 1
    # Checked before it is trusted: none of this trial's units names the live code root.
    if grep -l "$LIVE_SRC" "$R/etc/systemd/system/$P"*@.service; then echo "STOP: a unit of $P names the live code root" >&2; exit 1; fi
    if [ -n "${ROAD_HEALTHY:-}" ]; then $ROAD_HEALTHY "$p" || exit 1
    else healthy "$p" || { echo "STOP: $h isn't healthy on $p" >&2; exit 1; }; fi
    stop_after "$([ "$h" = "$A" ] && echo a || echo b)"
  done
  echo "ready: http://127.0.0.1:$APORT ($A) and http://127.0.0.1:$BPORT ($B); token $TOK"
}
healthy() { local i; for i in $(seq 1 90); do [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/healthz")" = 200 ] && return 0; sleep 1; done; return 1; }

# The candidate's CLI for one Square, as the trial's units run it (systemd-trial.sh's pattern).
cli() { local h=$1; shift; TS_SRC=$CAND TS_UNIT_PREFIX=$P bash -c '. "$0/deploy/transient.sh"; square_backup_props "$TS_UNIT_PREFIX" "$1" && shift && exec systemd-run --quiet --collect --wait --pipe "${UNIT_PROPS[@]}" '"$NODE"' "$0/apps/square-server/dist/cli.js" "$@"' "$CAND" "$h" "$@"; }

cmd=${1:-}; shift || true
case "$cmd" in
  up) up "$@" ;;
  owner)
    load "${1:?token}"; which_square "${2:-}"; CAND="$R$TS/releases/$C"
    ( umask 077; cli "$H" owner:invite > "$S/owner-$H.txt" 2>&1 ) || { echo "owner:invite failed (see $S/owner-$H.txt)" >&2; exit 1; }
    echo "the first-owner link for $H is in $S/owner-$H.txt (0600); open it in the browser" ;;
  key)
    load "${1:?token}"; which_square "${2:-}"
    # One line, ended: `agent` reads it back with read, which needs the line end (QC-j1-r3-14).
    k=$(tr -d '\r\n'); [ -n "$k" ] || { echo "no key read" >&2; exit 1; }
    ( umask 077; printf '%s\n' "$k" > "$S/agent-$H.key" ) || exit 1
    echo "kept for $H" ;;
  agent)
    load "${1:?token}"; which_square "${2:-}"; shift 2; CAND="$R$TS/releases/$C"
    K=; IFS= read -r K < "$S/agent-$H.key" || [ -n "$K" ] || { echo "no key for $H: road-trial.sh key $TOK a|b first" >&2; exit 1; }
    ROAD_AGENT_KEY=$K exec "$NODE" "$CAND/apps/square-server/scripts/road-agent.mjs" "http://127.0.0.1:$PORT" "$@" ;;
  stop)
    load "${1:?token}"
    $SC stop "$P@$B.socket" "$P@$B.service" "$P-worker@$B.service" || exit 1
    # Down means nothing listens on its port: a socket left up would start it again on the first retry (QC-j1-r2-30).
    trial_ports_free "$BPORT" >&2 || { echo "STOP: $B's port is still in use (or couldn't be checked)" >&2; exit 1; }
    echo "$B down" ;;
  start)
    load "${1:?token}"
    $SC start "$P@$B.socket" "$P@$B.service" "$P-worker@$B.service" || exit 1
    echo "$B up" ;;
  down)
    TOK=${1:?usage: down <token>}; trial_token_ok "$TOK" || exit 2
    J="$R$TS/cutover/state/road-$TOK.journal"
    # The run's lock (QC-j1-r8-30): never while `up`, or a child it left running, still holds it.
    if [ -f "$J" ]; then
      exec 200< "$J" && flock -n 200 || { echo "STOP: up, or another of this run's commands, is still running for $TOK (it holds the run's lock): nothing removed" >&2; exit 1; }
    fi
    trial_cleanup "$ROOT" "$TOK" "$J" "${WATCH[@]}" ;;
  *) echo "usage: road-trial.sh up <release.env> | owner|key|agent <token> a|b ... | stop|start|down <token>" >&2; exit 64 ;;
esac
