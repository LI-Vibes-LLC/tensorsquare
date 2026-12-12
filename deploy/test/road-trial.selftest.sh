#!/usr/bin/env bash
# Checks deploy/test/road-trial.sh on a temporary root before its run counts (consult 2 T2; QC-j1-r2-17, -18, -19, -30),
# in drill-lib.selftest.sh's section 6 pattern. The host's commands (preflight, promote.sh prepare, install.sh, health,
# systemctl, ss) are stand-ins here; nothing outside the temporary root is touched. Run from the repository root:
#   bash deploy/test/road-trial.selftest.sh
# A run stopped after each step, then `down`: nothing with the token is left, and every other file of the root (the
# candidate's code root, another trial's units and journal, the live units, another Square's settings) is byte-identical.
# A failed or uncertain port check stops `up` before anything is written.
set -uo pipefail
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$REPO" || exit 2
. "$REPO/deploy/test/drill-lib.sh"
P=: # no containers here; drill_cleanup's lookups do nothing
drill_init road-trial-selftest
is() { "${@:2}"; [ $? = "$1" ]; } # is <status> <command...>
RT="$REPO/deploy/test/road-trial.sh"
TR="$W/troot"
C=0123456789abcdef0123456789abcdef01234567
export ROAD_ROOT=$TR ROAD_TS=/srv/ts TRIAL_SYSTEMCTL=: ROAD_PREFLIGHT=true ROAD_PREPARE=true ROAD_HEALTHY=true
printf 'RELEASE_COMMIT=%s\r\n' "$C" > "$W/release.env"

# install.sh's stand-in: what a trial install makes, under the trial's prefix and handle, on the temporary root.
cat > "$W/install-standin.sh" <<'STANDIN'
set -eu
h=$1; r=$ROAD_ROOT; p=$TS_UNIT_PREFIX
printf 'ExecStart=/srv/ts/toolchain/node/bin/node %s/apps/square-server/dist/main.js\n' "$TS_SRC" > "$r/etc/systemd/system/$p@.service"
mkdir -p "$r/etc/systemd/system/$p@$h.socket.d" "$r/srv/ts/keys/$h" "$r/var/lib/private/tensorsquare/$h" "$r/var/lib/private/tensorsquare-bank/$h"
echo conf > "$r/etc/systemd/system/$p@$h.socket.d/$p.conf"
echo key > "$r/srv/ts/keys/$h/vault.key"
echo db > "$r/var/lib/private/tensorsquare/$h/square.db"
ln -s "../private/tensorsquare/$h" "$r/var/lib/tensorsquare/$h"
: > "$r/srv/ts/cutover/state/$p-$h.lock"
# What enabling the units leaves behind (QC-j1-r3-15): the enable links one level down, and a persistent timer's stamp.
ln -s "/etc/systemd/system/$p@.socket" "$r/etc/systemd/system/sockets.target.wants/$p@$h.socket"
ln -s "/etc/systemd/system/$p@.service" "$r/etc/systemd/system/multi-user.target.wants/$p@$h.service"
ln -s "/etc/systemd/system/$p-bank-backup@.timer" "$r/etc/systemd/system/timers.target.wants/$p-bank-backup@$h.timer"
: > "$r/var/lib/systemd/timers/stamp-$p-bank-backup@$h.timer"
STANDIN
export ROAD_INSTALL="bash $W/install-standin.sh"

troot() { # a fresh root: the watched folders, the candidate's code root, and neighbours that must survive
  rm -rf "$TR"
  mkdir -p "$TR/etc/systemd/system" "$TR/run/systemd/system" "$TR/srv/ts/keys" "$TR/srv/ts/config/bank" "$TR/srv/ts/offsite" \
    "$TR/srv/ts/cutover/state" "$TR/var/lib/private/tensorsquare" "$TR/var/lib/private/tensorsquare-bank" "$TR/var/lib/tensorsquare" \
    "$TR/var/lib/tensorsquare-bank" "$TR/tmp" "$TR/srv/ts/releases/$C/deploy" "$TR/var/lib/systemd/timers"     "$TR/etc/systemd/system/multi-user.target.wants" "$TR/etc/systemd/system/sockets.target.wants" "$TR/etc/systemd/system/timers.target.wants"
  cp deploy/instance.env.example deploy/bank.env.example "$TR/srv/ts/releases/$C/deploy/"
  echo 'echo the candidate' > "$TR/srv/ts/releases/$C/deploy/install.sh"
  echo 'square_backup_props() { UNIT_PROPS=(); }' > "$TR/srv/ts/releases/$C/deploy/transient.sh" # `owner`'s unit settings
  echo live > "$TR/etc/systemd/system/tensorsquare@.service"
  echo other > "$TR/etc/systemd/system/tsqffee99@.service"
  echo other > "$TR/srv/ts/cutover/state/road-ffee99.journal"
  echo cfg > "$TR/srv/ts/config/tom.env"
  echo keep > "$TR/srv/ts/keys/other.key"
  ln -s /etc/systemd/system/tensorsquare@.service "$TR/etc/systemd/system/multi-user.target.wants/tensorsquare@tom.service"
  : > "$TR/var/lib/systemd/timers/stamp-tensorsquare-bank-backup@tom.timer"
}
sums() { (cd "$TR" && find . -printf '%y %m %p %l\n' | sort && find . -type f -print0 | sort -z | xargs -0 sha256sum); }
up_run() { ss() { :; }; export -f ss; bash "$RT" up "$W/release.env" > "$W/up.out" 2> "$W/up.err"; }
token() { sed -n 's/^token \([0-9a-f]*\)$/\1/p' "$W/up.out"; }

down_after_each_step() {
  local s rc tok
  for s in state prepare a b ''; do
    troot; sums > "$W/before"
    ROAD_STOP_AFTER=$s up_run; rc=$?
    if [ -n "$s" ]; then [ $rc = 3 ] || { echo "up didn't stop after $s ($rc)"; cat "$W/up.err"; return 1; }
    else [ $rc = 0 ] || { echo "a full up failed ($rc)"; cat "$W/up.err"; return 1; }; fi
    tok=$(token); [ -n "$tok" ] || { echo "no token printed (step $s)"; return 1; }
    [ -n "$(trial_listing "$TR" "$tok" etc/systemd/system srv/ts/cutover/state)" ] || { echo "nothing carries $tok after $s"; return 1; }
    bash "$RT" down "$tok" > /dev/null || { echo "down failed after $s"; return 1; }
    sums > "$W/after"
    cmp -s "$W/before" "$W/after" || { echo "after $s, down didn't give back the same root:"; diff "$W/before" "$W/after" | head -5; return 1; }
  done
}
check road.down-after-each-step down_after_each_step

settings_are_the_candidates() { # a full up: each Square's settings name the candidate, never the live root; no timestamps
  local tok f
  troot; up_run || { cat "$W/up.err"; return 1; }
  tok=$(token)
  for f in "$TR/srv/ts/config/ra$tok.env" "$TR/srv/ts/config/rb$tok.env" "$TR/srv/ts/config/bank/ra$tok.env" "$TR/srv/ts/config/bank/rb$tok.env"; do
    [ -s "$f" ] || { echo "no $f"; return 1; }
    if grep -q '/srv/tensorsquare/src' "$f"; then echo "$f names the live root"; return 1; fi
  done
  grep -qx 'TS_TIMESTAMPS=off' "$TR/srv/ts/config/ra$tok.env" && grep -qx 'TS_ALLOW_PRIVATE_AGENT_URLS=1' "$TR/srv/ts/config/rb$tok.env" &&
    grep -qx "TS_WEB_DIR=/srv/ts/releases/$C/apps/web/dist" "$TR/srv/ts/config/ra$tok.env" &&
    grep -qx "TB_PLAYBOOKS_DIR=/srv/ts/releases/$C/bank/playbooks" "$TR/srv/ts/config/bank/rb$tok.env" || return 1
  bash "$RT" down "$tok" > /dev/null
}
check road.settings-are-the-candidates needs road.down-after-each-step settings_are_the_candidates

ports_stop_before_writing() { # ss failing (couldn't look) and a taken port: up stops, the root is unchanged
  local how
  for how in 'return 1' 'echo LISTEN'; do
    troot; sums > "$W/before"
    eval "ss() { $how; }"; export -f ss
    bash "$RT" up "$W/release.env" > /dev/null 2>&1 && { echo "up went on ($how)"; return 1; }
    sums > "$W/after"
    cmp -s "$W/before" "$W/after" || { echo "something was written ($how)"; return 1; }
  done
}
check road.ports-stop-before-writing ports_stop_before_writing

stop_checks_the_port() { # stop: 0 when nothing listens on the second Square's port, 1 when it still does
  local tok rc1 rc2
  troot; up_run || return 1
  tok=$(token)
  ss() { :; }; export -f ss; bash "$RT" stop "$tok" > /dev/null; rc1=$?
  ss() { echo LISTEN; }; export -f ss; bash "$RT" stop "$tok" > /dev/null 2>&1; rc2=$?
  bash "$RT" down "$tok" > /dev/null
  [ $rc1 = 0 ] && [ $rc2 = 1 ]
}
check road.stop-checks-the-port needs road.down-after-each-step stop_checks_the_port

key_then_agent() { # QC-j1-r3-14: a key kept by `key` reaches `agent`, whatever line end it came with
  local tok k
  troot; up_run || return 1
  tok=$(token)
  printf '#!/bin/sh\nprintf "key=%%s args=%%s\n" "$ROAD_AGENT_KEY" "$*"\n' > "$W/node-standin"; chmod 0755 "$W/node-standin"
  for k in 'tsk_made_up_one' $'tsk_made_up_two\n' $'tsk_made_up_three\r\n'; do
    printf '%s' "$k" | bash "$RT" key "$tok" a > /dev/null || { echo "key refused"; return 1; }
    ROAD_NODE="$W/node-standin" bash "$RT" agent "$tok" a roster > "$W/agent.out" 2>&1 || { echo "agent refused the kept key"; cat "$W/agent.out"; return 1; }
    grep -qx "key=$(printf '%s' "$k" | tr -d '\r\n') args=.*road-agent.mjs http://127.0.0.1:7750 roster" "$W/agent.out" || { echo "agent got:"; cat "$W/agent.out"; return 1; }
  done
  bash "$RT" down "$tok" > /dev/null
}
check road.key-then-agent needs road.down-after-each-step key_then_agent

# Consult 3 §5 (QC-j1-r3-14): every verb the run sheet calls, called here in the sheet's order, each answered as the sheet
# expects. Each call that succeeds is written to $ROAD_VERBS_OUT (verb, and the Square for owner, key and agent);
# road-trial.test.mjs checks the run sheet's calls against that list, in order. systemd-run and node are stand-ins.
sheet_in_order() {
  local tok out=${ROAD_VERBS_OUT:-$W/verbs} f
  : > "$out" || return 1
  rv() { local s=; case $1 in owner|key|agent) s=" $3" ;; esac
    bash "$RT" "$@" > "$W/rv.out" 2>&1 || { echo "road-trial.sh $* failed:"; cat "$W/rv.out"; return 1; }
    echo "$1$s" >> "$out"; }
  mkdir -p "$W/bin"
  printf '#!/bin/sh\necho "http://127.0.0.1:7750/made-up-first-owner-link"\n' > "$W/bin/systemd-run"
  printf '#!/bin/sh\nprintf "key=%%s args=%%s\\n" "$ROAD_AGENT_KEY" "$*"\n' > "$W/node-standin"
  chmod 0755 "$W/bin/systemd-run" "$W/node-standin"
  troot; sums > "$W/before"
  ss() { :; }; export -f ss
  export PATH="$W/bin:$PATH" ROAD_NODE="$W/node-standin"
  rv up "$W/release.env" || return 1
  tok=$(sed -n 's/^.*token \([0-9a-f]*\)$/\1/p' "$W/rv.out" | head -1); [ -n "$tok" ] || { echo "no token"; return 1; }
  rv owner "$tok" a && rv owner "$tok" b || return 1
  for f in "ra$tok" "rb$tok"; do
    f=$(find "$TR" -name "owner-$f.txt"); [ -n "$f" ] && [ "$(stat -c %a "$f")" = 600 ] && grep -q made-up-first-owner-link "$f" ||
      { echo "no 0600 first-owner link file for a Square"; return 1; }
  done
  printf 'tsk_made_up_asker\n' | rv key "$tok" a && printf 'tsk_made_up_answerer\n' | rv key "$tok" b || return 1
  rv agent "$tok" a roster && grep -q 'key=tsk_made_up_asker .*127.0.0.1:7750 roster' "$W/rv.out" || { echo "agent a: $(cat "$W/rv.out")"; return 1; }
  rv agent "$tok" a ask "Trial Answerer@rb$tok" 'First ask, both up.' || return 1
  rv agent "$tok" b answer 'First reply.' && grep -q 'key=tsk_made_up_answerer .*127.0.0.1:7753 answer' "$W/rv.out" || { echo "agent b: $(cat "$W/rv.out")"; return 1; }
  rv agent "$tok" a inbox && rv stop "$tok" || return 1
  rv agent "$tok" a ask "Trial Answerer@rb$tok" 'Second ask, sent while you were down.' && rv start "$tok" || return 1
  rv agent "$tok" b answer 'Second reply, after the restart.' && rv agent "$tok" b inbox && rv agent "$tok" a inbox || return 1
  rv down "$tok" || return 1
  sums > "$W/after"
  cmp -s "$W/before" "$W/after" || { echo "down didn't give back the same root:"; diff "$W/before" "$W/after" | head -5; return 1; }
}
check road.the-sheet-in-order needs road.down-after-each-step sheet_in_order

# Consult 3 T5 (QC-j1-r4-24 = o9), as drill-lib's selftest.trial.unit-failure-reported and unit-listing-failure-keeps:
# `down` reports "removed" and drops the journal only when the second look is empty. A unit that won't stop keeps
# every file and the journal (exit 1, the unit named); a unit listing that fails keeps them too (exit 2). Either way a
# second `down` then removes the trial whole. systemctl is a stand-in that lists one unit of the token.
printf '%s\n' '#!/bin/sh' 'case "$1" in' '  list-units) t=$5; t=${t#\*}; t=${t%\*}; echo "tsq$t@ra$t.service loaded" ;;' '  stop) exit 1 ;;' 'esac' 'exit 0' > "$W/sc-stopfail"
printf '#!/bin/sh\nexit 1\n' > "$W/sc-nolist"
chmod 0755 "$W/sc-stopfail" "$W/sc-nolist"
down_keeps_on_unit_failure() { # down_keeps_on_unit_failure <stand-in systemctl> <its status>
  local tok rc j
  troot; sums > "$W/before"
  up_run || { cat "$W/up.err"; return 1; }
  tok=$(token); j="$TR/srv/ts/cutover/state/road-$tok.journal"
  TRIAL_SYSTEMCTL=$1 bash "$RT" down "$tok" > "$W/down.out" 2>&1; rc=$?
  [ $rc = "$2" ] || { echo "down gave $rc, not $2:"; cat "$W/down.out"; return 1; }
  if grep -qx "trial $tok removed" "$W/down.out"; then echo "down said removed:"; cat "$W/down.out"; return 1; fi
  [ "$2" != 1 ] || grep -q "stop:tsq$tok@ra$tok.service" "$W/down.out" || { echo "the unit that wouldn't stop isn't named"; return 1; }
  [ -f "$j" ] || { echo "the journal went"; return 1; }
  [ -f "$TR/srv/ts/cutover/state/road-$tok/run.env" ] || { echo "the trial's record went"; return 1; }
  [ -f "$TR/etc/systemd/system/tsq$tok@.service" ] || { echo "a unit's file went from under a unit that may still run"; return 1; }
  bash "$RT" down "$tok" > "$W/down.out" 2>&1 || { echo "the second down failed:"; cat "$W/down.out"; return 1; }
  grep -qx "trial $tok removed" "$W/down.out" || { echo "the second down didn't say removed"; return 1; }
  sums > "$W/after"
  cmp -s "$W/before" "$W/after" || { echo "the second down didn't give back the same root:"; diff "$W/before" "$W/after" | head -5; return 1; }
}
check road.unit-failure-keeps needs road.down-after-each-step down_keeps_on_unit_failure "$W/sc-stopfail" 1
check road.unit-listing-failure-keeps needs road.down-after-each-step down_keeps_on_unit_failure "$W/sc-nolist" 2

# QC-j1-r5-38 (r3-22's rule, read once): `up` reads the release file once, into the run's own copy, and preflights that
# copy. The owner's file replaced after that read (here by the preflight's stand-in, as it starts) changes nothing:
# the commit preflighted is the one prepared, the one first read.
release_read_once() {
  local tok
  troot; cp "$W/release.env" "$W/rel-owner.env"
  printf '%s\n' 'printf "RELEASE_COMMIT=%s\n" fedcba9876543210fedcba9876543210fedcba98 > "$ROAD_TEST_OWNER_REL"' \
    'tr -d "\r" < "$1" | sed -n "s/^RELEASE_COMMIT=//p" > "$ROAD_TEST_OUT/preflighted"' > "$W/pf-swap.sh"
  echo 'echo "$1" > "$ROAD_TEST_OUT/prepared"' > "$W/prep-record.sh"
  ss() { :; }; export -f ss
  ROAD_TEST_OWNER_REL="$W/rel-owner.env" ROAD_TEST_OUT=$W ROAD_PREFLIGHT="bash $W/pf-swap.sh" ROAD_PREPARE="bash $W/prep-record.sh" \
    bash "$RT" up "$W/rel-owner.env" > "$W/up.out" 2> "$W/up.err" || { cat "$W/up.err"; return 1; }
  tok=$(token)
  grep -q fedcba98 "$W/rel-owner.env" || { echo "the stand-in didn't replace the owner's file"; return 1; }
  [ "$(cat "$W/preflighted")" = "$C" ] || { echo "preflighted $(cat "$W/preflighted"), not $C"; return 1; }
  [ "$(cat "$W/prepared")" = "$C" ] || { echo "prepared $(cat "$W/prepared"), not $C"; return 1; }
  bash "$RT" down "$tok" > /dev/null
}
check road.release-read-once needs road.down-after-each-step release_read_once

# j1-r5 (A's item 27): a listing that fails (find failing; drill-lib's trial_listing then returns 2) is never "nothing
# there". `up` stops non-zero before its first write; a listing failing mid-run stops `up` non-zero and the next `down`
# removes the run whole; a `down` whose listing fails stops non-zero with nothing removed, and runs again.
printf '%s\n' ': > "$ROAD_TEST_OUT/find-fails"' > "$W/prep-then-fail.sh"
listing_failure_stops() {
  local tok rc
  find() { if [ -e "$W/find-fails" ]; then return 1; fi; command find "$@"; }
  export -f find; export W
  troot; sums > "$W/before"; : > "$W/find-fails"
  up_run; rc=$?; rm -f "$W/find-fails"
  [ $rc != 0 ] || { echo "up went on from a failed listing"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "up wrote after a failed listing"; diff "$W/before" "$W/after" | head -5; return 1; }
  # Failing mid-run, after the candidate is prepared.
  troot; sums > "$W/before"
  ROAD_TEST_OUT=$W ROAD_PREPARE="bash $W/prep-then-fail.sh" up_run; rc=$?; rm -f "$W/find-fails"
  [ $rc != 0 ] || { echo "up went on past a failed listing"; return 1; }
  grep -q "couldn't list what carries" "$W/up.err" || { echo "up didn't say why:"; cat "$W/up.err"; return 1; }
  tok=$(token); [ -n "$tok" ] || return 1
  bash "$RT" down "$tok" > /dev/null || { echo "down after the stopped up failed"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "down didn't give back the same root"; diff "$W/before" "$W/after" | head -5; return 1; }
  # `down` whose listing fails: non-zero, nothing removed; then it runs again.
  troot; sums > "$W/before"
  up_run || return 1
  tok=$(token); : > "$W/find-fails"
  bash "$RT" down "$tok" > "$W/down.out" 2>&1; rc=$?; rm -f "$W/find-fails"
  [ $rc != 0 ] || { echo "down passed with a failed listing"; return 1; }
  [ -f "$TR/srv/ts/cutover/state/road-$tok.journal" ] && [ -f "$TR/srv/ts/cutover/state/road-$tok/run.env" ] &&
    [ -f "$TR/etc/systemd/system/tsq$tok@.service" ] || { echo "down removed something after a failed listing"; return 1; }
  bash "$RT" down "$tok" > /dev/null || { echo "the second down failed"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "the second down didn't give back the same root"; return 1; }
}
check road.listing-failure-stops needs road.down-after-each-step listing_failure_stops
unset -f find

# QC-j1-r6-23 (the Road side): a journal that can't be removed. `down` exits non-zero, never says removed, and keeps
# the journal; once it can be removed, a second `down` says removed and gives back the same root. An rm stand-in
# refuses the journal alone.
journal_kept_stops() {
  local tok rc j
  troot; sums > "$W/before"
  up_run || return 1
  tok=$(token); j="$TR/srv/ts/cutover/state/road-$tok.journal"
  rm() { case " $* " in *" $j "*) return 1 ;; esac; command rm "$@"; }
  export -f rm; export j
  bash "$RT" down "$tok" > "$W/down.out" 2>&1; rc=$?
  unset -f rm
  [ $rc != 0 ] || { echo "down passed with its journal left"; cat "$W/down.out"; return 1; }
  if grep -qx "trial $tok removed" "$W/down.out"; then echo "down said removed with its journal left"; return 1; fi
  [ -f "$j" ] || { echo "the journal went"; return 1; }
  bash "$RT" down "$tok" > "$W/down.out" 2>&1 || { echo "the second down failed:"; cat "$W/down.out"; return 1; }
  grep -qx "trial $tok removed" "$W/down.out" || { echo "the second down didn't say removed"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "the second down didn't give back the same root"; diff "$W/before" "$W/after" | head -5; return 1; }
}
check road.journal-kept-stops needs road.down-after-each-step journal_kept_stops

# QC-j1-r7-31: `up` killed after it read the release file (here by the preflight's stand-in, SIGKILL to the script)
# leaves nothing in TMPDIR and nothing without the token: what it made carries the token, and `down` removes it whole.
killed_after_read() {
  local tok rc
  troot; sums > "$W/before"; rm -rf "$W/tmpdir"; mkdir -p "$W/tmpdir"
  printf '%s\n' 'kill -KILL "$PPID"' > "$W/pf-kill.sh"
  TMPDIR="$W/tmpdir" ROAD_PREFLIGHT="bash $W/pf-kill.sh" up_run; rc=$?
  [ $rc = 137 ] || { echo "up wasn't killed by the stand-in ($rc)"; cat "$W/up.err"; return 1; }
  [ -z "$(ls -A "$W/tmpdir")" ] || { echo "left in TMPDIR: $(ls -A "$W/tmpdir")"; return 1; }
  tok=$(token); [ -n "$tok" ] || { echo "no token before the preflight"; return 1; }
  bash "$RT" down "$tok" > /dev/null || { echo "down after the kill failed"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "down after the kill didn't give back the same root"; diff "$W/before" "$W/after" | head -5; return 1; }
}
check road.killed-after-read needs road.down-after-each-step killed_after_read
preflight_failure_leaves_nothing() { # the preflight now runs after the token: a failed one takes back the journal and the copy
  troot; sums > "$W/before"
  if ROAD_PREFLIGHT=false up_run; then echo "up went on past a failed preflight"; return 1; fi
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "a failed preflight left something"; diff "$W/before" "$W/after" | head -5; return 1; }
}
check road.preflight-failure-leaves-nothing preflight_failure_leaves_nothing

# QC-j1-r8-18: /tmp isn't the trial's: `down` takes from it only the copy the run made (by its exact name, from the
# journal), never another entry whose name holds the token.
tmp_neighbour_kept() {
  local tok
  troot
  up_run || { cat "$W/up.err"; return 1; }
  tok=$(token)
  echo other > "$TR/tmp/notes-$tok.txt"; mkdir "$TR/tmp/$tok-work"
  bash "$RT" down "$tok" > /dev/null || { echo "down failed"; return 1; }
  [ -f "$TR/tmp/notes-$tok.txt" ] && [ -d "$TR/tmp/$tok-work" ] || { echo "down removed a /tmp entry the run didn't make"; return 1; }
}
check road.tmp-neighbour-kept needs road.down-after-each-step tmp_neighbour_kept

# QC-j1-r9-15: the copy's exact name in /tmp is made exclusively. A file or a folder already at that name makes `up`
# refuse with both kept and nothing else left; once the copy is removed, its name leaves the journal, so a file made
# there afterwards is kept by `down`. A head stand-in gives the run a known token (0a1b2c) to put things in its way.
tmp_name_taken() {
  local what rc
  head() { if [ "$*" = "-c 3 /dev/urandom" ]; then printf '\012\033\054'; else command head "$@"; fi; }
  export -f head
  for what in file folder; do
    troot
    if [ $what = file ]; then echo mine > "$TR/tmp/road-0a1b2c.release"; else mkdir "$TR/tmp/road-0a1b2c.release"; fi
    sums > "$W/before"
    up_run; rc=$?
    [ $rc != 0 ] || { echo "up went on with a $what at the copy's name"; unset -f head; return 1; }
    sums > "$W/after"
    cmp -s "$W/before" "$W/after" || { echo "with a $what at the copy's name, up changed the root:"; diff "$W/before" "$W/after" | head -5; unset -f head; return 1; }
  done
  unset -f head
  troot; up_run || { cat "$W/up.err"; return 1; }
  echo later > "$TR/tmp/road-$(token).release"
  bash "$RT" down "$(token)" > /dev/null || { echo "down failed"; return 1; }
  [ "$(cat "$TR/tmp/road-$(token).release" 2>/dev/null)" = later ] || { echo "down removed a file made at the copy's name after the run"; return 1; }
}
check road.tmp-name-taken needs road.down-after-each-step tmp_name_taken

# QC-j1-r10-3: the copy's journal line only once the exclusive write succeeded, and out of the journal before the copy
# is removed. A kill at each step boundary (ROAD_KILL_AT, SIGKILL to the script): with a folder already at the name,
# `down` keeps it; with the run killed after unjournaling, a file made at the name afterwards is kept by `down`.
kill_between_steps() {
  local rc
  head() { if [ "$*" = "-c 3 /dev/urandom" ]; then printf '\012\033\054'; else command head "$@"; fi; }
  export -f head
  troot; mkdir "$TR/tmp/road-0a1b2c.release"
  ROAD_KILL_AT=copy up_run; rc=$?
  [ $rc != 0 ] || { echo "up went on with a folder at the copy's name"; unset -f head; return 1; }
  bash "$RT" down 0a1b2c > /dev/null 2>&1
  [ -d "$TR/tmp/road-0a1b2c.release" ] || { echo "down removed the folder that was at the copy's name"; unset -f head; return 1; }
  troot
  ROAD_KILL_AT=uncopy up_run; rc=$?
  [ $rc = 137 ] || { echo "up wasn't killed after unjournaling the copy ($rc)"; cat "$W/up.err"; unset -f head; return 1; }
  rm -f "$TR/tmp/road-0a1b2c.release"; echo later > "$TR/tmp/road-0a1b2c.release"
  bash "$RT" down 0a1b2c > /dev/null || { echo "down after the kill failed"; unset -f head; return 1; }
  unset -f head
  [ "$(cat "$TR/tmp/road-0a1b2c.release" 2>/dev/null)" = later ] || { echo "down removed a file made at the copy's name"; return 1; }
}
check road.kill-between-steps needs road.down-after-each-step kill_between_steps

# QC-j1-r9-17, -16 (the Road half): owner, key, agent, start and stop hold the run's lock (fd 200) for their length.
# While `up` holds it, `start` is refused; while `agent` runs (its node stand-in held), `down` is refused with nothing
# removed; once it ends, `down` removes the run whole.
printf '%s\n' 'for i in $(seq 1 200); do [ -e "$ROAD_TEST_OUT/go" ] && exit 0; sleep 0.05; done; exit 1' > "$W/prep-wait.sh"
printf '%s\n' '#!/bin/sh' 'for i in $(seq 1 200); do [ -e "$ROAD_TEST_OUT/go" ] && exit 0; sleep 0.05; done; exit 1' > "$W/node-wait"
chmod 0755 "$W/node-wait"
verbs_hold_the_lock() {
  local tok i rc pid
  troot; sums > "$W/before"; rm -f "$W/go"
  ROAD_TEST_OUT=$W ROAD_PREPARE="bash $W/prep-wait.sh" up_run & pid=$!
  for i in $(seq 1 100); do tok=$(token); [ -n "$tok" ] && [ -f "$TR/srv/ts/cutover/state/road-$tok/run.env" ] && break; sleep 0.05; done
  bash "$RT" start "$tok" > "$W/start.out" 2>&1; rc=$?
  : > "$W/go"; wait $pid || { echo "up failed:"; cat "$W/up.err"; return 1; }
  [ $rc != 0 ] || { echo "start ran while up held the lock"; return 1; }
  rm -f "$W/go"; printf 'tsk_made_up\n' | bash "$RT" key "$tok" a > /dev/null || { echo "key failed"; return 1; }
  ROAD_TEST_OUT=$W ROAD_NODE="$W/node-wait" bash "$RT" agent "$tok" a roster & pid=$!
  sleep 0.5
  bash "$RT" down "$tok" > "$W/down.out" 2>&1; rc=$?
  : > "$W/go"; wait $pid
  [ $rc != 0 ] || { echo "down ran while agent held the lock"; return 1; }
  grep -q "still running" "$W/down.out" || { echo "down didn't say why:"; cat "$W/down.out"; return 1; }
  [ -f "$TR/srv/ts/cutover/state/road-$tok/run.env" ] || { echo "the refused down removed something"; return 1; }
  bash "$RT" down "$tok" > /dev/null || { echo "down after agent ended failed"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "down didn't give back the same root"; return 1; }
}
check road.verbs-hold-the-lock needs road.down-after-each-step verbs_hold_the_lock

# QC-j1-r8-30 (the Road half): `up` and `down` share the run's lock: a `down` while `up` still runs (here held in its
# prepare step) is refused with nothing removed; once `up` has ended, `down` removes the run whole.
printf '%s\n' 'for i in $(seq 1 200); do [ -e "$ROAD_TEST_OUT/go" ] && exit 0; sleep 0.05; done; exit 1' > "$W/prep-wait.sh"
down_waits_for_up() {
  local tok i rc pid
  troot; sums > "$W/before"; rm -f "$W/go"
  ROAD_TEST_OUT=$W ROAD_PREPARE="bash $W/prep-wait.sh" up_run & pid=$!
  for i in $(seq 1 100); do tok=$(token); [ -n "$tok" ] && break; sleep 0.05; done
  [ -n "$tok" ] || { echo "up printed no token"; : > "$W/go"; wait $pid; return 1; }
  bash "$RT" down "$tok" > "$W/down.out" 2>&1; rc=$?
  : > "$W/go"; wait $pid
  [ $rc != 0 ] || { echo "down ran while up held the lock"; return 1; }
  grep -q "still running" "$W/down.out" || { echo "down didn't say why:"; cat "$W/down.out"; return 1; }
  [ -f "$TR/srv/ts/cutover/state/road-$tok/run.env" ] || { echo "the refused down removed something"; return 1; }
  bash "$RT" down "$tok" > /dev/null || { echo "down after up ended failed"; return 1; }
  sums > "$W/after"; cmp -s "$W/before" "$W/after" || { echo "down after up didn't give back the same root"; diff "$W/before" "$W/after" | head -5; return 1; }
}
check road.down-waits-for-up needs road.down-after-each-step down_waits_for_up
check road.down-without-journal-refused is 1 bash "$RT" down abcdef12
check road.bad-token-refused is 2 bash "$RT" down 'a*'
check road.up-without-release-refused is 1 bash "$RT" up "$W/none.env"
rm -rf "$TR"

echo "road-trial selftest exit $DRILL_FAILED"
exit $DRILL_FAILED
