# Sourced by the deploy scripts: hold services WITHOUT giving up their ports (spec §14.5, QC2-3, QC3-3).
# Masking a socket-activated service is not enough: the first connection then fails its socket ("resources"), which
# closes the listener, and another local process could bind the port. A held unit can still be started (by its socket,
# a timer, a reboot or systemctl), but the start waits in an ExecStartPre, before any of its code runs, until the hold
# is lifted. Its socket keeps listening throughout: a connection waits in the kernel backlog and is served by the
# service that starts once the hold lifts. Nothing it would write is written meanwhile.
# J consult 4 (Q1): a hold has an owner, and the flag is the record of it: its one line is the owner ("promote <the
# record's at>", "restore <handle>", "cutover <handle>", "run <handle>", "install <handle>"). A hold is placed only
# where no other owner holds the unit, and lifted only by its own owner; a flag with no line (an older hold.sh's) has
# no owner and is never lifted by an owner's call.
#   hold_units runtime|persistent <owner> <unit>...  (persistent: the drop-in under /etc and the flag under /var/lib, so
#                                    a reboot keeps the hold; runtime: both under /run). Every unit is checked first: a
#                                    flag of another owner (or with none) refuses, with nothing written (exit 1). Each
#                                    unit's drop-in is written and flushed with its folder first, then its flag, flushed
#                                    before its rename, so a flag (the record of the hold) is never there without its
#                                    drop-in; then both folders (QC-j1-r16-23). A flush that fails refuses (exit 1)
#   unhold_units <owner> <unit>...   lift both kinds, only flags whose line is exactly <owner>; any other is left and
#                                    said; a start that was waiting proceeds once no flag of the unit remains. The
#                                    drop-ins go only after each lifted start has left the hold's wait (J-r21 item 2)
#   unhold_units_runtime <owner> <unit>...  only runtime flags (a recovery barrier's); persistent holds stay
#   hold_owners <unit>               the owner line of each flag the unit has (one per line; "-" for a flag with none)
#   is_held <unit>                   its hold drop-in is loaded and a flag present
#   not_running <unit>               none of its code runs: not active, no main process (a start may be waiting)
#   unit_state <unit> [<my owner>]   its word in UNIT_TABLE (below), its Type and its main PID: "<word> <type> <pid>"
#   listening <port>                 something listens on 127.0.0.1:<port> now (ss), not merely configured
HOLD_RUN=/run/tensorsquare-hold
HOLD_PERSIST=/var/lib/tensorsquare-hold
HOLD_DROPINS_ETC=/etc/systemd/system
HOLD_DROPINS_RUN=/run/systemd/system
HOLD_CONF=zz-tensorsquare-hold.conf
# J-r22 item 1 (QC-j1-r22-o2): one host-wide lock serializes every hold and lift: hold_units holds it from its first
# owner read to its last flush, a lift from its first flag read to its last removal (the reload after it), so another
# owner's hold never lands between a lift's read and its removal of the drop-in. Re-entrant in one shell (a trap that
# lifts while a hold runs in the same shell doesn't wait on itself); at most 30 s.
HOLD_LOCK=/run/tensorsquare-hold.lock
_hold_lock() {
  # (end review area 2, QC-j1-r23-3: the re-entry mark is set only once flock has won; a trap that runs while this
  # shell waits for the lock takes it on its own descriptor, never re-enters without it)
  if [ -n "${_HOLD_OWNED:-}" ]; then _HOLD_DEPTH=$(( ${_HOLD_DEPTH:-0} + 1 )); return 0; fi
  local fd rc i
  exec {fd}>> "$HOLD_LOCK" || { echo "couldn't open the hold lock $HOLD_LOCK" >&2; return 1; }
  # (QC-j1-r13-18's rule: only flock's "held" (75) is busy, tried again for 30 s; any other failure is said as such)
  for i in $(seq 1 150); do rc=0; flock -n -E 75 "$fd" || rc=$?; [ "$rc" = 75 ] || break; sleep 0.2; done
  if [ "$rc" != 0 ]; then
    exec {fd}>&-
    if [ "$rc" = 75 ]; then echo "couldn't take the hold lock $HOLD_LOCK: another hold or lift has held it for 30 s" >&2; else echo "couldn't take the hold lock $HOLD_LOCK (flock exit $rc)" >&2; fi
    return 1
  fi
  _HOLD_FD=$fd; _HOLD_OWNED=1; _HOLD_DEPTH=0
}
_hold_unlock() {
  [ -n "${_HOLD_OWNED:-}" ] || return 0
  if [ "${_HOLD_DEPTH:-0}" -gt 0 ]; then _HOLD_DEPTH=$((_HOLD_DEPTH - 1)); return 0; fi
  _HOLD_OWNED=; exec {_HOLD_FD}>&-; _HOLD_FD=
}
_hold_line() { # <flag file>: its owner line, "-" when it is empty (an older hold.sh's); 2 when it can't be read
  # (QC-j1-r17-24: never taken as "no owner")
  local l=
  if [ -s "$1" ]; then { IFS= read -r l < "$1"; } 2> /dev/null || [ -n "$l" ] || return 2; fi
  printf '%s\n' "${l:--}"
}
hold_owners() {
  local f
  for f in "$HOLD_RUN/$1" "$HOLD_PERSIST/$1"; do [ -e "$f" ] || continue; _hold_line "$f" || return 2; done
  return 0
}
hold_units() {
  _hold_lock || return 1
  local rc=0; _hold_units_locked "$@" || rc=$?
  _hold_unlock
  [ "$rc" = 0 ] || return "$rc"
  systemctl daemon-reload
}
_hold_units_locked() {
  local scope=$1 owner=$2 u o os wd flags dropins; shift 2
  [ -n "$owner" ] || { echo "hold_units: no owner given" >&2; return 1; }
  if [ "$scope" = persistent ]; then flags=$HOLD_PERSIST; dropins=$HOLD_DROPINS_ETC; else flags=$HOLD_RUN; dropins=$HOLD_DROPINS_RUN; fi
  # Every unit first: another owner's hold (or one with no owner) refuses the whole call, nothing written.
  for u in "$@"; do
    os=$(hold_owners "$u") || { echo "couldn't read $u's hold flag: not held for \"$owner\"" >&2; return 1; }
    while IFS= read -r o; do
      [ -z "$o" ] || [ "$o" = "$owner" ] || { echo "$u is held by $( [ "$o" = - ] && echo 'an older hold with no owner' || echo "\"$o\"" ): not held for \"$owner\"" >&2; return 1; }
    done <<< "$os"
  done
  install -d -m 0700 "$flags"
  for u in "$@"; do
    # A start waiting while the code moves must not fail on a missing working directory (a failing start would, after
    # a few retries, fail the socket after all): it is optional while held.
    wd=$(systemctl show -p WorkingDirectory --value "$u") || { echo "couldn't read $u's working directory: not held" >&2; return 1; }
    wd=$(printf '%s' "$wd" | sed 's/^[-!+]*//')
    install -d -m 0755 "$dropins/$u.d"
    # QC-j1-r17-4: written to a temporary file, flushed, then renamed over: a re-hold never truncates the live drop-in.
    {
      echo "# Written by deploy/hold.sh: starts wait here, before any code runs, until the hold is lifted."
      echo "[Service]"
      echo "ExecStartPre=+/bin/sh -c 'while [ -e $HOLD_RUN/%n ] || [ -e $HOLD_PERSIST/%n ]; do sleep 0.5; done'"
      echo "TimeoutStartSec=infinity"
      if [ -n "$wd" ] && [ "$wd" != / ]; then echo "WorkingDirectory=-$wd"; fi
    } > "$dropins/$u.d/.$HOLD_CONF.new" && chmod 0644 "$dropins/$u.d/.$HOLD_CONF.new" && sync "$dropins/$u.d/.$HOLD_CONF.new" \
      && mv -f "$dropins/$u.d/.$HOLD_CONF.new" "$dropins/$u.d/$HOLD_CONF" && sync "$dropins/$u.d" || { echo "couldn't write and flush $u's hold drop-in: not held" >&2; return 1; }
    { printf '%s\n' "$owner" > "$flags/.$u.new" && sync "$flags/.$u.new" && mv -f "$flags/.$u.new" "$flags/$u"; } || { echo "couldn't write and flush $u's hold flag: not held" >&2; return 1; }
  done
  sync "$flags" "$dropins" || { echo "couldn't flush the hold folders: not held" >&2; return 1; }
}
_unhold() { # <runtime|all> <owner> <unit>...: 2 when a flag couldn't be read (QC-j1-r19-10: it is left as it is); 1 when
  # a flag or drop-in couldn't be removed, the reload failed, or a flag of <owner> is still there after (J-r21 item 7)
  local which=$1 owner=$2 u f left o rc=0 go= gorun= pend keep n; shift 2
  _hold_lock || return 1   # (J-r22 item 1: from the first flag read to the last removal)
  for u in "$@"; do
    for f in "$HOLD_RUN/$u" $([ "$which" = all ] && echo "$HOLD_PERSIST/$u"); do
      [ -e "$f" ] || continue
      o=$(_hold_line "$f") || { echo "$u: couldn't read its hold flag $f: left as it is" >&2; rc=2; continue; }
      if [ "$o" = "$owner" ]; then rm -f "$f" && [ ! -e "$f" ] || { echo "$u: couldn't remove its hold flag $f" >&2; [ "$rc" = 2 ] || rc=1; }; else echo "$u: a hold of $( [ "$o" = - ] && echo 'no owner' || echo "\"$o\"" ) is left as it is" >&2; fi
    done
    # The drop-in goes only once no flag of the unit remains (another owner's hold keeps waiting starts waiting).
    left=$(hold_owners "$u") || left=unreadable   # a flag that can't be read keeps its drop-in
    if [ -z "$left" ]; then go+=" $u"
    elif [ "$which" = runtime ] && [ ! -e "$HOLD_RUN/$u" ]; then gorun+=" $u"; fi
  done
  # J-r21 item 2 (o1): the flags went first; a drop-in (and with it its TimeoutStartSec=infinity) goes only once its
  # unit's start has left the hold's ExecStartPre (its 0.5 s poll sees the flag gone): a reload under a start still
  # waiting there, older than the unit's own start timeout, times it out at once. Polled every 0.2 s for at most
  # HOLD_LIFT_WAIT seconds (5); a unit still waiting then, or whose state can't be read, keeps its drop-in, said (its
  # start runs anyway, the flag being gone; the next lift or unhold of it takes the drop-in). Never a reload under it.
  pend=$go; n=$(( ${HOLD_LIFT_WAIT:-5} * 5 ))
  while [ -n "$pend" ]; do
    keep=; for u in $pend; do _pre_done "$u" || keep+=" $u"; done
    pend=$keep; [ -n "$pend" ] && [ "$n" -gt 0 ] || break
    n=$((n - 1)); sleep 0.2
  done
  for u in $go; do
    case " $pend " in *" $u "*) echo "$u: its start still waited in the hold after ${HOLD_LIFT_WAIT:-5} s (or its state couldn't be read): its hold drop-in is kept, its flag gone (the next lift or unhold of it takes the drop-in)" >&2; continue ;; esac
    rm -f "$HOLD_DROPINS_RUN/$u.d/$HOLD_CONF" "$HOLD_DROPINS_ETC/$u.d/$HOLD_CONF" || { echo "$u: couldn't remove its hold drop-in" >&2; [ "$rc" = 2 ] || rc=1; }
    rmdir "$HOLD_DROPINS_ETC/$u.d" 2>/dev/null || true; rmdir "$HOLD_DROPINS_RUN/$u.d" 2>/dev/null || true
  done
  for u in $gorun; do rm -f "$HOLD_DROPINS_RUN/$u.d/$HOLD_CONF" || { echo "$u: couldn't remove its runtime hold drop-in" >&2; [ "$rc" = 2 ] || rc=1; }; rmdir "$HOLD_DROPINS_RUN/$u.d" 2>/dev/null || true; done
  _hold_unlock
  systemctl daemon-reload || { echo "couldn't reload systemd after the lift" >&2; [ "$rc" = 2 ] || rc=1; }
  # (J-r21 item 7, QC-j1-r21-5: every lifted unit's flags read again: one of <owner> still there is a lift that failed)
  for u in "$@"; do
    o=$(hold_owners "$u") || { [ "$rc" = 2 ] || rc=2; continue; }
    ! printf '%s\n' "$o" | grep -qxF "$owner" || { echo "$u still carries the hold of \"$owner\" after the lift" >&2; [ "$rc" = 2 ] || rc=1; }
  done
  return "$rc"
}
_pre_done() { # <unit>: 0 once its start no longer waits in an ExecStartPre; 1 while it does; 2 when its state can't be
  # read. Through unit_state (the one reading; its word can't say it here: with no flag left a start-pre reads restarting
  # or job-work), from the pair it read (US_AS)
  local rc=0; unit_state "$1" > /dev/null || rc=$?
  [ "$rc" != 2 ] && [ -n "${US_AS:-}" ] || return 2
  [ "$US_AS" != activating/start-pre ] || return 1
}
unhold_units() { _unhold all "$@"; }
unhold_units_runtime() { _unhold runtime "$@"; } # only runtime holds (a recovery barrier's): persistent holds stay
is_held() {
  { [ -e "$HOLD_RUN/$1" ] || [ -e "$HOLD_PERSIST/$1" ]; } && systemctl show -p DropInPaths --value "$1" | tr ' ' '\n' | grep -q "/$1.d/$HOLD_CONF$"
}
# ---- a unit's state (J consult 5, Q2): the one reading of it ---------------------------------------------------------
# One `systemctl show` per unit (LoadState, Type, ActiveState, SubState and MainPID, read as Key=value lines: systemd
# prints them in its own order, not the order asked; a timer or socket has no Type or MainPID line), joined with its
# hold's owners (mine: every flag is <my owner>; other: a flag that isn't; none). The first row below that matches is the unit's word ("*" any SubState; type "simple" is anything but
# oneshot, sockets and timers included). A read that fails (2), an answer no row matches (3), or a unit that isn't
# loaded (4), is never a word: the
# caller refuses. The harness's systemd answers from the same rows (each word's first row is its own answer).
UNIT_TABLE=$(cat <<'T'
word        type     active        sub           pid  isactive  flags
wait-mine   any      activating    start-pre     0    3         mine
wait-other  any      activating    start-pre     0    3         other
running     any      active        running       1    0         -
running     any      active        *             0    0         -
running     any      reloading     *             1    0         -
idle        any      inactive      dead          0    3         -
idle        any      inactive      *             0    3         -
failed      simple   failed        failed        0    3         -
restarting  simple   activating    auto-restart  0    3         -
restarting  simple   activating    *             0    3         none
job-failed  oneshot  failed        failed        0    3         -
job-work    oneshot  activating    start         1    3         none
job-work    oneshot  activating    *             0    3         none
job-work    oneshot  deactivating  *             0    3         -
T
)
unit_state() { # <unit> [<my owner>]
  local u=$1 me=${2:-} out k v t= a= sb= pid= ld= os fl w ty ac su pi ia flg
  US_AS=   # (J-r21 item 2: the ActiveState/SubState pair of this reading, for _unhold's wait; a caller in this shell)
  out=$(systemctl show -p LoadState -p Type -p ActiveState -p SubState -p MainPID "$u") || return 2
  while IFS='=' read -r k v; do case "$k" in LoadState) ld=$v ;; Type) t=$v ;; ActiveState) a=$v ;; SubState) sb=$v ;; MainPID) pid=$v ;; esac; done <<< "$out"
  [ -n "$a" ] && [ -n "$sb" ] || return 2
  US_AS="$a/$sb"
  [ "$ld" != not-found ] || return 4
  case "$ld" in loaded|masked) ;; *) return 3 ;; esac   # (J-r21 item 7, QC-j1-r21-21: bad-setting, error: no word)   # a unit that isn't there (is-active's 4): not loaded (J-r20 item 6)
  os=$(hold_owners "$u") || return 2
  if [ -z "$os" ]; then fl=none; elif [ -n "$me" ] && ! printf '%s\n' "$os" | grep -qvxF "$me"; then fl=mine; else fl=other; fi
  while read -r w ty ac su pi ia flg; do
    [ "$w" != word ] || continue
    case "$ty" in oneshot) [ "$t" = oneshot ] || continue ;; simple) [ "$t" != oneshot ] || continue ;; esac
    [ "$ac" = "$a" ] || continue
    [ "$su" = '*' ] || [ "$su" = "$sb" ] || continue
    # QC-j1-r19-14: the pid column too (1: a main process; 0: none)
    case "$pi" in 1) [ "${pid:-0}" != 0 ] ;; *) [ "${pid:-0}" = 0 ] ;; esac || continue
    [ "$flg" = - ] || [ "$flg" = "$fl" ] || continue
    printf '%s %s %s\n' "$w" "${t:--}" "${pid:-0}"; return 0
  done <<< "$UNIT_TABLE"
  return 3
}
not_running() { # its word: idle, waiting, failed or restarting, with no main process (a failed read isn't "not running");
  # a unit that isn't there (not loaded: install.sh and cutover.sh ask of a Bank's units that may not be installed) runs
  # nothing
  local st w t p rc=0; st=$(unit_state "$1") || rc=$?
  [ "$rc" != 4 ] || return 0   # (QC-j1-r20-20: unit_state's own answer, no second read)
  [ "$rc" = 0 ] || return 1
  read -r w t p <<< "$st"
  case "$w" in idle|wait-mine|wait-other|failed|restarting|job-failed) [ "${p:-0}" = 0 ] ;; *) return 1 ;; esac
}
listening() {
  ss -Hltn "sport = :$1" 2>/dev/null | grep -q LISTEN
}
