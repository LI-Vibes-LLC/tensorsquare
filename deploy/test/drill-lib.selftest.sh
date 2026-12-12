#!/usr/bin/env bash
# Checks the drills' own helpers before a drill counts as evidence (a3-qc class D; a3-qc2: every helper's three outcomes,
# yes, no and couldn't look, each shown). Run from the repository root, as the user that runs Podman:
#   bash deploy/test/drill-lib.selftest.sh   (DRILL_PODMAN, DRILL_TAG as for the drill; the tag may be any image with
#   sh, find and sha256sum)
set -uo pipefail
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$REPO" || exit 2
. "$REPO/deploy/test/drill-lib.sh"
P=${DRILL_PODMAN:-podman}
TAG=${DRILL_TAG:-docker.io/library/node:24-bookworm-slim}
CAPS=()
drill_init drill-selftest
is() { "${@:2}"; [ $? = "$1" ]; } # is <status> <command...>: the command's status is exactly that

# 1. observe and found: the thing there (0), not there (1), and couldn't look (2).
printf 'alpha\nbeta\n' > "$W/f"
check selftest.observe.ok is 0 observe "$W/o1" printf 'x'
check selftest.observe.couldnt-look is 2 observe "$W/o2" false
check selftest.found.yes is 0 found beta "$W/f"
check selftest.found.no is 1 found gamma "$W/f"
check selftest.found.couldnt-look is 2 found beta "$W/missing-file"
# QC-j1-r13 item 4 (J-r4-drill-a3, J-r12-drill-a2): containment is strict (the Bank user's process killed, 137); its
# timing bound scales by how long an empty exec takes on the host now (1000 ms + 3 x that), never skipped.
check selftest.contain.slow-but-contained-on-a-loaded-host is 0 ended_in_time 137 1713 400
check selftest.contain.prompt-and-contained is 0 ended_in_time 137 481 150
check selftest.contain.uncontained-not-killed is 1 ended_in_time 0 1713 400
check selftest.contain.uncontained-outlived-the-bound is 1 ended_in_time 137 5000 100
check selftest.contain.bound-is-scaled is 0 test "$(contain_bound 400)" = 2200
# QC-j1-r14-16: a negative time (the clock stepped back) fails; an exec gone before the kill is seen; the clock is monotonic.
check selftest.contain.negative-time-fails is 1 ended_in_time 137 -5 400
: > "$W/exec-ended"; echo "137 12345" > "$W/exec-ended-early"
check selftest.contain.exec-still-running is 0 still_running "$W/exec-ended"
check selftest.contain.exec-gone-before-the-kill is 1 still_running "$W/exec-ended-early"
mono_twice() { local a b; a=$(mono_ms) && sleep 0.2 && b=$(mono_ms) && [ $(( b - a )) -ge 150 ] && [ $(( b - a )) -le 2000 ]; }
check selftest.contain.monotonic-ms mono_twice
# QC-j1-r15-19: an exec that ended between the look and the kill isn't counted; one that ended after the kill is.
check selftest.contain.ended-before-the-kill-not-counted is 1 after_the_kill 1000 1500 200
check selftest.contain.ended-after-the-kill-counted is 0 after_the_kill 1450 1500 200
# QC-j1-r16-22: a pin run that prints a pinned name and exits 1 is a failed pin; exit 0 with a name is the pin.
echo 'pinned /data/recovery/20261126T120000Z.pinned.tar.gpg' > "$W/pin-out"; echo 'no point' > "$W/pin-none"
check selftest.pin.named-but-failed is 1 pinned_named 1 "$W/pin-out"
check selftest.pin.named-and-exit-0 is 0 pinned_named 0 "$W/pin-out"
check selftest.pin.none-named is 1 pinned_named 0 "$W/pin-none"
# QC-j1-r17-23: the same for an ordinary point: a name printed and exit 1 is a failed point.
echo 'point /data/recovery/20261126T120500Z.tar.gpg' > "$W/point-out"
check selftest.point.named-but-failed is 1 point_named 1 "$W/point-out"
check selftest.point.named-and-exit-0 is 0 point_named 0 "$W/point-out"

# 2. in_log, not_in_log and none_of on a container's log, a long one included (a match far down a 300 KB log), and a
#    container that doesn't exist.
v="selftest-$RUN_ID"; volume "$v"
$P run --label "$LABEL" --log-driver k8s-file --name "selftest-log-$RUN_ID" --entrypoint sh "$TAG" -c 'i=0; while [ $i -lt 6000 ]; do echo "line $i padding padding padding padding"; i=$((i+1)); done; echo NEEDLE-AT-THE-END' > /dev/null
check selftest.in_log.yes is 0 in_log "selftest-log-$RUN_ID" NEEDLE-AT-THE-END
check selftest.in_log.no is 1 in_log "selftest-log-$RUN_ID" NOT-THERE
check selftest.in_log.couldnt-look is 2 in_log "selftest-none-$RUN_ID" NEEDLE-AT-THE-END
check selftest.not_in_log.yes is 0 not_in_log "selftest-log-$RUN_ID" NOT-THERE
check selftest.not_in_log.no-in-a-long-log is 1 not_in_log "selftest-log-$RUN_ID" NEEDLE-AT-THE-END
check selftest.not_in_log.couldnt-look is 2 not_in_log "selftest-none-$RUN_ID" NOT-THERE
echo NEEDLE-AT-THE-END > "$W/pat"; : > "$W/nopat"; observe "$W/biglog" $P logs "selftest-log-$RUN_ID"
check selftest.none_of.no is 1 none_of "$W/pat" "$W/biglog"
check selftest.none_of.couldnt-look-empty-patterns is 2 none_of "$W/nopat" "$W/biglog"
# The containment bound's baseline: an exec that can't run is "couldn't look", never a number.
check selftest.exec_ms.couldnt-look is 2 exec_ms "selftest-none-$RUN_ID"

# 3. unchanged: nothing changed (0), every kind of change seen (1), and a volume that can't be read (2).
onvol "$v" 'set -e; mkdir -p /data/a/b; echo one > /data/a/b/f; echo two > /data/a/g; chmod 600 /data/a/b/f' > /dev/null
same() { onvol "$v" 'true' > /dev/null; }
check selftest.unchanged.nothing-changed is 0 unchanged "$v" same
for change in 'printf x >> /data/a/b/f' 'chmod 640 /data/a/b/f' 'chown 1:1 /data/a/b/f' 'echo n > /data/a/b/new' 'rm /data/a/g && ln -s /data/a/b/f /data/a/g' 'rmdir /data/a/b 2>/dev/null || mkdir /data/a/c'; do
  mutate() { onvol "$v" "$change" > /dev/null; }
  check "selftest.unchanged.sees:$(echo "$change" | cut -d' ' -f1)-$(echo "$change" | md5sum | cut -c1-6)" is 1 unchanged "$v" mutate
done
# A host path that does not exist (a missing named volume would be made, not refused).
check selftest.unchanged.couldnt-look is 2 unchanged "/nonexistent-selftest-$RUN_ID" same

# 4. The names gate: every listed name ran (ok); one missing, or one unlisted (FAIL); the list unreadable (FAIL).
names_case() { # names_case <list contents> <ran> <want line start>: the line, and DRILL_FAILED set exactly when it says FAIL
  ( W=$(mktemp -d); DRILL_FAILED=0; printf '%b' "$1" > "$W/list"; printf '%b' "$2" > "$W/ran"; [ "$1" = UNREADABLE ] && rm -f "$W/list"
    drill_names "$W/list" > "$W/out" 3>/dev/null; grep -q "^$3" "$W/out"; local r=$?
    case "$3" in FAIL*) [ "$DRILL_FAILED" = 1 ] || r=1 ;; *) [ "$DRILL_FAILED" = 0 ] || r=1 ;; esac
    rm -rf "$W"; exit $r )
}
check selftest.names.all-ran is 0 names_case 'a.one\na.two\n' 'a.one\na.two\n' 'ok    drill.names'
check selftest.names.one-missing is 0 names_case 'a.one\na.two\n' 'a.one\n' 'FAIL  drill.names'
check selftest.names.one-unlisted is 0 names_case 'a.one\n' 'a.one\na.three\n' 'FAIL  drill.names'
check selftest.names.list-unreadable is 0 names_case UNREADABLE 'a.one\n' 'FAIL  drill.names'

# 5. Ownership by label: a container made inside a subshell is this run's (found by its label), and cleanup removes
#    only this run's: another run's, by the same name prefix, stays.
( ctr "selftest-sub-$RUN_ID" "$v" --entrypoint sh -- -c 'sleep 60' )
made_in_subshell() { observe "$W/own" $P ps -a --filter "label=$LABEL" --format '{{.Names}}' || return 2; grep -qx "selftest-sub-$RUN_ID" "$W/own"; }
check selftest.label.made-in-subshell made_in_subshell
$P create --label tsq.drill=someone-else --name "selftest-sub-$RUN_ID-foreign" --entrypoint sh "$TAG" -c true > /dev/null
cleanup_scope() {
  local ids; ids=$($P ps -aq --filter "label=$LABEL"); [ -n "$ids" ] || { echo "couldn't look: no own containers to remove"; return 2; }
  $P rm -f $ids > /dev/null
  [ -z "$($P ps -aq --filter "label=$LABEL")" ] && $P container exists "selftest-sub-$RUN_ID-foreign"
}
check selftest.label.cleanup-only-own cleanup_scope
$P rm -f "selftest-sub-$RUN_ID-foreign" > /dev/null

# 6. A trial's own token (consult 2 T2): on a temporary root, a run stopped after any step is removed whole by the
#    token's cleanup, and nothing else is touched (neighbours, another run's token, a journal line outside the root).
tok=ab12cd
TR="$W/troot"
trial_dirs=(etc/systemd/system srv/ts srv/ts/keys)
trial_steps() { # trial_steps <root> <n>: the first n steps of a made-up trial, each journalled as it is made
  local r=$1 n=$2 j="$1/srv/ts/state/trial-$tok.journal" i
  for i in $(seq 1 "$n"); do
    case $i in
      1) mkdir -p "$r/etc/systemd/system/tsq$tok@.service.d"; echo unit > "$r/etc/systemd/system/tsq$tok@.service" ;;
      2) mkdir -p "$r/srv/ts/trial-$tok-src/apps"; echo code > "$r/srv/ts/trial-$tok-src/apps/main.js" ;;
      3) mkdir -p "$r/srv/ts/keys/rd$tok"; echo key > "$r/srv/ts/keys/rd$tok/vault.key" ;;
      4) echo cfg > "$r/srv/ts/rd$tok.env" ;;
    esac
    trial_listing "$r" "$tok" "${trial_dirs[@]}" >> "$j"
  done
}
trial_root() { # a fresh root: its folders, a journal, neighbours that must survive
  rm -rf "$TR"; mkdir -p "$TR/srv/ts/state" "$TR/etc/systemd/system" "$TR/srv/ts/keys"
  : > "$TR/srv/ts/state/trial-$tok.journal"
  echo live > "$TR/etc/systemd/system/tensorsquare@.service"; echo other > "$TR/etc/systemd/system/tsqffee99@.service"
  echo keep > "$TR/srv/ts/keys/other.key.neighbour"; echo near > "$TR/srv/ts/ab12c.env"
  echo outside > "$W/outside-$tok"; echo "$W/outside-$tok" >> "$TR/srv/ts/state/trial-$tok.journal"
  (cd "$W" && find troot "outside-$tok" -path "*$tok*" -prune -o -type f -print0 | sort -z | xargs -0 sha256sum) > "$W/neighbours.before"
}
down_after_each_step() {
  local n
  for n in 0 1 2 3 4; do
    trial_root; trial_steps "$TR" "$n"
    TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > /dev/null || { echo "cleanup failed after step $n"; return 1; }
    [ -z "$(trial_listing "$TR" "$tok" "${trial_dirs[@]}")" ] || { echo "left after step $n"; return 1; }
    (cd "$W" && find troot "outside-$tok" -path "*$tok*" -prune -o -type f -print0 | sort -z | xargs -0 sha256sum) > "$W/neighbours.after"
    cmp -s "$W/neighbours.before" "$W/neighbours.after" || { echo "a neighbour changed after step $n"; return 1; }
    [ -f "$W/outside-$tok" ] || { echo "a journal line outside the root was removed (step $n)"; return 1; }
  done
}
check selftest.trial.down-after-each-step down_after_each_step
listing_finds_only_the_token() { trial_root; trial_steps "$TR" 4; trial_listing "$TR" "$tok" "${trial_dirs[@]}" > "$W/tl"; [ "$(wc -l < "$W/tl")" = 5 ] && ! grep -v -- "$tok" "$W/tl"; }
check selftest.trial.listing-only-the-token listing_finds_only_the_token
check selftest.trial.bad-token-refused is 2 trial_listing "$TR" 'a*' "${trial_dirs[@]}"
check selftest.trial.cleanup-without-journal-refused is 1 env TRIAL_SYSTEMCTL=: bash -c '. deploy/test/drill-lib.sh; trial_cleanup "$1" ab12cd "$1/none.journal" srv/ts' _ "$TR"
check selftest.trial.ports-free is 0 bash -c '. deploy/test/drill-lib.sh; ss() { :; }; trial_ports_free 7731 7732'
check selftest.trial.port-taken is 1 bash -c '. deploy/test/drill-lib.sh; ss() { echo LISTEN; }; trial_ports_free 7731'
check selftest.trial.port-couldnt-look is 2 bash -c '. deploy/test/drill-lib.sh; ss() { return 1; }; trial_ports_free 7731'
# QC-j1-r3-15: a unit's .wants link goes too; a journal kept in a watched folder survives a cleanup that can't finish,
# so the same cleanup runs again; a unit that won't stop is reported, never passed over.
wants_link_removed() {
  trial_root; trial_steps "$TR" 4
  mkdir -p "$TR/etc/systemd/system/multi-user.target.wants"
  ln -s "../tsq$tok@.service" "$TR/etc/systemd/system/multi-user.target.wants/tsq$tok@x.service"
  TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > /dev/null || return 1
  [ ! -L "$TR/etc/systemd/system/multi-user.target.wants/tsq$tok@x.service" ] || { echo "the .wants link is left"; return 1; }
}
check selftest.trial.wants-link-removed wants_link_removed
journal_last() {
  local j="$TR/srv/ts/trial-$tok.journal" rc=0
  trial_root; trial_steps "$TR" 4
  cp "$TR/srv/ts/state/trial-$tok.journal" "$j"
  mkdir -p "$TR/srv/ts/lock-$tok/in"; : > "$TR/srv/ts/lock-$tok/in/f"; chmod 555 "$TR/srv/ts/lock-$tok/in"
  if TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$j" "${trial_dirs[@]}" > /dev/null 2>&1; then echo "passed with a path left"; rc=1; fi
  [ -f "$j" ] || { echo "the journal went before everything else"; rc=1; }
  chmod 755 "$TR/srv/ts/lock-$tok/in"
  [ $rc = 0 ] || return 1
  TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$j" "${trial_dirs[@]}" > /dev/null || { echo "the second cleanup failed"; return 1; }
  [ ! -e "$j" ] && [ ! -e "$TR/srv/ts/lock-$tok" ]
}
check selftest.trial.journal-removed-last journal_last
printf '#!/bin/sh\ncase "$1" in list-units) echo "tsq%s@a.service loaded" ;; stop) exit 1 ;; esac\nexit 0\n' "$tok" > "$W/sc"
chmod 755 "$W/sc"
unit_failure_reported() { # QC-j1-r4-24 = o9: and nothing is removed from under it: its files and the journal stay
  trial_root; trial_steps "$TR" 1
  if TRIAL_SYSTEMCTL="$W/sc" trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > "$W/fl.out" 2>&1; then echo "passed with a unit that wouldn't stop"; return 1; fi
  grep -q "stop:tsq$tok@a.service" "$W/fl.out" || return 1
  [ -f "$TR/srv/ts/state/trial-$tok.journal" ] || { echo "the journal went"; return 1; }
  [ -f "$TR/etc/systemd/system/tsq$tok@.service" ] || { echo "the unit's file went from under a unit that may still run"; return 1; }
  TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > /dev/null || { echo "the second cleanup failed"; return 1; }
}
check selftest.trial.unit-failure-reported unit_failure_reported
printf '#!/bin/sh\nexit 1\n' > "$W/sc-nolist"
chmod 755 "$W/sc-nolist"
unit_listing_failure_keeps() { # a unit listing that fails removes nothing and keeps the journal (status 2)
  trial_root; trial_steps "$TR" 2
  TRIAL_SYSTEMCTL="$W/sc-nolist" trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > /dev/null 2>&1
  [ $? = 2 ] && [ -f "$TR/srv/ts/state/trial-$tok.journal" ] && [ -d "$TR/srv/ts/trial-$tok-src" ]
}
check selftest.trial.unit-listing-failure-keeps unit_listing_failure_keeps
listing_failure_keeps() { # QC-j1-r5-27: a watched folder find can't read: status 2, nothing removed, the journal kept
  local rc
  trial_root; trial_steps "$TR" 2
  mkdir -p "$TR/srv/ts/unreadable"; chmod 000 "$TR/srv/ts/unreadable"
  trial_listing "$TR" "$tok" "${trial_dirs[@]}" > /dev/null 2>&1; rc=$?
  TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > /dev/null 2>&1
  local rc2=$?
  chmod 755 "$TR/srv/ts/unreadable"; rmdir "$TR/srv/ts/unreadable"
  [ $rc = 2 ] || { echo "a folder that couldn't be read was listed as $rc"; return 1; }
  [ $rc2 = 2 ] && [ -f "$TR/srv/ts/state/trial-$tok.journal" ] && [ -d "$TR/srv/ts/trial-$tok-src" ]
}
check selftest.trial.listing-failure-keeps listing_failure_keeps
printf '#!/bin/sh\ncase "$1" in daemon-reload) exit 1 ;; esac\nexit 0\n' > "$W/sc-noreload"
chmod 755 "$W/sc-noreload"
reload_failure_reported() { # QC-j1-r5-27: daemon-reload's status is checked: the journal kept, the cleanup fails
  trial_root; trial_steps "$TR" 1
  if TRIAL_SYSTEMCTL="$W/sc-noreload" trial_cleanup "$TR" "$tok" "$TR/srv/ts/state/trial-$tok.journal" "${trial_dirs[@]}" > /dev/null 2>&1; then echo "passed with a failed daemon-reload"; return 1; fi
  [ -f "$TR/srv/ts/state/trial-$tok.journal" ]
}
check selftest.trial.reload-failure-reported reload_failure_reported
journal_unlink_checked() { # QC-j1-r6-23: a journal that can't be removed: no "removed", non-zero, and it stays
  local d="$W/rojournal" rc
  trial_root; trial_steps "$TR" 1
  mkdir -p "$d"; cp "$TR/srv/ts/state/trial-$tok.journal" "$d/j"; chmod 555 "$d"
  TRIAL_SYSTEMCTL=: trial_cleanup "$TR" "$tok" "$d/j" "${trial_dirs[@]}" > "$W/ju.out" 2>&1; rc=$?
  chmod 755 "$d"
  [ $rc != 0 ] && [ -f "$d/j" ] && ! grep -q "trial $tok removed" "$W/ju.out"
}
check selftest.trial.journal-unlink-checked journal_unlink_checked
# Consult 3 T5: what the engine holds for a token: listed, removed, listed again. A stand-in engine over a folder:
# c.<name> containers, p.<name> pods, v.<name> volumes, n.<name> networks; "stuck" makes every remove fail.
mkdir -p "$W/eng"
printf '%s\n' '#!/bin/sh' 'S=$(dirname "$0")/eng' 'for a; do last=$a; done' '[ ! -f "$S/listfail" ] || case "$1 $2" in "ps -a"|"pod ps"|"volume ls"|"network ls") exit 1 ;; esac' \
  'case "$1 $2" in' '  "ps -a") ls "$S" | sed -n "s/^c\.//p" ;;' '  "pod ps") ls "$S" | sed -n "s/^p\.//p" ;;' '  "volume ls") ls "$S" | sed -n "s/^v\.//p" ;;' '  "network ls") ls "$S" | sed -n "s/^n\.//p" ;;' \
  '  "stop -t") : ;;' '  "pod rm") [ ! -f "$S/stuck" ] && rm -f "$S/p.$last" ;;' '  "volume rm") [ ! -f "$S/stuck" ] && rm -f "$S/v.$last" ;;' '  "network rm") [ ! -f "$S/stuck" ] && rm -f "$S/n.$last" ;;' \
  '  rm\ *) [ ! -f "$S/stuck" ] && rm -f "$S/c.$last" ;;' 'esac' > "$W/eng.sh"
chmod 755 "$W/eng.sh"
engine_list_act_list() {
  local et=ct0a1b2c3d
  rm -f "$W/eng/"*
  for f in c.tsq-$et p.pod_tsq-$et v.tsq-$et-data n.tsq-${et}_default c.tensorsquare v.tensorsquare-data; do : > "$W/eng/$f"; done
  local own=("tsq-$et" "pod_tsq-$et" "tsq-$et-data" "tsq-${et}_default")
  : > "$W/eng/stuck"
  if P="$W/eng.sh" engine_cleanup "$et" "${own[@]}" > /dev/null 2>&1; then echo "removed said while something was left"; return 1; fi
  rm -f "$W/eng/stuck"
  P="$W/eng.sh" engine_cleanup "$et" "${own[@]}" > /dev/null || { echo "the second cleanup failed"; return 1; }
  [ "$(ls "$W/eng" | sort | tr '\n' ' ')" = "c.tensorsquare v.tensorsquare-data " ] || { echo "left: $(ls "$W/eng")"; return 1; }
  # QC-j1-r5-1 = o8: a name carrying the token that isn't one of the given names is never acted on, and never "none".
  : > "$W/eng/c.keep-$et"
  if P="$W/eng.sh" engine_cleanup "$et" "${own[@]}" > /dev/null 2>&1; then echo "nothing-left said over a stranger's name"; return 1; fi
  [ -e "$W/eng/c.keep-$et" ] || { echo "a name that isn't the trial's was removed"; return 1; }
  rm -f "$W/eng/c.keep-$et"
  P="$W/eng.sh" engine_cleanup "$et" > /dev/null 2>&1
  [ $? = 2 ] || { echo "a cleanup with no names given wasn't refused"; return 1; }
  : > "$W/eng/listfail"
  P="$W/eng.sh" engine_listing "$et" > /dev/null
  local rc=$?
  rm -f "$W/eng/listfail"
  [ $rc = 2 ] || { echo "a failed listing was taken as none"; return 1; }
}
check selftest.t5.engine-list-act-list engine_list_act_list
# QC-j1-r7-28: the drills' own cleanup: list, remove, list again; a removal that fails, or a listing that fails, fails it.
mkdir -p "$W/dc"
printf '%s\n' '#!/bin/sh' 'S=$(dirname "$0")/dc' 'for a; do last=$a; done' \
  'case "$1 $2" in' '  "ps -aq") case "$4" in name=*) ls "$S" | sed -n "s/^c\.\(.*${4#name=}.*\)/\1/p" ;; esac ;;' \
  '  "rm -f") [ ! -f "$S/stuck" ] && rm -f "$S/c.$last" ;;' 'esac' 'exit 0' > "$W/dc.sh"
chmod 755 "$W/dc.sh"
drill_cleanup_checked() {
  local rc
  : > "$W/dc/c.zzrunid-left"; : > "$W/dc/stuck"
  ( P="$W/dc.sh"; LABEL=x; RUN_ID=zzrunid; W=$(mktemp -d); LOG=/dev/null; drill_cleanup ) > /dev/null 2>&1
  rc=$?
  rm -f "$W/dc/stuck"
  [ $rc != 0 ] || { echo "a cleanup that left something passed"; return 1; }
  ( P="$W/dc.sh"; LABEL=x; RUN_ID=zzrunid; W=$(mktemp -d); LOG=/dev/null; drill_cleanup ) > /dev/null 2>&1
  rc=$?
  [ $rc = 0 ] && [ ! -e "$W/dc/c.zzrunid-left" ]
}
check selftest.drill-cleanup-checked drill_cleanup_checked
# QC-j1-r8-o8: an object listed by its label and by its run id is removed once; the clean cleanup passes (a second
# removal of the same object fails here, as it does on the engine).
mkdir -p "$W/dc2"
printf '%s\n' '#!/bin/sh' 'S=$(dirname "$0")/dc2' 'for a; do last=$a; done' \
  'case "$1 $2" in' '  "ps -aq") case "$4" in name=*) ls "$S" | sed -n "s/^c\.\(.*${4#name=}.*\)/\1/p" ;; label=*) ls "$S" | sed -n "s/^c\.//p" ;; esac ;;' \
  '  "rm -f") [ -f "$S/c.$last" ] || exit 1; rm "$S/c.$last" ;;' 'esac' 'exit 0' > "$W/dc2.sh"
chmod 755 "$W/dc2.sh"
drill_cleanup_once() {
  local rc
  : > "$W/dc2/c.zzrunid-both"
  ( P="$W/dc2.sh"; LABEL=x; RUN_ID=zzrunid; W=$(mktemp -d); LOG=/dev/null; drill_cleanup ) > /dev/null 2>&1
  rc=$?
  [ $rc = 0 ] && [ ! -e "$W/dc2/c.zzrunid-both" ]
}
check selftest.o8.cleanup-once drill_cleanup_once
# QC-j1-r8-23: the run's last line comes from the EXIT path, after the cleanup: a clean run whose cleanup fails ends
# "drill exit 1" with status 1; with a clean cleanup, "drill exit 0".
last_line() { # last_line <stuck>: a run of its own that exits 0; prints its status, then its last line
  [ -z "$1" ] || { : > "$W/dc/c.zzrunid-last"; : > "$W/dc/stuck"; }
  bash -c '. "$1/deploy/test/drill-lib.sh"; P=$2; drill_init last-line; RUN_ID=zzrunid; LABEL=x; DRILL_LAST_LINE=1; exit 0' _ "$REPO" "$W/dc.sh" > "$W/last.out" 2>&1
  printf '%s ' "$?"
  tail -n 1 "$W/last.out"
  rm -f "$W/dc/stuck" "$W/dc/c.zzrunid-last" "$W/last.out"
}
drill_exit_last() {
  local a b
  a=$(last_line stuck); b=$(last_line '')
  [ "$a" = "1 drill exit 1" ] && [ "$b" = "0 drill exit 0" ] || { echo "a stuck cleanup: '$a'; a clean one: '$b'"; return 1; }
}
check selftest.23.drill-exit-last drill_exit_last
# QC-j1-r9-22: a removal that fails is never "removed": the run's own folder (drill_cleanup), and a journal path no
# listing finds (trial_cleanup); and QC-j1-r9-14 = o2: an entry carrying the token in a watched scratch root is removed.
removals_checked() {
  local tr tok=zz9token rc o=$W d
  # drill_cleanup: the run's folder holding a folder it can't empty.
  ( P="$W/dc.sh"; LABEL=x; RUN_ID=zzrunid; W=$(mktemp -d); LOG=/dev/null; echo "$W" > "$o/dcpath"; mkdir -p "$W/ro/x"; : > "$W/ro/x/f"; chmod 0500 "$W/ro/x"; drill_cleanup ) > /dev/null 2>&1
  rc=$?
  d=$(cat "$o/dcpath"); [ -n "$d" ] && [ -d "$d" ] && chmod -R u+w "$d" && rm -rf "$d"
  [ "$rc" != 0 ] || { echo "a run folder left was taken as removed"; return 1; }
  # trial_cleanup: a journal path under a folder it can't write.
  tr=$(mktemp -d)
  mkdir -p "$tr/srv/tensorsquare/cutover/state/scratch" "$tr/tmp/ro"
  : > "$tr/tmp/ro/road-$tok.release"; chmod 0500 "$tr/tmp/ro"
  printf '%s\n' "$tr/tmp/ro/road-$tok.release" > "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal"
  mkdir -p "$tr/srv/tensorsquare/cutover/state/scratch/restore.tsq$tok.a3d$tok.abcdef/keys"
  TRIAL_SYSTEMCTL=: trial_cleanup "$tr" "$tok" "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal" /srv/tensorsquare/cutover/state /srv/tensorsquare/cutover/state/scratch > "$tr/out" 2>&1
  rc=$?
  chmod 0700 "$tr/tmp/ro"
  [ "$rc" != 0 ] && [ -e "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal" ] && grep -q "road-$tok.release" "$tr/out" || { echo "a journal path left was taken as removed: $(cat "$tr/out")"; rm -rf "$tr"; return 1; }
  [ ! -e "$tr/srv/tensorsquare/cutover/state/scratch/restore.tsq$tok.a3d$tok.abcdef" ] || { echo "the scratch root's token entry was kept"; rm -rf "$tr"; return 1; }
  TRIAL_SYSTEMCTL=: trial_cleanup "$tr" "$tok" "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal" /srv/tensorsquare/cutover/state /srv/tensorsquare/cutover/state/scratch > "$tr/out" 2>&1
  rc=$?
  rm -rf "$tr"
  [ "$rc" = 0 ]
}
check selftest.r9.removals-checked removals_checked
# QC-j1-r10-23: a journal that can't be read is "couldn't look" (2), never an empty list and a "removed".
journal_unread() {
  local tr tok=zz8token rc
  tr=$(mktemp -d)
  mkdir -p "$tr/srv/tensorsquare/cutover/state"
  printf '%s\n' "$tr/tmp/road-$tok.release" > "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal"
  chmod 0000 "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal"
  TRIAL_SYSTEMCTL=: trial_cleanup "$tr" "$tok" "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal" /srv/tensorsquare/cutover/state > "$tr/out" 2>&1
  rc=$?
  chmod 0600 "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal"
  [ "$rc" = 2 ] && grep -q "couldn't read the journal" "$tr/out" && [ -e "$tr/srv/tensorsquare/cutover/state/trial-$tok.journal" ] || { echo "an unreadable journal: rc $rc, $(cat "$tr/out")"; rm -rf "$tr"; return 1; }
  rm -rf "$tr"
}
check selftest.r10.journal-unread journal_unread
# Consult 3 T7: a step doesn't run when the step it needs didn't pass.
t7_needs() {
  (
    W=$(mktemp -d); LOG=$W/log; : > "$W/ran"; DRILL_FAILED=0
    { check t7.first false; check t7.second needs t7.first touch "$W/second-ran"; check t7.fourth true; check t7.fifth needs t7.fourth touch "$W/fifth-ran"; } > "$W/out"
    rc=0
    [ ! -e "$W/second-ran" ] || rc=1
    grep -q '^FAIL  t7.second (not run: t7.first' "$W/out" || rc=1
    [ -e "$W/fifth-ran" ] || rc=1
    [ "$DRILL_FAILED" = 1 ] || rc=1
    rm -rf "$W"
    exit $rc
  )
}
check selftest.t7.needs t7_needs
rm -rf "$TR" "$W/outside-$tok"

# 7. The drills: no predicate in a quoted string, no secret in an argument, no hidden check output, and no pipe inside a
#    predicate (a3-qc2: no `| grep -q`, no `!` before a pipe, no `$( ...; echo ...)`).
lint() {
  local f bad=0
  for f in deploy/test/container-drill.sh deploy/test/systemd-trial.sh deploy/test/drill-lib.sh deploy/test/road-trial.sh deploy/test/compose-trial.sh deploy/test/compose-tool.sh; do
    grep -n 'bash -c "' "$f" && bad=1
    # $(cat ...) only into printf (a shell builtin, never seen in the process list).
    grep -n '\$(cat ' "$f" > "$W/lint" && grep -v '^[0-9]*:[[:space:]]*printf ' "$W/lint" && bad=1
    grep -nE '^check .*> */dev/null 2>&1' "$f" && bad=1
    grep -nE '\| *grep -q' "$f" && bad=1
    grep -nE '(^|[;&|(]) *! [^|]*\|' "$f" && bad=1
    grep -nE '\$\([^)]*; *echo [a-z]+ *\)' "$f" && bad=1
    grep -nE '\[ -[zn] "\$\((onvol|\$P) ' "$f" && bad=1
  done
  return $bad
}
check selftest.lint.drills lint

echo "selftest exit $DRILL_FAILED"
exit $DRILL_FAILED
