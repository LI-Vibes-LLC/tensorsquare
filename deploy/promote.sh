#!/usr/bin/env bash
# Promotes an exact, reviewed commit to the code every TensorSquare service runs (/srv/tensorsquare/src), without ever
# building over code a running process uses (operator check 4). Run as root:
#   promote.sh prepare <commit> [<repo>]  clone that exact commit into /srv/tensorsquare/releases/<sha> (as tensorsquare),
#                                         check it, install and build it there; nothing running is touched
#   promote.sh switch <sha>               checkpoint what runs now (its commit and a clean tree, every TensorSquare unit
#                                         and drop-in, the config: archives verified before anything changes), quiesce
#                                         (below), point /srv/tensorsquare/src at the release (the first time, the
#                                         current tree is moved, intact and built, to releases/<its sha>), restart what
#                                         ran, check it is healthy. Run again after any interruption: it resumes.
#   promote.sh rollback                   back to the release before the last run, the same way; on an unfinished
#                                         forward switch, back to the release it left; an unfinished rollback goes on
#                                         to its own target
#   promote.sh status                     read-only
#   promote.sh table                      read-only: the table every switch and rollback is decided by (below)
#
# One table decides (J consult 4): `decide <command> <release>` reads the record and the host, and gives one verdict
# from the table this script prints (`promote.sh table`); every run says its row ("decide: tN"), and one that ends
# another way says so too ("ends: t13", "ends: t14"). Every next step printed is a line "next: <whole command>", one
# command per line, and only a command `decide` allows now is printed; a <…> in one is yours to fill in (said above
# it), a note is a line of its own, and a line "or:" separates one way on from another. Nothing below adds a phase, a
# record key or an option to close a path; a run's record changes its target only by the one retarget, and never its
# previous release or kind.
#
# I5, the owner's decisions (j1-r12, j1-r15): there is no rollback across a migration on this install, stated by
# release: the record carries `floor`, the highest count of migrations of any release that has started here (the
# running release's when a run is recorded, raised to the target's in the same write as "restarting", before anything
# starts). A release fits only if it knows at least `floor` migrations and every installed Square's database is at
# most its count; so nothing checked before the set is held can fail after it, and no refusal once held exists. The
# way past a migration is forward: prepare a fixed commit, then switch to it with its own promote.sh.
# The data as it was before a switch is that switch's own pinned point: `switch` runs recovery.sh run for each Square
# before anything stops and keeps that bundle as offsite/<handle>/pinned/<stamp>.tar.gpg, out of the rotation. The
# points from the last two switches are kept (a fix forward after a release that ran healthy but was wrong still holds
# the point from before the problem; a third switch removes only the oldest). Where no pin run is possible (the release
# running isn't healthy, or an unfinished rollback is taken to a release with more migrations), the switch pins each
# Square's newest verified rotating point by copy and says its stamp and age: writes since then aren't in it (the
# owner's decision, j1-r15). A pin is always recorded; there is no option to skip it. A Square taken into an unfinished
# run is pinned by copy of a point from before the run, or said to have none. The pins are one ledger in the record
# (J consult 5): an entry per Square and generation. Per Square two places are kept, by file: the run's own pin first,
# then the newest other that verifies (two entries on one file hold one place, and a file stays while an entry kept
# names it; a file already in place is never moved over). A pin the record names is never dropped while a file of it
# is there: one that doesn't verify refuses a fresh run (and, the run's own, a resume), and is otherwise kept and said,
# never taking a place; one that can't be read refuses; one whose two files are gone is dropped, said. At a resume
# every installed Square's own pin is checked: one gone in flight is copied from a point from before the run; with
# none, the run refuses before anything moves, naming the pin and the PC's folder that holds its copy and .sha256
# (put both back, then the same command). At rest, each refusal prints the restore of each pin
# onto a new Square under the release now running (two commands; changes since are lost); while a run is unfinished
# it prints the pins' paths only. An off-host pull copies pinned/ off the host.
# The stated limit: a release that turns unhealthy after `switched` is left by `rollback` when the previous release
# fits, else forward with pins by copy. The release running is not healthy when a long-running service of the set has
# failed or is restarting (systemd's own state, read for each, never taken as idle), or when the health check of what
# runs fails; that check takes at least 5 s (deploy/health.sh) and asks only services already running, never an idle
# socket-activated Square. A long-running service found failed or restarting is started again with the rest, its worker
# too. The set's jobs (Type=oneshot: each Square's recovery and Bank backup runs) are never started here: one whose last
# run failed is said and left to its timer; one running now refuses before anything is written. A start waiting in this
# run's own hold (a timer or a socket fired, a caller connected, or a reboot, while the set was held) has run nothing: it
# is neither a job at work nor unhealthy. At the lift, a long-running service's is served by the target release (its
# socket's queued callers with it, as deploy/hold.sh's hold promises); a job's is stopped (its timer runs it next); one
# on a Square another operation holds now is stopped, with its socket when it waits again (said, with the command that
# starts it once that operation has finished).
# Holds have an owner (deploy/hold.sh): this script's are "promote <the record's at>", placed when the set is quiesced
# and lifted only by `release`, under the per-Square locks. A Square another owner holds (a restore, a cutover, a
# recovery run, an install) is left to that owner, in a fresh run and at a resume alike (a recorded Square held since
# leaves the run in its one resume write): checked not running, never held, lifted or started here, its per-Square
# locks taken all the same, and said. A flag with no owner (an older hold.sh's) on a recorded unit refuses, with the
# manual step printed. Neither the owner's CLI (deploy/bin/tensorsquare) nor install.sh is held: don't run either while
# a switch is unfinished.
# The quiescence boundary: every TensorSquare service that runs code from src (Squares, workers, Banks, their backup
# and recovery jobs, and the host's gateway, Commons and embedder) is recorded (fsynced, with what ran) BEFORE anything
# stops, then held persistently, so neither a socket, a timer nor a reboot can start one while the code moves. Sockets
# keep their ports. Masks are left exactly as they were: this script sets and clears none. Nothing may still use the
# code, and no cutover, restore or recovery run may be in progress: their per-Square locks are held throughout. Then
# exactly what ran is started again and must be healthy.
# Never touches TensorBank, its tunnel, the firewall, SSH, Docker or cloudflared, nor the permissions of the cutover
# directory (its candidate repository stays readable by tensorsquare). TS_PROMOTE_BASE and TS_PROMOTE_PREFIX (trials
# only): another base directory (its own src, releases, config, cutover/state), and the units under another prefix
# (then the host's own services are not part of it). TS_PROMOTE_FAIL_AT (trials only) injects one fault.
set -euo pipefail
# QC-j1-r10-1: no PYTHON* setting from the caller reaches python3 here (PYTHONOPTIMIZE would drop checks, PYTHONPATH
# or PYTHONHOME would load other code): each is dropped at entry, as entrypoint.sh drops NODE_*.
for v in $(env | sed -n 's/^\(PYTHON[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
# QC-j1-r12-o10: no NODE_* setting from the caller reaches node here (NODE_OPTIONS would load other code).
for v in $(env | sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
cmd="${1:-}"
# QC-j1-r17 walk: the command's own argument, known before anything can refuse (a refusal prints the whole command).
ARG=; case "$cmd" in switch) ARG="${2:-}" ;; prepare) ARG="${2:-}${3:+ $3}" ;; esac
# QC-j1-r18-o3: a commit that isn't the full 40 characters is never printed back as a next step.
[ "$cmd" != switch ] || [[ "$ARG" =~ ^[0-9a-f]{40}$ ]] || NO_NEXT=1

TABLE=$(cat <<'T'
row  state         command                 condition                                                 verdict                                  next
t1   any           switch X, rollback      X not prepared, or not sound                              refused, unchanged                       prepare X
t2   none, rest    switch X                X runs now                                                refused, unchanged                       -
t3   none, rest    switch X                fits; the running release healthy                         fresh run, fresh pins                    -
t4   none, rest    switch X                fits; the running release not healthy (a long-running service failed or restarting, or its check fails)   fresh run, pins by copy   -
t5   none, rest    switch X                doesn't fit                                               refused, unchanged                       rollback (if allowed); forward; each pin's restore
t6   rest          rollback                the release before the last run fits, and doesn't run     fresh run, its pins carried              -
t7   none; rest on that release; a switch recorded but not started   rollback   -              refused, unchanged                       the recorded switch, if one
t8   rest          rollback                the release before the last run doesn't fit               refused, unchanged                       forward; each pin's restore
t9   flight        switch <its target>; rollback of a rollback      fits (the record's set, and what uses src since)   resume   -
t10  flight        switch X; rollback (to the release a switch left)   fits; the record holds a pin of its own for every Square of its set, or X's count equals floor   retarget, then resume   -
t11  flight        switch X; rollback (as above)    fits; a Square of the set has no verified pin of its own, and X migrates   retarget with pins by copy for those (a Square with no verified point is said), then resume   -
t12  flight        switch X; rollback (as t9-t11)   doesn't fit                                       refused, unchanged                       rollback (if allowed); forward; the pins' paths
t13  any run       -                       before any write: a busy lock, a socket not listening, a point that can't be taken, a plain src beside releases/<its HEAD>, a recorded pin that doesn't verify, a recorded unit held with no owner, a read that fails   refused, unchanged   the same command again (after its own step)
t14  flight        -                       the run's release isn't healthy at its end                exit 1, phase restarting                 rollback (if allowed); forward
states: none (no record); rest (switched, rolled_back, checkpointing: nothing has stopped); flight (quiescing, moving, restarting)
fits: X knows at least floor migrations, and every installed Square's database is at most X's count
T
)
if [ "$cmd" = table ]; then printf '%s\n' "$TABLE"; exit 0; fi
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
TS=/srv/tensorsquare
BASE="${TS_PROMOTE_BASE:-$TS}"
prefix="${TS_PROMOTE_PREFIX:-tensorsquare}"
[[ "$prefix" =~ ^[a-z][a-z0-9-]{1,20}$ ]] || { echo "bad TS_PROMOTE_PREFIX" >&2; exit 64; }
SRC=$BASE/src; REL=$BASE/releases; CUT=$BASE/cutover
SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/promote.sh"
say() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
NEXT=()   # the "next:" lines a refusal or a stop prints, each one `decide` allows now
# With none set, a switch or rollback's refusal or stop prints the same command again (a read that failed, a run cut
# off: decide takes it from there), unless NO_NEXT says the host is at rest with nothing to do (t2, t7).
row_text() { printf '%s\n' "$TABLE" | awk -v r="$1" '$1 == r' | sed -E 's/  +/ | /g; s/^[^|]*\| //'; }
die() {
  local n m=
  # J-r16 item 6: every switch or rollback says its row: a refusal before the verdict is t13, and so is one after it
  # that changed nothing (the verdict's own refusals excepted).
  if [ "$cmd" = switch ] || [ "$cmd" = rollback ]; then
    if [ -z "${ROW_SAID:-}" ]; then say "decide: t13 ($(row_text t13))" >&2; ROW_SAID=1
    elif [ -z "${ROW_FINAL:-}" ] && [ "$SOFAR" = "nothing changed" ]; then say "ends: t13 ($(row_text t13))" >&2; fi
  fi
  say "REFUSED: $*" >&2
  # A refusal that may pass on its own when run again (a read that failed, a run cut off) prints the same command; prepare
  # too (QC-j1-r16 gate), its definite refusals excepted (NO_NEXT).
  if [ "${#NEXT[@]}" = 0 ] && [ -z "${NO_NEXT:-}" ] && { [ "$cmd" = switch ] || [ "$cmd" = rollback ] || [ "$cmd" = prepare ]; }; then NEXT=("bash $SELF $cmd ${ARG:-}"); fi
  for n in "${NEXT[@]}"; do case "$n" in *"<"*">"*) m=1 ;; esac; done
  [ -z "$m" ] || echo "(each <…> in a next: line below is yours to fill in; <fixed commit> is the fix's full 40-character commit)" >&2
  for n in "${NEXT[@]}"; do if [ "$n" = "or:" ]; then echo "or:" >&2; else echo "next: $n" >&2; fi; done
  exit 1
}
as_ts() { sudo -u tensorsquare -H bash -c "$1"; }
# J consult 4, property 1: a step that fails without its own refusal still says so, with the same command again (a
# read that failed, a write that didn't land); never "nothing changed", since it may come after a write.
SOFAR="nothing changed"   # what a refusal says of the run so far; "rerun to resume" once the run has written
set -E
trap 'on_err $? $LINENO "$BASH_COMMAND"' ERR
on_err() { trap - ERR; die "a step failed (exit $1 at line $2: ${3:0:120}): rerun the same command"; }
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/health.sh"
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/hold.sh"
statefile=$CUT/state/promote.json

if [ "$cmd" = status ]; then
  # QC-j1-r16-13: a record that is there but can't be read is said, never "null".
  if [ -e "$statefile" ]; then rec=$(cat "$statefile") || { echo "couldn't read $statefile" >&2; exit 1; }; else rec=null; fi
  echo "{\"src\":\"$(readlink -f "$SRC" 2>/dev/null)\",\"symlink\":$([ -L "$SRC" ] && echo true || echo false),\"state\":$rec}"
  exit 0
fi

# Only root's own state and checkpoint folders are made here, and only if missing. The cutover directory itself (where
# the candidate repository lives, read by tensorsquare) is never created or re-permissioned by this script.
[ -d "$CUT" ] && [ ! -L "$CUT" ] || die "$CUT is missing (the candidate repository lives there)"
for d in "$CUT/state" "$CUT/checkpoints"; do [ -d "$d" ] || install -d -o root -g root -m 0700 "$d"; done
# QC-j1-r13-18 = o8: only flock's "held" (75) is another promotion; any other failure is said as such.
exec 9>"$CUT/state/promote.lock"; rc=0; flock -n -E 75 9 || rc=$?
# QC-j1-r17-14: printed with no next: line (the command's own argument isn't read yet): run it again when the other ends.
[ "$rc" = 0 ] || { NO_NEXT=1; [ "$rc" = 75 ] && die "another promotion is running: run this again when it has ended"; die "couldn't take promote.lock (flock exit $rc): $SOFAR"; }

# ---- the record, durably ----------------------------------------------------------------------------------------------
# st_get <key>: TS_PROMOTE_FAIL_AT=st-read:<key> (trials only) makes that key's read fail (QC-j1-r15-6). Every list is
# read into a variable whose status is checked, never as a word list.
st_get() { [ "${TS_PROMOTE_FAIL_AT:-}" != "st-read:$1" ] || return 1; python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); v=d.get(sys.argv[2]); print(" ".join(v) if isinstance(v,list) else ("" if v is None else v))' "$statefile" "$1"; }
st_phase() { if [ -f "$statefile" ]; then st_get phase; else echo none; fi; }
# st_write <phase> [key=value | key=@list...]: merged into the record, written to a temp file, fsynced, renamed, dir
# fsynced. A run's first write (checkpointing) starts a new record.
st_write() {
  python3 -I - "$statefile" "$@" <<'PY'
import json, os, sys
f, phase, *kv = sys.argv[1:]
d = json.load(open(f)) if os.path.exists(f) and phase != 'checkpointing' else {}
d['phase'] = phase
for item in kv:
    k, v = item.split('=', 1)
    d[k] = v[1:].split() if v.startswith('@') else v
tmp = f + '.tmp'
with open(tmp, 'w') as fh:
    json.dump(d, fh); fh.flush(); os.fsync(fh.fileno())
os.replace(tmp, f)
if os.environ.get('TS_PROMOTE_FAIL_AT') == 'record-fsync' and phase == 'checkpointing':
    sys.exit('trial: the folder flush after the record fails (injected)')
dfd = os.open(os.path.dirname(f), os.O_RDONLY); os.fsync(dfd); os.close(dfd)
PY
}
state_class() { # none | rest | flight. Its refusals (and own_pins' and decide's) say $SOFAR: advice calls them after a
  # run has changed things (J consult 4, property 2)
  local p; p=$(st_phase) || die "couldn't read the record: $SOFAR"
  case "$p" in none) echo none ;; quiescing|moving|restarting) echo flight ;; switched|rolled_back|checkpointing) echo rest ;;
    *) NO_NEXT=1; die "the record's phase is \"$p\", which this promote.sh doesn't know: $SOFAR; look at $statefile" ;; esac
}

# ---- what is promoted ----------------------------------------------------------------------------------------------
patterns=("$prefix@*.service" "$prefix-worker@*.service" "$prefix-bank@*.service" "$prefix-bank-backup@*.service" "$prefix-offsite@*.service")
[ "$prefix" = tensorsquare ] && patterns+=("tensor-gateway.service" "tensor-commons.service" "tensor-embed.service")
# Every loaded service that runs code from src, whatever its state, and every service a TensorSquare socket or timer
# would start (so one never activated yet is held too). QC-j1-r14-3: every systemd read is an assignment whose status
# is checked: a read that fails refuses the run, never a shorter set.
code_units() {
  local svc trg t trig all u st
  svc=$(systemctl list-units --all --no-legend --plain "${patterns[@]}") || die "couldn't list the units: $SOFAR"
  trg=$(systemctl list-units --all --no-legend --plain "$prefix@*.socket" "$prefix-bank-*@*.socket" "$prefix-*@*.timer") || die "couldn't list the units: $SOFAR"
  all=$(printf '%s\n' "$svc" | awk '{print $1}')
  for t in $(printf '%s\n' "$trg" | awk '{print $1}'); do
    trig=$(systemctl show -p Triggers --value "$t") || die "couldn't read what $t starts: $SOFAR"
    all+=$'\n'$(printf '%s\n' $trig)
  done
  for u in $(printf '%s\n' "$all" | sed -nE '/\.service$/p' | sed "/^$prefix-tunnel/d" | sort -u); do
    st=$(systemctl show -p LoadState --value "$u") || die "couldn't read $u's load state: $SOFAR"
    # (J-r21 item 7, QC-j1-r21-21: a unit in another load state, bad-setting or error, is the owner's to look at)
    case "$st" in loaded|masked) echo "$u" ;; not-found) ;; *) NO_NEXT=1; die "$u can't be loaded (LoadState $st): look at it (systemctl status $u): $SOFAR" ;; esac
  done
}
# The sockets and timers that start them (a held start leaves one failed: each that was listening is started again).
listeners() {
  local more=() out; [ "$prefix" = tensorsquare ] && more=("tensor-*.socket")
  out=$(systemctl list-units --all --no-legend --plain "$prefix@*.socket" "$prefix-bank-*@*.socket" "$prefix-*@*.timer" "${more[@]}") || die "couldn't list the sockets and timers: $SOFAR"
  printf '%s\n' "$out" | awk 'NF {print $1}' | sort -u
}
sockets_of() { # <service>: every socket that starts it (each listener whose Triggers names it; J-r21 item 4: a Bank has
  # two, install.sh's drop-in), one per line, or nothing
  local l trg lsn; lsn=$(listeners) || exit 1
  for l in $lsn; do
    case "$l" in *.socket) ;; *) continue ;; esac
    trg=$(systemctl show -p Triggers --value "$l") || die "couldn't read what $l starts: rerun to resume"
    case " $trg " in *" $1 "*) printf '%s\n' "$l" ;; esac
  done
}
ustate() { # <unit> [<my owner>] [<what is so far>]: its row in hold.sh's UNIT_TABLE, "<word> <type> <pid>" (J consult 5,
  # Q2: the one reading of a unit's state); a read that fails, or an answer no row matches, refuses (never a word)
  local st rc=0; st=$(unit_state "$1" "${2:-}") || rc=$?
  case "$rc" in
    0) printf '%s\n' "$st" ;;
    2) die "couldn't read $1's state: ${3:-$SOFAR}" ;;
    *) die "$1's state isn't one this promote.sh knows (systemctl show; hold.sh's UNIT_TABLE): ${3:-$SOFAR}" ;;
  esac
}
# Processes still using the code: their working directory, executable or an argument under it (this script excluded).
code_users() {
  python3 -I - "$1" <<'PY'
import os, sys
d = os.path.realpath(sys.argv[1]).rstrip('/') + '/'; lex = os.path.abspath(sys.argv[1]).rstrip('/') + '/'  # resolved and as written (QC4-8)
mine = set(); p = os.getpid()
while p > 1:
    mine.add(p)
    try: p = int(open(f'/proc/{p}/stat').read().rsplit(')', 1)[1].split()[1])
    except Exception: break
for pid in filter(str.isdigit, os.listdir('/proc')):
    if int(pid) in mine: continue
    try:
        cwd = os.readlink(f'/proc/{pid}/cwd') + '/'
        args = open(f'/proc/{pid}/cmdline', 'rb').read().split(b'\0')
    except Exception: continue
    try: parent = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[1]; pargs = open(f"/proc/{parent}/cmdline", "rb").read()
    except Exception: pargs = b""
    if any(b"/tensorsquare-hold/" in a for a in args) or b"/tensorsquare-hold/" in pargs: continue  # a held start waiting (deploy/hold.sh): no code of ours
    def under(p): return p.startswith(d) or p.startswith(lex) or (os.path.realpath(p).rstrip('/') + '/').startswith(d)
    if under(cwd) or any(under(a.decode(errors="replace")) for a in args if a.startswith(b"/")):
        print(pid, os.path.basename(args[0].decode(errors='replace')) if args else '')
PY
}
# QC-j1-r13-5: a Square's handle from any of its units (the Square, its worker, its Bank and their jobs), everywhere.
handles_of() { printf '%s\n' "$@" | sed -nE "s/^$prefix(-[a-z-]+)?@([a-z][a-z0-9-]*)\.(service|socket|timer)$/\2/p" | sort -u; }
# QC-j1-r14-4: every installed Square (its settings file and its database), loaded or not.
config_handles() {
  local f h
  for f in "$BASE/config"/*.env; do
    [ -f "$f" ] || continue; h=$(basename "$f" .env)
    [[ "$h" =~ ^[a-z][a-z0-9-]*$ ]] && [ -f "/var/lib/private/tensorsquare/$h/square.db" ] && echo "$h"
  done
  return 0
}
plain_src() { [ -d "$SRC" ] && [ ! -L "$SRC" ]; }
code_sha() { # the commit src runs now: its release's name, or a plain tree's HEAD; "none" while src is missing
  # QC-j1-r17-26: the link read in a checked assignment, and its name a 40-character commit.
  if [ -L "$SRC" ]; then local l n; l=$(readlink -f "$SRC") || return 1; n=$(basename "$l"); [[ "$n" =~ ^[0-9a-f]{40}$ ]] || return 1; printf '%s\n' "$n"
  elif [ -d "$SRC" ]; then as_ts "git -C '$SRC' rev-parse HEAD"; else echo none; fi
}
# The per-Square locks (cutover, restore and recovery runs take them), all held for the whole run.
take_locks() { # <units...>: taken before anything is recorded or changed; a busy Square refuses the whole promotion
  local h f fd
  for h in $(handles_of "$@"); do
    for f in "$TS/cutover/state/$prefix-$h.lock" "$TS/offsite/$h/.run.lock"; do
      [ -d "$(dirname "$f")" ] || continue
      # QC-j1-r12-19: only flock's "held" (75) is busy; any other failure is said as such.
      exec {fd}>>"$f"; rc=0; flock -n -E 75 "$fd" || rc=$?
      [ "$rc" = 0 ] || { NEXT=("bash $SELF $cmd ${ARG:-}"); [ "$rc" = 75 ] && die "$h is busy (a cutover, restore or recovery run holds $(basename "$f")): $SOFAR; try again when it finishes"; die "couldn't take $(basename "$f") for $h (flock exit $rc): $SOFAR"; }
    done
  done
}
# J consult 4: gather is the one reading of what uses src now, for a fresh run and a resume alike. Every read is a
# checked assignment. A Square any of whose units another owner holds is left to that owner: its units are checked not
# running, and are never held, lifted or started here (said). Sets G_UNITS, G_RAN (active services), G_LS (active
# sockets and timers), G_LEFT.
gather() { # [<this run's own hold owner>]
  local mine=${1:-} cu lsn u o os h t w p st lh=" " lo=
  cu=$(code_units) || exit 1
  for u in $cu; do
    os=$(hold_owners "$u") || die "couldn't read $u's hold flag: $SOFAR"   # QC-j1-r17-24: never taken as "no owner"
    o=$(printf '%s\n' "$os" | { grep -vxF "${mine:-promote -}" || true; } | head -n 1)
    [ -z "$o" ] || { lh+="$(handles_of "$u") "; lo+="$(handles_of "$u")=$o"$'\n'; }
  done
  G_UNITS=; G_LEFT=
  for u in $cu; do
    h=$(handles_of "$u")
    case "$lh" in *" $h "*) if [ -n "$h" ]; then
      st=$(ustate "$u") || exit 1
      [ "${st%% *}" != running ] || die "$u runs while another operation holds $h ($(printf '%s' "$lo" | sed -n "s/^$h=//p" | head -n 1)): $SOFAR; that operation's own command finishes it"
      G_LEFT+="$u "; continue; fi ;; esac
    G_UNITS+="$u "
  done
  lsn=$(listeners) || exit 1
  # J-r16 item 2 (QC-j1-r16-9 = o2): a service failed or restarting (systemd's state, read for each) isn't idle: the release
  # running isn't healthy (t4), and the service is recorded to be started again with the rest (a worker too).
  # J-r17 item 1 (QC-j1-r17-o1 = 5): only a long-running service is; the set's jobs (Type=oneshot: the recovery and Bank
  # backup runs) are never started here and never make the release unhealthy: one whose last run failed is said and left
  # to its timer; one running now refuses before anything is written.
  # J consult 5 (Q2; J-r18 item 1, QC-j1-r18-o1 = 3): each service's word from the one table. A start waiting in this run's
  # own hold (wait-mine) has run nothing: not a job at work, not unhealthy, never in running; quiesce's stop cancels it
  # (its socket may start it again: it waits), and release lifts it by its kind (J-r20 item 1).
  G_RAN=; G_SICK=; G_JOBS=; G_WAIT=
  for u in $G_UNITS; do
    [[ "$u" == *.service ]] || continue
    st=$(ustate "$u" "$mine") || exit 1; read -r w t p <<< "$st"
    case "$w" in
      idle) ;;
      running) [ "$t" = oneshot ] || G_RAN+="$u " ;;
      wait-mine) G_WAIT+="$u " ;;
      wait-other) die "$u is waiting in another operation's hold: $SOFAR" ;;
      failed|restarting) G_RAN+="$u "; G_SICK+="$u " ;;
      job-failed) G_JOBS+="$u " ;;
      job-work) NEXT=("bash $SELF $cmd ${ARG:-}"); die "$u (a job) is running now: $SOFAR; run this again once it has finished" ;;
    esac
  done
  G_LS=
  for u in $lsn; do
    h=$(handles_of "$u"); case "$lh" in *" $h "*) [ -n "$h" ] && continue ;; esac
    st=$(ustate "$u") || exit 1
    if [ "${st%% *}" = running ]; then G_LS+="$u "; fi
  done
  [ -z "$G_LEFT" ] || say "left to its own operation (held by another owner, not running; never held, lifted or started here): ${G_LEFT% }"
  [ -z "$G_SICK" ] || say "not healthy now (failed or restarting): ${G_SICK% }; each is started again with the rest"
  [ -z "$G_JOBS" ] || say "a job's last run failed: ${G_JOBS% }: said, not started here (its timer runs it again)"
  [ -z "$G_WAIT" ] || say "waiting in this run's own hold (started by its timer or socket, or at boot, meanwhile; it has run nothing): ${G_WAIT% }: the lift serves a service's, a job's is stopped"
}
# ---- releases and their counts of migrations -------------------------------------------------------------------------
square_schema() { # <handle>: its square.db's schema, read only
  python3 -I - "/var/lib/private/tensorsquare/$1/square.db" <<'PY'
import sqlite3, sys
try:
    v = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True).execute('SELECT COALESCE(MAX(version), 0) FROM schema_migrations').fetchone()[0]
except Exception:
    sys.exit(1)
print(int(v))
PY
}
schema_of_build() { # <release folder>: the count of migrations its built code applies to a new database, in memory
  as_ts ". $TS/toolchain/env.sh && cd '$1/apps/square-server' && node --input-type=module -e \"const m = await import('./dist/db.js'); console.log(m.openDb(':memory:').prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v)\""
}
release_schema() { # <sha>: the release's own count, from its .schema (written at prepare, or now from its built code)
  local r="$REL/$1" n
  # QC-j1-r13-7 = o2: a host's first promotion: src is still a plain tree at <sha> (not yet releases/<sha>), and is it.
  if [ ! -d "$r" ] && plain_src; then local pc; pc=$(code_sha) || return 1; [ "$pc" != "$1" ] || r=$SRC; fi
  # (J-r21 item 7, QC-j1-r21-16: the running plain tree's count is always its build's, never a .schema found there)
  if [ "$r" = "$SRC" ]; then n=$(schema_of_build "$r") && [[ "$n" =~ ^[0-9]{1,9}$ ]] || return 1; printf '%s\n' "$n"; return 0; fi
  if [ ! -f "$r/.schema" ]; then
    n=$(schema_of_build "$r") && [[ "$n" =~ ^[0-9]{1,9}$ ]] || return 1
    printf '%s\n' "$n" > "$r/.schema" || return 1
    if [ -d "$r/.git/info" ]; then grep -qx /.schema "$r/.git/info/exclude" 2> /dev/null || echo /.schema >> "$r/.git/info/exclude"; fi
  fi
  IFS= read -r n < "$r/.schema" && [[ "$n" =~ ^[0-9]{1,9}$ ]] || return 1   # QC-j1-r18-14: at most 9 digits
  printf '%s\n' "$n"
}
count_of() { release_schema "$1" || die "couldn't tell how many migrations $1 knows (its .schema): $SOFAR"; }
checked_count() { # <sha>: QC-j1-r20-6: a release's count as a floor takes it, its kept .schema checked against its build
  local n b; n=$(count_of "$1") || exit 1
  if [ -f "$REL/$1/.schema" ]; then
    b=$(schema_of_build "$REL/$1") && [[ "$b" =~ ^[0-9]{1,9}$ ]] || die "couldn't read releases/$1's count of migrations from its build: $SOFAR"
    [ "$b" = "$n" ] || { NO_NEXT=1; die "releases/$1, a release the record names, has a .schema of $n and its build knows $b: $SOFAR; look at releases/$1/.schema"; }
  fi
  printf '%s\n' "$n"
}
running_count() { # <sha>: QC-j1-r19-9: the running release's count as the floor takes it: its kept .schema checked
  # against its build, as sound checks a target's (a mismatch refuses: the release running isn't rebuilt under running
  # code, so the file is the owner's to look at)
  local n b; n=$(count_of "$1") || exit 1
  if [ -f "$REL/$1/.schema" ]; then
    b=$(schema_of_build "$REL/$1") && [[ "$b" =~ ^[0-9]{1,9}$ ]] || die "couldn't read releases/$1's count of migrations from its build: $SOFAR"
    [ "$b" = "$n" ] || { NO_NEXT=1; die "releases/$1, the release running, has a .schema of $n and its build knows $b: $SOFAR; look at releases/$1/.schema (the release running isn't rebuilt under running code)"; }
  fi
  printf '%s\n' "$n"
}
# The record's floor (I5 by release): the highest count of any release that has started here. With no record, the
# running release's count; a record from an older promote.sh (no floor) takes the higher count of its two releases.
rec_floor() {
  local f a b
  local c pv tg
  if [ ! -f "$statefile" ]; then c=$(code_sha) || die "can't read the running code's commit: $SOFAR"; count_of "$c"; return; fi
  f=$(st_get floor) || die "couldn't read the record's floor: $SOFAR"
  # QC-j1-r17-11: a floor that isn't a count is a record edited by hand: refused, nothing to run again until it is fixed.
  if [ -n "$f" ]; then [[ "$f" =~ ^[0-9]{1,9}$ ]] || { NO_NEXT=1; die "couldn't read the record's floor (\"$f\" isn't a count): $SOFAR; look at $statefile"; }; echo "$f"; return; fi
  pv=$(st_get previous) && tg=$(st_get target) || die "couldn't read the record: $SOFAR"
  a=$(checked_count "$pv") || exit 1; b=$(checked_count "$tg") || exit 1   # (J-r20 item 7, QC-j1-r20-6)
  if [ "$a" -ge "$b" ]; then echo "$a"; else echo "$b"; fi
}
max() { if [ "$1" -ge "$2" ]; then echo "$1"; else echo "$2"; fi; }
fits() { # <X> <units...>: 0 when X knows at least floor migrations and opens every installed Square's database; sets
  # FIT_WHY. A read that fails refuses (never "fits").
  local x=$1 n fl hs h v; shift
  n=$(count_of "$x") || exit 1; fl=$(rec_floor) || exit 1
  # (and never below the running release's own count, as run_fresh's floor takes it. QC-post-ship-5
  # = O1: at rest only. In flight src may be the target, not started yet, or gone between a first switch's rename and
  # its link; the record's floor already holds the count the run began with: run_fresh wrote it)
  local sc fc fr; sc=$(state_class) || exit 1
  if [ "$sc" != flight ]; then
    fc=$(code_sha) || die "can't read the running code's commit: $SOFAR"; fr=$(running_count "$fc") || exit 1; fl=$(max "$fl" "$fr")
  fi
  if [ "$n" -lt "$fl" ]; then FIT_WHY="$x knows $n migrations, and a release that knows $fl has started here: no going back below that on this install (I5, by release)"; return 1; fi
  hs=$( { handles_of "$@"; config_handles; } | sort -u)
  for h in $hs; do
    v=$(square_schema "$h") && [[ "$v" =~ ^[0-9]{1,9}$ ]] || die "couldn't read the schema of $h's database: $SOFAR"
    [ "$v" -le "$n" ] || { FIT_WHY="$x can't open $h's database (schema $v; it knows $n)"; return 1; }
  done
}
# QC-j1-r15-10: the built entry point of every process the units run (the Square, its worker, the Bank and its backup,
# the host's gateway, Commons and embedder).
# QC-j1-r16-10: the Square's CLI too (recovery.sh runs it for every point and restore).
ENTRY_POINTS="apps/square-server/dist/main.js apps/square-server/dist/cli.js apps/worker/dist/main.js bank/apps/server/dist/main.js bank/apps/server/dist/cli.js apps/gateway/dist/main.js apps/commons/dist/main.js apps/embed/dist/main.js"
verify_release() { # <sha> [folder]: QC4-9: the release is what its name says, not merely marked: its marker, HEAD and a
  # clean tree, and every process's built code
  local r="${2:-$REL/$1}"
  [ "$(cat "$r/.promoted-build" 2>/dev/null)" = "$1" ] || die "releases/$1: its marker does not name $1"
  local hd; hd=$(as_ts "git -C '$r' rev-parse HEAD") || die "couldn't read releases/$1's HEAD (git rev-parse failed)"
  [ "$hd" = "$1" ] || die "releases/$1 is not at $1"
  # QC-j1-r14-20: a status that can't be read is never "clean".
  local st; st=$(as_ts "git -C '$r' status --porcelain") || die "couldn't read releases/$1's status (git status failed)"
  [ -z "$st" ] || die "releases/$1 has local changes"
  local e; for e in $ENTRY_POINTS; do [ -f "$r/$e" ] || die "releases/$1 is not built ($e is missing)"; done
  # QC-j1-r16-27: its count of migrations, when kept, is a count (a damaged one makes it unsound: prepare rebuilds it).
  if [ -e "$r/.schema" ]; then local n; { IFS= read -r n < "$r/.schema" && [[ "$n" =~ ^[0-9]{1,9}$ ]]; } || die "releases/$1's .schema isn't a count of migrations"; fi
}
plain_clean() { # QC-j1-r14-20: a plain src's status read in a checked assignment, never "clean" by default
  local st; st=$(as_ts "git -C '$SRC' status --porcelain") || die "couldn't read the running code's status (git status failed): $SOFAR"
  [ -z "$st" ] || die "the running code has uncommitted changes: refusing to promote over it"
}
sound() { # <sha>: a prepared release that verifies, or the plain src at it; says why not on stderr
  if [ -f "$REL/$1/.promoted-build" ]; then
    ( verify_release "$1" ) || return 1
    # QC-j1-r18-5: its kept count is its build's (else t1: prepare rebuilds it).
    if [ -f "$REL/$1/.schema" ]; then
      local kn bn; IFS= read -r kn < "$REL/$1/.schema" || { echo "couldn't read releases/$1's .schema" >&2; return 1; }
      bn=$(schema_of_build "$REL/$1") && [[ "$bn" =~ ^[0-9]{1,9}$ ]] || { echo "couldn't read releases/$1's count of migrations from its build" >&2; return 1; }
      [ "$kn" = "$bn" ] || { echo "releases/$1's .schema says $kn, and its build knows $bn" >&2; return 1; }
    fi
    return 0
  fi
  if plain_src; then
    local pc; pc=$(code_sha) || { echo "couldn't read the running code's commit (git rev-parse failed)" >&2; return 1; }
    if [ "$pc" = "$1" ]; then ( plain_clean; for e in $ENTRY_POINTS; do [ -f "$SRC/$e" ] || die "the running code is not built ($e is missing)"; done ) || return 1; return 0; fi
  fi
  echo "releases/$1 isn't prepared" >&2; return 1
}

# ---- pins (QC-j1-r12-1 .. QC-j1-r15; two generations, j1-r15) ---------------------------------------------------------
pin_ok() { # <bundle>: QC-j1-r14-19: its .sha256 is one line naming this bundle, and its digest is the bundle's. 1: it
  # doesn't verify (or isn't there); 2: it couldn't be read (J-r16 item 1: never taken as "doesn't verify")
  local f=$1 want name got
  [ -f "$f" ] && [ -f "$f.sha256" ] || return 1
  local n; n=$(wc -l < "$f.sha256") || return 2   # QC-j1-r17-13: a read that fails is 2, never "doesn't verify"
  [ "$n" = 1 ] || return 1
  read -r want name < "$f.sha256" || return 2
  [ "$name" = "$(basename "$f")" ] || [ "$name" = "*$(basename "$f")" ] || return 1
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || return 1
  got=$(sha256sum "$f") || return 2
  [ "${got%% *}" = "$want" ]
}
# ---- the pin ledger (J consult 5, Q1) ------------------------------------------------------------------------------
# The record's one key `pins`: an entry per Square and generation, "<handle>:<gen>:<how>:<path>". gen is the `at` of the
# run that made it; how is run (its own recovery point, taken before anything stopped), copy (a verified rotating point
# copied) or none (said: no verified point; path "-"). Per Square the entries rank by gen, none not counted. An entry
# leaves only by rank (two kept per Square, only past checkpointing, only for a Square whose own entry verifies), or
# when its bundle and sidecar are both gone (said); never while a file of it is there: one there that fails, or that
# can't be read, refuses (t13), in a fresh run and at a resume alike.
ledger() { # the record's entries, one a line. The one reader of older records: points, switch_points and prior_points
  # (gen: at, switch_at, prior_at) become entries; a record with none of them (one from before pins were recorded) has none
  python3 -I - "$statefile" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except FileNotFoundError:
    sys.exit(0)
except Exception:
    sys.exit(1)
if 'pins' in d:
    for e in d['pins']:
        print(e)
else:
    for key, gk in (('prior_points', 'prior_at'), ('switch_points', 'switch_at'), ('points', 'at')):
        g = d.get(gk) or '0'
        for e in d.get(key) or []:
            h, p = e.split(':', 1)
            print(f'{h}:{g}:run:{p}')
PY
}
ent_state() { # <path>: ok | gone (its bundle and sidecar both gone) | bad (there, doesn't verify) | unread (couldn't be read)
  local rc=0
  if [ ! -e "$1" ] && [ ! -e "$1.sha256" ]; then echo gone; return; fi
  pin_ok "$1" || rc=$?
  case "$rc" in 0) echo ok ;; 2) echo unread ;; *) echo bad ;; esac
}
ent_refuse() { # <path> <state> [so far]: the refusal for an entry there that fails or can't be read (never dropped)
  die "the pinned point $1 the record names $([ "$2" = unread ] && echo "couldn't be read" || echo "doesn't verify"): ${3:-$SOFAR} (it is left as it is: look at it, then run the same command again)"
}
ranked() { # <entries...>: the given entries of one Square that hold a point, newest gen first
  printf '%s\n' "$@" | awk -F: 'NF >= 4 && $3 != "none"' | sort -t: -k2,2r
}
pins_of() { # <handle> [rank]: the paths of its entries in the record that hold a point and verify, newest first (or only
  # that rank); 1: none; 2: the record, or a pin of it, can't be read (QC-j1-r16-13: never "none")
  local all e h g w p n=0 out= hit= rc rk; all=$(ledger) || return 2
  # shellcheck disable=SC2086
  rk=$(ranked $all) || return 2   # (J-r22 item 2: a ranking that fails is a read that failed)
  while IFS= read -r e; do
    [ -n "$e" ] || continue
    IFS=: read -r h g w p <<< "$e"; [ "$h" = "$1" ] || continue
    n=$((n + 1)); [ -z "${2:-}" ] || [ "$n" = "$2" ] || continue
    rc=0; pin_ok "$p" || rc=$?
    [ "$rc" != 2 ] || return 2   # (a read that fails is never "doesn't verify")
    [ "$rc" != 0 ] || { out+="$p"$'\n'; hit=1; }
  done <<< "$rk"
  [ -n "$hit" ] || return 1
  printf '%s' "$out"
}
pinned_of() { pins_of "$1" 1; }
prior_of() { pins_of "$1" 2; }
newest_of() { # <handle>: the bundle its last recovery run made (status.json's "newest", written by that run), or nothing
  python3 -I - "$TS/offsite/$1/status.json" <<'PY'
import json, re, sys
try:
    n = json.load(open(sys.argv[1])).get('newest') or ''
except FileNotFoundError:
    n = ''
except Exception:
    sys.exit(1)
if n and not re.fullmatch(r'[0-9]{8}T[0-9]{6}Z\.tar\.gpg', n):
    sys.exit(1)
print(n)
PY
}
flush_up() { # <file...>: QC-j1-r13-9: each file, then the first one's folder and every folder above it up to /
  local f d; for f; do sync "$f" || return 1; done
  d=$(dirname "$1"); while :; do sync "$d" || return 1; [ "$d" = / ] && return 0; d=$(dirname "$d"); done
}
stage_pin() { # <stamp> <handle> <bundle name>: that point into offsite/<h>/pinned/.new-<stamp>/; prints "<h>:<final path>"
  local ts=$1 h=$2 after=$3 k n d
  # QC-j1-r13-1 = o1, -9: into pinned/.new-<stamp>/ first, each file through a .part, both flushed with every folder up to
  # /; it moves into place (and the oldest generation goes) only once the record names it.
  d="$TS/offsite/$h/pinned"; n="$d/.new-$ts"
  install -d -o root -g root -m 0700 "$d" "$n" || die "couldn't make $n: $SOFAR"
  for k in "$after" "$after.sha256"; do
    cp -p "$TS/offsite/$h/$k" "$n/.$k.part" && mv "$n/.$k.part" "$n/$k" || die "couldn't pin $h's recovery point into $n: $SOFAR"
  done
  flush_up "$n/$after" "$n/$after.sha256" || die "couldn't flush $h's pin in $n: $SOFAR"
  # QC-j1-r14-1 = o3: the staged copy itself checked against its source's digest before anything is recorded.
  pin_ok "$n/$after" || die "$h's pin in $n doesn't match its source: $SOFAR"
  printf '%s:%s\n' "$h" "$d/$after"
}
age_of() { # <stamp>: how long ago, in words
  python3 -I -c 'import datetime as d, sys; t = d.datetime.strptime(sys.argv[1][:16], "%Y%m%dT%H%M%SZ").replace(tzinfo=d.timezone.utc); m = int((d.datetime.now(d.timezone.utc) - t).total_seconds() // 60); print(f"{m // 60} h {m % 60} min" if m >= 60 else f"{m} min")' "$1"
}
copy_pin() { # <stamp> <handle> [<before>]: QC-j1-r15-5 and the owner's decision j1-r15 (b): its newest verified rotating
  # point, pinned by copy (no run); its stamp and age said, and that writes since then aren't in it. J-r16 item 5
  # (QC-j1-r16-7): the points are tried newest first, and the first that verifies is taken; one that can't be read
  # refuses (never "none"). J consult 5 (QC-j1-r18-6): only a point stamped before <before> (a run's at: a later point
  # may hold the new release's data). 3 when it has none.
  local ts=$1 h=$2 before=${3:-} b n all=() i rc
  for b in "$TS/offsite/$h"/*.tar.gpg; do n=$(basename "$b"); [[ "$n" =~ ^[0-9]{8}T[0-9]{6}Z\.tar\.gpg$ ]] && [ -f "$b" ] || continue; [ -z "$before" ] || [[ "${n%.tar.gpg}" < "$before" ]] || continue; all+=("$n"); done
  for (( i = ${#all[@]} - 1; i >= 0; i-- )); do
    rc=0; pin_ok "$TS/offsite/$h/${all[i]}" || rc=$?
    [ "$rc" != 2 ] || die "couldn't read $h's recovery point ${all[i]}: $SOFAR"
    [ "$rc" = 0 ] || { say "$h: its recovery point ${all[i]} doesn't verify; an older one is tried" >&2; continue; }
    say "$h: pinned by copy from its newest verified recovery point, ${all[i]%.tar.gpg} ($(age_of "${all[i]}") old): writes since then aren't in it" >&2
    stage_pin "$ts" "$h" "${all[i]}"; return 0
  done
  return 3
}
newest_point() { # <handle>: its newest rotating point's stamp (said for a Square with none to pin), or "none"
  local b n last=none; for b in "$TS/offsite/$1"/*.tar.gpg; do n=$(basename "$b"); [[ "$n" =~ ^[0-9]{8}T[0-9]{6}Z\.tar\.gpg$ ]] && last=${n%.tar.gpg}; done; echo "$last"
}
pin_points() { # <stamp> <run|copy> <units...>: each Square's pin into offsite/<h>/pinned/.new-<stamp>/; prints its ledger
  # entry "<h>:<stamp>:<run|copy|none>:<final path>". run: a new point taken now (recovery.sh run, the release running);
  # copy: the newest verified one
  local ts=$1 how=$2 h b e rc before after again why_note set_hs; shift 2
  set_hs=" $(handles_of "$@" | tr '\n' ' ') "
  for h in $(handles_of "$@"); do
    if [ "$how" = copy ]; then e=$(copy_pin "$ts" "$h") || die "$h has no verified recovery point to pin by copy: $SOFAR"; printf '%s:%s:copy:%s\n' "$h" "$ts" "${e#*:}"; continue; fi
    # J-r16 item 6: the next step is the command alone; how to see why is a note of its own.
    again="bash $SELF $cmd ${ARG:-}"
    why_note="if it fails the same way again, TS_UNIT_PREFIX=$prefix TS_SRC=$SRC bash $SRC/deploy/recovery.sh run $h, run on its own, says why"
    before=$(newest_of "$h") || die "couldn't read $TS/offsite/$h/status.json before $h's recovery point: $SOFAR"
    TS_UNIT_PREFIX=$prefix TS_SRC=$SRC bash "$SRC/deploy/recovery.sh" run "$h" >&2 || { NEXT=("$again"); say "$why_note" >&2; die "couldn't take $h's recovery point before the switch: $SOFAR"; }
    # QC-j1-r13-8: the bundle this run made (its own record), never the newest by mtime.
    after=$(newest_of "$h") || die "couldn't read $TS/offsite/$h/status.json after $h's recovery point: $SOFAR"
    [ -n "$after" ] && [ "$after" != "$before" ] || { NEXT=("$again"); say "$why_note" >&2; die "$h's recovery run named no new point (status.json): $SOFAR"; }
    b="$TS/offsite/$h/$after"
    pin_ok "$b" || { NEXT=("$again"); say "$why_note" >&2; die "$h's recovery point $after can't be checked (its .sha256 must name it and match): $SOFAR"; }
    e=$(stage_pin "$ts" "$h" "$after") || exit 1; printf '%s:%s:run:%s\n' "$h" "$ts" "${e#*:}"
  done
  # An installed Square with no unit loaded isn't running, so no point can be taken for it: pinned by copy, or said.
  for h in $(config_handles); do
    case "$set_hs" in *" $h "*) continue ;; esac
    rc=0; e=$(copy_pin "$ts" "$h") || rc=$?
    case "$rc" in
      0) printf '%s:%s:copy:%s\n' "$h" "$ts" "${e#*:}" ;;
      3) say "$h is installed with no unit loaded and has no verified recovery point (newest: $(newest_point "$h")): it has no pinned point for this switch" >&2; printf '%s:%s:none:-\n' "$h" "$ts" ;;
      *) exit 1 ;;
    esac
  done
}
drop_new_pins() { # a refusal before the record: only this run's .new folders, and only once the record is read and names
  # another run, or there is none (QC-j1-r14-10, QC-j1-r15-7); an unreadable record keeps them (a resume settles them)
  local a n
  if [ -f "$statefile" ]; then
    # (a folder kept is named, never left unsaid)
    a=$([ "${TS_PROMOTE_FAIL_AT:-}" != trap-read ] && st_get at 2> /dev/null) || {
      for n in ${NEW_PINS:-}; do [ ! -d "$n" ] || say "$n is kept: the record couldn't be read to say whose it is; the next switch removes it" >&2; done
      return 0; }
    [ "$a" != "${NEW_AT:-}" ] || return 0
  fi
  # J-r21 item 6 (QC-j1-r21-8): never a staging folder holding the other member of a pair already half in place (a
  # resume's own, cut off between its two moves): the same command finishes it from there
  local d f b o k
  for n in ${NEW_PINS:-}; do
    d=${n%/*}; k=
    for f in "$n"/*; do
      [ -e "$f" ] || continue; b=${f##*/}
      case "$b" in *.sha256) o=${b%.sha256} ;; *) o=$b.sha256 ;; esac
      [ ! -e "$d/$o" ] || [ -e "$n/$o" ] || k=1
    done
    # (J-r22 item 2, QC-j1-r22-o3: only a resume's own folder; in a fresh run that member may be an older generation's
    # file of the same name, and a new stamp never finishes it)
    if [ -n "$k" ] && [ "${NEW_AT:-}" != "${NEW_AT#x-}" ]; then say "$n is kept: a pin half in place (its other member is there); the same command finishes it" >&2; continue; fi
    rm -rf "$n"
  done
}
place_pins() { # <stamp> <ledger entries...>: staged pins (offsite/<h>/pinned/.new-<stamp>/) moved into place, flushed.
  # Each file is moved whole (a rename). J-r19 item 1 (QC-j1-r19-o1 = 1, -3): a file already in place is never moved
  # over: one with the staged file's digest is the same point (the staged copy goes); one that differs, or fails to be
  # read, refuses (look at it).
  local ts=$1 e h g w p d n f a b; shift
  for e; do
    IFS=: read -r h g w p <<< "$e"; [ "$w" != none ] || continue; d=$(dirname "$p"); n="$d/.new-$ts"
    [ -d "$n" ] || continue
    for f in "$(basename "$p")" "$(basename "$p").sha256"; do   # (J-r20 item 4: the bundle first, its .sha256 last)
      [ -e "$n/$f" ] || continue
      if [ -e "$d/$f" ]; then
        a=$(sha256sum < "$n/$f") && b=$(sha256sum < "$d/$f") || die "couldn't read $d/$f to compare it with $h's staged pin: rerun the same command"
        [ "$a" = "$b" ] || { NO_NEXT=1; die "$d/$f is already there and isn't the point $h's pin copies (its digest differs): look at it; nothing was moved over it"; }
        rm -f "$n/$f"; continue
      fi
      mv "$n/$f" "$d/$f" || die "couldn't move $h's pin into $d: rerun the same command to finish"
    done
    rmdir "$n" 2> /dev/null || true
    sync "$d" || die "couldn't flush $d: rerun the same command to finish"
  done
}
finish_pair() { # <pin path> <stamp>: a pair cut off half placed (J-r20 item 4), finished from its staging folder
  local p=$1 n d f a b; d=$(dirname "$p"); n="$d/.new-$2"
  for f in "$(basename "$p")" "$(basename "$p").sha256"; do
    [ -e "$n/$f" ] || continue
    if [ -e "$d/$f" ]; then
      a=$(sha256sum < "$n/$f") && b=$(sha256sum < "$d/$f") || die "couldn't read $d/$f to compare it with its staged copy: nothing more changed"
      [ "$a" = "$b" ] || { NO_NEXT=1; die "$d/$f is there and isn't its staged copy (its digest differs): look at it; nothing more changed"; }
      rm -f "$n/$f"
    else mv "$n/$f" "$d/$f" || die "couldn't move $n/$f into place: nothing more changed"; fi
  done
  rmdir "$n" 2> /dev/null || true
  sync "$d" || die "couldn't flush $d: nothing more changed"
}
settle_pins() { # <stamp> [strict]: once the record names them, this run's own entries (gen <stamp>) into place, flushed
  # and verified: one that doesn't verify refuses. In a fresh switch ("strict") every Square of the set needs its own;
  # on a resume, past checkpointing, the oldest generations go (retire_pins). J-r17 item 4 (QC-j1-r17-1): a fresh run
  # retires nothing here: its record is still in checkpointing, and a switch stopped there never happened.
  local all e h g w p us
  all=$(ledger) || die "couldn't read this run's pinned points from its record: rerun the same command"
  # shellcheck disable=SC2086
  place_pins "$1" $(printf '%s\n' "$all" | awk -F: -v g="$1" '$2 == g')
  while IFS= read -r e; do
    [ -n "$e" ] || continue
    IFS=: read -r h g w p <<< "$e"; [ "$g" = "$1" ] && [ "$w" != none ] || continue
    pin_ok "$p" || { NEXT=("bash $SELF $cmd ${ARG:-}"); die "the pinned point for $h ($p) doesn't verify after its move: rerun the same command (the earlier pins are still on disk)"; }
  done <<< "$all"
  [ "${2:-}" = strict ] || retire_pins
  if [ "${2:-}" = strict ] && [ "$(st_get kind)" = switch ]; then
    us=$(st_get units) || die "couldn't read this run's units from its record: nothing has stopped (phase checkpointing)"
    # shellcheck disable=SC2086
    for h in $(handles_of $us); do
      printf '%s\n' "$all" | awk -F: -v h="$h" -v g="$1" '$1 == h && $2 == g && $3 != "none"' | grep -q . || { NEXT=("bash $SELF $cmd ${ARG:-}"); die "$h has no pinned point in place for this switch: nothing has stopped (phase checkpointing)"; }
    done
  fi
}
retire_pins() { # past checkpointing, per Square (J consult 5; J-r19 items 1, 2, 4). When the run's own entry (this
  # run's gen) verifies, places are kept by file: the run's own file first (whatever the clock says of the gens), then
  # the newest other entries that verify, until two distinct files are kept; every entry naming a kept file stays (two
  # entries on one file hold one place). An entry there that fails to verify is kept and said, never taking a place; one
  # that can't be read refuses; one whose two files are gone is dropped and said, whether or not the Square has an
  # entry of its own (a rollback's carried entries included). The record first (one write), then each file no kept
  # entry names, then any file there no entry names.
  local all at p e h g w f x pt st s2 kf kn kmin keep ret= drop= new= d c
  p=$(st_phase) && at=$(st_get at) && all=$(ledger) || die "couldn't read this run's pinned points from its record: rerun to resume"
  [ "$p" != checkpointing ] || return 0
  # J-r22 item 2 (QC-j1-r22-7): every read before any decision, each a checked assignment looped over with a
  # here-string (never a process substitution, whose failure is lost): a read that fails retires nothing.
  local hs mine rk nones dirs
  hs=$(printf '%s\n' "$all" | cut -d: -f1 | sort -u) || die "couldn't list the record's Squares: nothing retired: rerun to resume"
  for h in $hs; do
    [ -n "$h" ] || continue
    pt=$(printf '%s\n' "$all" | awk -F: -v h="$h" -v g="$at" '$1 == h && $2 == g && $3 != "none" {print $4; exit}') || die "couldn't read $h's own pin from the record: nothing retired: rerun to resume"
    mine=$(printf '%s\n' "$all" | awk -F: -v h="$h" '$1 == h') || die "couldn't read $h's pins from the record: nothing retired: rerun to resume"
    nones=$(printf '%s\n' "$mine" | awk -F: '$3 == "none"') || die "couldn't read $h's pins from the record: nothing retired: rerun to resume"
    # (the gate, j1-r18: a read of the run's own pin that fails refuses, never "it doesn't verify")
    st=1; [ -z "$pt" ] || { st=0; pin_ok "$pt" || st=$?; }
    [ "$st" != 2 ] || ent_refuse "$pt" unread "rerun to resume"
    kf=" "; kn=0
    if [ "$st" = 0 ]; then
      kf+="$pt "; kn=1
      # shellcheck disable=SC2086
      rk=$(ranked $mine) || die "couldn't rank $h's pins: nothing retired: rerun to resume"
      while IFS= read -r e; do
        [ -n "$e" ] && [ "$kn" -lt 2 ] || continue
        IFS=: read -r x g w f <<< "$e"
        case "$kf" in *" $f "*) continue ;; esac
        s2=$(ent_state "$f"); [ "$s2" != unread ] || ent_refuse "$f" unread "rerun to resume"
        [ "$s2" = ok ] || continue
        kf+="$f "; kn=$((kn + 1))
      done <<< "$rk"
    fi
    kmin=
    while IFS= read -r e; do
      [ -n "$e" ] || continue
      IFS=: read -r x g w f <<< "$e"
      [ "$w" != none ] || continue
      case "$kf" in *" $f "*) new+="$e "; { [ -z "$kmin" ] || [[ "$g" < "$kmin" ]]; } && kmin=$g; continue ;; esac
      s2=$(ent_state "$f"); [ "$s2" != unread ] || ent_refuse "$f" unread "rerun to resume"
      case "$s2" in
        gone) say "the pinned point $f the record names is gone: dropped"; drop+="$e " ;;
        bad) new+="$e "; say "the pinned point $f doesn't verify: it is kept (look at it)" ;;
        *) if [ "$st" = 0 ]; then ret+="$f "; else new+="$e "; fi ;;
      esac
    done <<< "$mine"
    # A "none" of a generation the kept places reach (or of a Square with no place of its own) stays.
    while IFS= read -r e; do
      [ -n "$e" ] || continue
      IFS=: read -r x g w f <<< "$e"
      if [ "$st" != 0 ] || [ -z "$kmin" ] || ! [[ "$g" < "$kmin" ]]; then new+="$e "; else drop+="$e "; fi
    done <<< "$nones"
  done
  # (the folders the sweep looks in, read before the record is written)
  # shellcheck disable=SC2086
  dirs=$(printf '%s\n' $new | awk -F: '$3 != "none" {print $4}' | xargs -r -n1 dirname | sort -u) || die "couldn't list the pins' folders: nothing retired: rerun to resume"
  # shellcheck disable=SC2086
  [ -z "$ret$drop" ] || st_write "$p" pins="@$new"
  # Only a file no kept entry names leaves (J-r19 item 1: a file two generations share stays while one of them does).
  for f in $ret; do case " $new " in *":$f "*) continue ;; esac; rm -f "$f" "$f.sha256"; done
  # A file there that no entry names (a copy placed before a write that never came; a staging folder) goes too.
  for d in $dirs; do
    for f in "$d"/* "$d"/.new-*; do
      [ -e "$f" ] || continue
      case " $new " in *":$f "*|*":${f%.sha256} "*) continue ;; esac
      rm -rf "$f"
    done
    sync "$d" || true
  done
}
say_points() { # on a resume or a retarget: the record's pins, said (never refused: a new pin now would hold migrated data)
  local h p us rc
  us=$(st_get units) || die "couldn't read the record's units: rerun the same command"
  # shellcheck disable=SC2086
  for h in $(handles_of $us); do
    rc=0; p=$(pinned_of "$h") || rc=$?
    case "$rc" in
      0) say "the pinned point for $h: $p" ;;
      2) say "couldn't read the record's pins for $h (promote.sh status shows the record)" ;;
      *) say "no pinned point is recorded for $h in this run" ;;
    esac
    rc=0; p=$(prior_of "$h") || rc=$?
    case "$rc" in
      0) say "the previous switch's pinned point for $h: $p" ;;
      2) say "couldn't read the record's previous pins for $h (promote.sh status shows the record)" ;;
    esac
  done
}
listening_or_refuse() { # <units...>: QC-j1-r13-2 = o4: the point's run stops and starts each Square through its socket,
  # so a Square loaded but not listening is refused before any point is taken, named, with the command that starts it
  local h st
  for h in $(handles_of "$@"); do
    st=$(ustate "$prefix@$h.socket") || exit 1
    if [ "${st%% *}" = running ]; then continue; fi
    NEXT=("systemctl start $prefix@$h.socket" "bash $SELF $cmd ${ARG:-}")
    die "$h's Square is loaded but not listening ($prefix@$h.socket isn't active), and the recovery point taken before the switch needs it listening: $SOFAR"
  done
}
port_of() { local o; o=$(systemctl show -p Listen --value "$1") || die "couldn't read $1's port: $SOFAR"; printf '%s\n' "$o" | sed -nE 's/.*:([0-9]+) \(Stream\).*/\1/p' | head -1; }
running_healthy() { # <services already running>: the release running answers, asked only of services that already run
  # (never an idle socket-activated Square, which a probe would start), bounded (deploy/health.sh: at least 5 s)
  local u p h ports=()
  [ -n "${1// /}" ] || return 0
  for u in $1; do
    case "$u" in
      "$prefix"@*.service) p=$(port_of "${u%.service}.socket") || exit 1 ;;
      "$prefix"-bank@*.service) h=${u#"$prefix"-bank@}; p=$(port_of "$prefix-bank-mcp@${h%.service}.socket") || exit 1 ;;
      *) p= ;;
    esac
    [ -n "$p" ] && ports+=("$p")
  done
  [ "${TS_PROMOTE_FAIL_AT:-}" != running-unhealthy ] || return 1
  # (J-r20 item 7, QC-j1-r20-7: a read that fails is said and refused, never "not healthy")
  local hrc=0 herr; herr=$(healthy 20 $1 -- "${ports[@]}" 2>&1 > /dev/null) || hrc=$?
  [ "$hrc" != 2 ] || die "couldn't read the health of what runs ($(printf '%s' "$herr" | tail -n 1)): $SOFAR"
  return "$hrc"
}

# ---- the decision (J consult 4, Q2): reads only; the dispatch acts on its verdict ----------------------------------
own_pins() { # (J-r21 item 7, QC-j1-r21-20: a set with no Square, host services only, has nothing to pin: true)
  # every Square of the set has an entry of its own (this run's gen) that holds a point and verifies, whatever
  # the record's kind (a copy retarget's included); J-r17 item 4: a pin gone or damaged in flight gives t11, a copy; one
  # that can't be read refuses
  local all at us h pt st; all=$(ledger) && at=$(st_get at) && us=$(st_get units) || die "couldn't read the record: $SOFAR"
  # shellcheck disable=SC2086
  for h in $(handles_of $us); do
    pt=$(printf '%s\n' "$all" | awk -F: -v h="$h" -v g="$at" '$1 == h && $2 == g && $3 != "none" {print $4; exit}')
    [ -n "$pt" ] || return 1
    st=$(ent_state "$pt"); [ "$st" != unread ] || die "couldn't read the pinned point $pt: $SOFAR"
    [ "$st" = ok ] || return 1
  done
}
decide() { # <switch|rollback> [X]: sets D_ACT (fresh|resume|retarget|refuse), D_COPY, D_ROW, D_WHY, D_X, D_NEXT
  local c=$1 x=${2:-} cls cur ru cu why k p tg pv n fl
  D_ACT=refuse; D_COPY=; D_ROW=; D_WHY=; D_X=; D_NEXT=()
  cls=$(state_class) || exit 1; p=$(st_phase) || die "couldn't read the record: $SOFAR"
  cur=$(code_sha) || die "couldn't read the running code's commit: $SOFAR"
  cu=$(code_units) || exit 1
  if [ "$cls" != none ]; then k=$(st_get kind) && tg=$(st_get target) && pv=$(st_get previous) || die "couldn't read the record: $SOFAR"; fi
  if [ "$c" = rollback ]; then
    [ "$cls" != none ] || { D_ROW=t7; D_WHY="nothing promoted"; return 0; }
    if [ "$p" = checkpointing ] && [ "$k" = switch ]; then
      D_ROW=t7; D_WHY="the switch to $tg was recorded but stopped before anything stopped: nothing to roll back"
      D_NEXT=("bash $SELF switch $tg"); return 0
    fi
    # The release a rollback goes to: an unfinished (or not started) rollback's own target; else the release before
    # the last run.
    if [ "$k" = rollback ] && { [ "$cls" = flight ] || [ "$p" = checkpointing ]; }; then x=$tg; else x=$pv; fi
    [ -n "$x" ] || die "couldn't read the record: $SOFAR"
    # (J-r21 item 7, QC-j1-r21-17: the running identity is src at releases/<x> itself, or the plain tree at it)
    if [ "$cls" = rest ] && [ "$x" = "$cur" ] && { plain_src || src_at "$x"; } && [ "$p" != checkpointing ]; then D_ROW=t7; D_WHY="nothing to roll back: $cur, the release before the last run, runs now"; return 0; fi
  fi
  D_X=$x
  # QC-j1-r17-o3: sound's own refusals print no row and no next: line; its cause is its last REFUSED line.
  if ! why=$(NO_NEXT=1 ROW_SAID=1 ROW_FINAL=1 sound "$x" 2>&1); then
    local w; w=$(printf '%s\n' "$why" | sed -n 's/^.* REFUSED: //p' | tail -n 1); [ -n "$w" ] || w=$(printf '%s\n' "$why" | tail -n 1)
    case "$w" in *"couldn't read"*) die "$w: $SOFAR" ;; esac
    D_ROW=t1; D_WHY="$x isn't prepared, or isn't sound: $w"
    # QC-j1-r17-15: prepare X only where it can succeed: an unmarked folder is the owner's to look at (no next: line);
    # the release that runs now isn't rebuilt under running code (the forward way).
    if [ -e "$REL/$x" ] && [ ! -f "$REL/$x/.promoted-build" ]; then D_WHY+=" (releases/$x is there but isn't marked as a prepared release: look at it, and move it aside to prepare $x)"
    elif [ -L "$SRC" ] && [ "$x" = "$cur" ]; then D_NEXT=("bash $SELF prepare <fixed commit>" "bash $REL/<fixed commit>/deploy/promote.sh switch <fixed commit>")
    elif plain_src && [ "$x" = "$cur" ]; then D_WHY+=" (src is a plain tree at $x: commit its changes, or build it in place, then run this again)"   # QC-j1-r18-15
    else D_NEXT=("bash $SELF prepare $x"); fi
    return 0
  fi
  if [ "$cls" = flight ]; then
    ru=$(st_get units) || die "couldn't read the record: $SOFAR"
    # QC-j1-r16-4: a resume fits too: the record's set and what uses src since.
    # shellcheck disable=SC2086
    if [ "$x" = "$tg" ]; then if fits "$x" $ru $cu; then D_ACT=resume; D_ROW=t9; else D_ROW=t12; D_WHY=$FIT_WHY; fi; return 0; fi
    # shellcheck disable=SC2086
    if fits "$x" $ru $cu; then
      D_ACT=retarget
      n=$(count_of "$x") || exit 1; fl=$(rec_floor) || exit 1
      if own_pins || [ "$n" = "$fl" ]; then D_ROW=t10; else D_ROW=t11; D_COPY=1; fi
      return 0
    fi
    D_ROW=t12; D_WHY=$FIT_WHY; return 0
  fi
  if [ "$x" = "$cur" ] && { plain_src || src_at "$x"; }; then D_ROW=t2; D_WHY="already running $x"; return 0; fi   # (QC-j1-r20-8)
  # shellcheck disable=SC2086
  if fits "$x" $cu; then
    D_ACT=fresh
    if [ "$c" = rollback ]; then D_ROW=t6
    elif [ -n "${DECIDE_NO_HEALTH:-}" ]; then D_ROW=t3
    else
      gather; if [ -z "$G_SICK" ] && running_healthy "$G_RAN"; then D_ROW=t3; else D_ROW=t4; D_COPY=1; fi
    fi
    return 0
  fi
  D_ROW=$([ "$c" = rollback ] && echo t8 || echo t5); D_WHY=$FIT_WHY
}
advice() { # the next steps allowed now, as "next:" lines in NEXT, one command a line, "or:" between the ways: rollback
  # when decide allows it; or forward (prepare, then switch); or, at rest, each recorded pin's restore (in flight, its
  # path only)
  local cls us h p k rc seen=" "
  NEXT=()
  cls=$(state_class) || exit 1
  if ( DECIDE_NO_HEALTH=1; NEXT=(); decide rollback > /dev/null 2>&1; [ "$D_ACT" != refuse ] ) 2> /dev/null; then NEXT+=("bash $SELF rollback" "or:"); fi
  NEXT+=("bash $SELF prepare <fixed commit>" "bash $REL/<fixed commit>/deploy/promote.sh switch <fixed commit>")
  [ "$cls" != none ] || return 0
  # QC-j1-r16-13: a read that fails is said, never taken as "no pins".
  us=$(st_get units) || { say "couldn't read the record's units: the pins' restores aren't printed here (promote.sh status shows the record)" >&2; return 0; }
  # shellcheck disable=SC2086
  for h in $( { handles_of $us; config_handles; } | sort -u); do
    # Each of its entries holding a point, newest first (this switch's, then the previous one's).
    local all; all=$(ledger) || { say "couldn't read the record's pins: $h's restores aren't printed here (promote.sh status shows the record)" >&2; continue; }
    # Its ranking read is checked: one that fails is said, never an empty list.
    local rka; rka=$(ranked $(printf '%s\n' "$all" | awk -F: -v h="$h" '$1 == h')) || { say "couldn't rank $h's pins: its restores aren't printed here (promote.sh status shows the record)" >&2; continue; }
    for p in $(printf '%s\n' "$rka" | cut -d: -f4); do
      rc=0; pin_ok "$p" || rc=$?
      [ "$rc" != 2 ] || { say "couldn't read $p to check it: its restore isn't printed here (look at it)" >&2; continue; }
      [ "$rc" = 0 ] || continue
      case "$seen" in *" $p "*) continue ;; esac; seen+="$p "
      if [ "$cls" = rest ]; then NEXT+=("or:" "bash $SRC/deploy/install.sh <new handle> <port>" "TS_OFFSITE_KEY=<key file> bash $SRC/deploy/recovery.sh restore $p <new handle>")
      else say "the pinned point for $h: $p (its restore, once the run is at rest)" >&2; fi
    done
  done
}

# ---- the boundary ----------------------------------------------------------------------------------------------------
owner() { local a; a=$(st_get at) || die "couldn't read the record: rerun to resume"; echo "promote $a"; }
quiesce() { # from the record: hold everything (this run's own hold), stop it, check nothing uses the code
  local set u o; set=$(st_get units) || die "couldn't read the record's units: rerun to resume"; o=$(owner) || exit 1
  # shellcheck disable=SC2086
  hold_units persistent "$o" $set || die "a unit of the set is held by another operation (above): rerun when it has finished"
  systemctl daemon-reload
  # shellcheck disable=SC2086
  systemctl stop $set >/dev/null 2>&1 || true
  for u in $set; do
    not_running "$u" || die "$u did not stop"
    [ "$(systemctl is-enabled "$u" 2>/dev/null)" = masked ] || { is_held "$u" && hold_owners "$u" | grep -qxF "$o"; } || die "$u is not held"
  done
  local users; users=$(code_users "$SRC") || die "couldn't look for processes using $SRC: rerun to resume"
  [ -z "$users" ] || die "still using $SRC: $(echo "$users" | tr '\n' ';') (stop them, then rerun to resume)"
  # A release that crash-looped can have failed its socket (start limit hit), closing the port: listening again first.
  local lsr; lsr=$(st_get listeners) || die "couldn't read the record's listeners: rerun to resume"
  local s st; for s in $lsr; do case "$s" in *.socket)
    st=$(ustate "$s" "" "rerun to resume") || exit 1
    if [ "${st%% *}" != running ]; then systemctl reset-failed "$s" >/dev/null 2>&1; systemctl start "$s" || die "$s could not listen again"; fi ;; esac; done
  # The ports really held: every recorded listening socket still has a listener now (ss), not merely a configuration.
  local l lp; for l in $lsr; do case "$l" in *.socket) lp=$(port_of "$l") || exit 1; [ -z "$lp" ] || listening "$lp" || die "$l is not listening while held" ;; esac; done
}
release() { # the one place a hold is lifted: only this run's own, under the per-Square locks; then start exactly what
  # ran, and check it
  local set ran ls u t sr= sl=
  set=$(st_get units) && ran=$(st_get running) && ls=$(st_get listeners) && t=$(st_get target) || die "couldn't read the record: rerun to resume"
  local o; o=$(owner) || exit 1
  # J-r17 item 5 (QC-j1-r17-8): this record's own flags are lifted on every TensorSquare unit, not only the set (a Square
  # left since may still carry one); only flags whose line is exactly this owner are lifted.
  local cu all st w ty p os; cu=$(code_units) || exit 1
  # shellcheck disable=SC2086
  all=$(printf '%s\n' $set $cu | sort -u)
  # J-r20 item 1 (QC-j1-r20-o1 = 16): the lift by the unit's kind, from the table's word. A start waiting in this run's
  # own hold has run nothing:
  # - on a long-running unit of a Square this run holds (or a host service), it isn't stopped: the lift serves it with
  #   the target release, as hold.sh promises (a connection queued on its socket is served by the start the lift lets
  #   run; a stop would only see the socket start it again); the start below is then a no-op;
  # - on a job, it is stopped once (a timer doesn't fire again on a stop; one that fires after this read runs at the
  #   lift, fails on this run's per-Square lock, and is said by the next run);
  # - on a unit of a Square another owner holds now (left since), it is stopped, and if it waits again (a connection
  #   queued on its socket) its socket is stopped with it, said with the command that starts it after that operation:
  #   the left Square's port is that operation's, and never holds this run down.
  # A start waiting in another owner's hold (wait-other) is left as it is: that flag stays, and it keeps waiting.
  local lh=" " h2 os2 s2 lsock= lserved=
  for u in $all; do
    os2=$(hold_owners "$u") || die "couldn't read $u's hold flag: rerun to resume"
    h2=$(handles_of "$u"); [ -n "$h2" ] || continue
    ! printf '%s\n' "$os2" | grep -vxF "$o" | grep -q . || lh+="$h2 "
  done
  for u in $all; do
    st=$(ustate "$u" "$o" "rerun to resume") || exit 1; read -r w ty p <<< "$st"
    [ "$w" = wait-mine ] || continue
    h2=$(handles_of "$u")
    if [ -n "$h2" ] && [[ "$lh" == *" $h2 "* ]]; then
      systemctl stop "$u" > /dev/null 2>&1 || die "couldn't cancel $u's waiting start: rerun to resume"
      st=$(ustate "$u" "$o" "rerun to resume") || exit 1
      if [ "${st%% *}" = wait-mine ]; then
        # (J-r21 item 4, QC-j1-r21-1: every socket that starts it, not the first: a Bank's other socket would start it
        # again, and the lift would run it on a Square left)
        s2=$(sockets_of "$u") || exit 1; s2=$(printf '%s\n' $s2 | tr '\n' ' '); s2=${s2% }
        [ -n "$s2" ] || die "$u (its Square left to another operation) keeps waiting in this run's hold, and no socket of it is listed: rerun to resume"
        # shellcheck disable=SC2086
        systemctl stop $s2 "$u" > /dev/null 2>&1 || die "couldn't stop $s2 and $u: rerun to resume"
        lsock+="$s2 "
        say "$u (its Square $h2 is another operation's now) kept waiting: its socket(s) $s2 are stopped too (their callers refused); start them with: systemctl start $s2, once that operation has finished"
      else say "$u's start was waiting in this run's hold, on a Square another operation holds now: cancelled"; fi
      continue
    fi
    if [ "$ty" = oneshot ]; then
      systemctl stop "$u" > /dev/null 2>&1 || die "couldn't cancel $u's waiting start: rerun to resume"
      say "$u (a job) was waiting in this run's hold: cancelled (its timer runs it next)"
    else say "$u's start is waiting in this run's hold: the lift serves it with $t"; lserved+="$u "; fi
  done
  # A4 part 2 (the owner's capture: q10a, a start ordered After= a held one waits as a queued job and reads idle; q10c,
  # a stop cancels a queued start): a set job's start queued behind this run's hold would run at the lift, beside the
  # first start on the target. systemd's job list is read once (checked); each such start is stopped, said.
  local jl jq
  jl=$(systemctl list-jobs --no-legend) || die "couldn't read systemd's queued jobs: rerun to resume"
  for u in $all; do
    jq=$(printf '%s\n' "$jl" | awk -v u="$u" '$2 == u && $3 == "start" {print; exit}')
    [ -n "$jq" ] || continue
    st=$(ustate "$u" "$o" "rerun to resume") || exit 1; read -r w ty p <<< "$st"
    [ "$ty" = oneshot ] || continue
    systemctl stop "$u" > /dev/null 2>&1 || die "couldn't cancel $u's queued start: rerun to resume"
    say "$u (a job) had a start queued behind this run's hold: cancelled (its timer runs it next)"
  done
  # shellcheck disable=SC2086
  unhold_units "$o" $all || die "the lift of this run's own hold failed (a flag that couldn't be read or removed, above): rerun to resume"
  systemctl daemon-reload
  # Exit 0 leaves no flag of this record (J-r19 item 6): every unit's owners read once more.
  for u in $all; do
    os=$(hold_owners "$u") || die "couldn't read $u's hold flag: rerun to resume"
    ! printf '%s\n' "$os" | grep -qxF "$o" || die "$u still carries this run's hold after the lift: rerun to resume"
  done
  # J-r16 item 3, J consult 5: the start list filtered here, never by rewriting the record: no job (Type=oneshot), and no
  # unit another owner holds now (its start would wait in that hold, under this run's locks: said); a flag that can't be
  # read refuses (QC-j1-r18-10).
  for u in $ran $ls; do
    st=$(ustate "$u" "$o" "rerun to resume") || exit 1; read -r w ty p <<< "$st"
    [ "$ty" != oneshot ] || { say "$u is a job: not started here (its timer runs it)"; continue; }
    os=$(hold_owners "$u") || die "couldn't read $u's hold flag: rerun to resume"
    [ -z "$os" ] || { say "$u is held by another operation now: not started here (its own command starts it)"; continue; }
    h2=$(handles_of "$u"); if [ -n "$h2" ] && [[ "$lh" == *" $h2 "* ]]; then say "$u: its Square $h2 is another operation's now: not started here"; continue; fi
    case " $ran " in *" $u "*) sr+="$u " ;; *) sl+="$u " ;; esac
  done
  ran=$sr
  # J-r21 item 4 (QC-j1-r21-3): a start the lift served on a long-running unit that wasn't running before (an idle
  # socket-started service a caller reached during the hold) is checked with what ran: the lift started it (a probe
  # can't start an idle Square here), and one that crash-loops on the target ends t14, never switched
  for u in $lserved; do
    case " $ran " in *" $u "*) continue ;; esac
    os=$(hold_owners "$u") || die "couldn't read $u's hold flag: rerun to resume"
    [ -z "$os" ] || continue
    ran+="$u "; say "$u: the lift served its waiting start: checked with what ran"
  done
  # (QC-j1-r22-3: a read after the lift: a long-running service of the set found running now that the scan
  # didn't see waiting (a caller's first start between the scan and the lift) is checked with what ran too; a left
  # Square's, or one another owner holds, isn't this run's)
  for u in $all; do
    case " $ran " in *" $u "*) continue ;; esac
    h2=$(handles_of "$u"); if [ -n "$h2" ] && [[ "$lh" == *" $h2 "* ]]; then continue; fi
    os=$(hold_owners "$u") || die "couldn't read $u's hold flag: rerun to resume"
    [ -z "$os" ] || continue
    st=$(ustate "$u" "$o" "rerun to resume") || exit 1; read -r w ty p <<< "$st"
    # (world read-after-lift-crash: one that crash-loops reads restarting, or failed, not running; a
    # unit failed or restarting at the scan is in ran already (gather starts it again with the rest), so any of these
    # three started since the scan)
    [ "$ty" != oneshot ] || continue
    case "$w" in running|restarting|failed) ;; *) continue ;; esac
    ran+="$u "; say "$u runs after the lift (started since the scan): checked with what ran"
  done
  # A socket or timer that tried to start a held unit is left failed: reset and start each that was listening.
  for u in $sl; do systemctl reset-failed "$u" >/dev/null 2>&1 || true; systemctl start "$u" || die "$u did not start: rerun to resume"; done
  # shellcheck disable=SC2086
  [ -z "$ran" ] || { systemctl reset-failed $ran >/dev/null 2>&1; systemctl start $ran; } || die "a service did not start ($ran): rerun to resume"
  local ports=() p h
  for u in $ran; do
    case "$u" in
      "$prefix"@*.service) p=$(port_of "${u%.service}.socket") || exit 1 ;;
      "$prefix"-bank@*.service) h=${u#"$prefix"-bank@}; p=$(port_of "$prefix-bank-mcp@${h%.service}.socket") || exit 1 ;;
      *) p= ;;
    esac
    [ -n "$p" ] && ports+=("$p")
  done
  local ok=1
  if [ "${TS_PROMOTE_FAIL_AT:-}" = target-health ]; then ok=; say "trial: the target release is not healthy (injected)" >&2
  elif [ -n "$ran" ]; then
    # (J-r21 item 5, QC-j1-r21-o3 = 7: a state read that fails is told from t14: said, rerun to resume, never "isn't healthy")
    local hrc=0 herr
    # shellcheck disable=SC2086
    herr=$(healthy 90 $ran -- "${ports[@]}" 2>&1 > /dev/null) || hrc=$?
    [ -z "$herr" ] || printf '%s\n' "$herr" >&2
    [ "$hrc" != 2 ] || die "couldn't read the health of $t's services ($(printf '%s' "$herr" | tail -n 1)): rerun to resume"
    [ "$hrc" = 0 ] || ok=
  fi
  [ -n "$ok" ] || { advice; say "ends: t14 ($(row_text t14))" >&2; ROW_FINAL=1; die "$t isn't healthy (above): src holds it, phase restarting"; }
}
src_at() { # <sha>: QC-j1-r19-16: src is releases/<sha> itself (its full path), never another folder of that name
  local a b; [ -L "$SRC" ] || return 1
  a=$(readlink -f "$SRC") && b=$(readlink -f "$REL/$1") || die "couldn't read src or releases/$1's path: rerun to resume"
  [ "$a" = "$b" ]
}
point_to() { # atomically: src -> releases/<sha>
  local target="$REL/$1"
  [ -f "$target/.promoted-build" ] || die "releases/$1 is not a prepared build"
  verify_release "$1"
  # J-r18 item 2 (QC-j1-r18-1): each step checked, and src read back at the target before "restarting" is written.
  ln -sfn "$target" "$BASE/.src.new" || die "couldn't make the new src link: rerun to resume"
  mv -T "$BASE/.src.new" "$SRC" || die "couldn't move src to $1: rerun to resume"
  sync "$BASE" || die "couldn't flush $BASE after moving src: rerun to resume"   # QC-j1-r17-27: before "restarting"
  local now want; now=$(readlink -f "$SRC") && want=$(readlink -f "$target") || die "couldn't read src after moving it: rerun to resume"
  [ "$now" = "$want" ] || die "src isn't at $1 after the move: rerun to resume"
}
move_code() { # <target>: idempotent. A plain src (a host's first promotion) is read for its own HEAD and becomes that
  # release; then src points at the target. The record's previous release is never what decides it.
  local target=$1 cur
  if plain_src; then
    cur=$(code_sha) || die "can't read the running code's commit: rerun to resume"
    # (J-r22 item 4, QC-j1-r22-4: converted even when it is the target, a rollback of a first switch cut off before
    # the rename: src then points at releases/<cur> itself, as restarting requires)
    [ ! -e "$REL/$cur" ] || die "releases/$cur already exists beside a plain src: resolve by hand"
    # Its release marker is written (and synced) BEFORE the rename (QC4-7), so an interruption right after the rename
    # still leaves a recognisable release.
    if [ ! -f "$SRC/.promoted-build" ]; then
      if [ -d "$SRC/.git/info" ]; then
        grep -qx /.promoted-build "$SRC/.git/info/exclude" 2>/dev/null || echo /.promoted-build >> "$SRC/.git/info/exclude"
        grep -qx /.promoted-build.new "$SRC/.git/info/exclude" 2>/dev/null || echo /.promoted-build.new >> "$SRC/.git/info/exclude"
      fi
      # Through a flushed temporary file and a rename, so a cut-off write never leaves a marker that is there but
      # empty.
      { printf '%s\n' "$cur" > "$SRC/.promoted-build.new" && chown tensorsquare:tensorsquare "$SRC/.promoted-build.new" && sync "$SRC/.promoted-build.new" \
        && mv -f "$SRC/.promoted-build.new" "$SRC/.promoted-build" && sync "$SRC"; } || die "couldn't write the running code's release marker: rerun to resume"
    fi
    # (J-r22 item 4, QC-j1-r22-18: its .schema written from its build, never a file found there, flushed before the
    # rename: the release it becomes is read as sound)
    local nb; nb=$(schema_of_build "$SRC") && [[ "$nb" =~ ^[0-9]{1,9}$ ]] || die "couldn't read the running code's count of migrations from its build: rerun to resume"
    if [ -d "$SRC/.git/info" ]; then grep -qx /.schema "$SRC/.git/info/exclude" 2>/dev/null || echo /.schema >> "$SRC/.git/info/exclude"; fi
    printf '%s\n' "$nb" > "$SRC/.schema" && sync "$SRC/.schema" "$SRC" || die "couldn't write the running code's .schema: rerun to resume"
    [ "${TS_PROMOTE_FAIL_AT:-}" = before-rename ] && { say "trial: stopping before the rename"; exit 99; }
    mv -T "$SRC" "$REL/$cur"; sync "$REL"
    [ "${TS_PROMOTE_FAIL_AT:-}" = after-rename ] && { say "trial: stopping right after the rename"; exit 99; }
  fi
  [ "${TS_PROMOTE_FAIL_AT:-}" = after-move ] && { say "trial: stopping after the move"; exit 99; }
  point_to "$target"
}
checkpoint() { # the code, units and config as they are, archived and verified, before anything changes
  local cur=$1 target=$2 cp=$3
  install -d -o root -g root -m 0700 "$cp"
  local unitfiles; unitfiles=$(cd / && ls -d etc/systemd/system/"$prefix"* 2>/dev/null; [ "$prefix" = tensorsquare ] && cd / && ls -d etc/systemd/system/tensor-* 2>/dev/null || true)
  [ -n "$unitfiles" ] || die "no TensorSquare units found to checkpoint"
  [ -d "$BASE/config" ] || die "no config directory to checkpoint"
  # shellcheck disable=SC2086
  tar -C / -cpf "$cp/units.tar" $unitfiles || die "the units archive failed"
  tar -C / -cpf "$cp/config.tar" "${BASE#/}/config" || die "the config archive failed"
  echo "$unitfiles" | tr ' ' '\n' | sort > "$cp/units.list"
  local rn; rn=$(st_get running) || die "couldn't read the record's running set: rerun the same command"
  printf '%s\n' "$rn" | tr ' ' '\n' | sed '/^$/d' > "$cp/services.txt"
  echo "{\"running_commit\":\"$cur\",\"src_was_symlink\":$([ -L "$SRC" ] && echo true || echo false),\"target\":\"$target\"}" > "$cp/code.json"
  ( cd "$cp" && sha256sum code.json units.tar config.tar units.list services.txt > SHA256SUMS )
  # Verified, not assumed: every archive reads back, holds what it should, and every checksum matches.
  ( cd "$cp" && sha256sum -c --quiet SHA256SUMS ) || die "the checkpoint does not verify"
  tar -tf "$cp/units.tar" > "$cp/.units.listed" || die "the units archive does not read back"
  local f; for f in $unitfiles; do grep -qxF "$f" "$cp/.units.listed" || grep -qxF "$f/" "$cp/.units.listed" || die "the units archive lacks $f"; done
  tar -tf "$cp/config.tar" | grep -q "^${BASE#/}/config/.*\.env$" || die "the config archive holds no Square config"
  rm -f "$cp/.units.listed"
  sync "$cp"; touch "$cp/COMPLETE"; sync "$cp"
}

# ---- the three ways a run starts: fresh, resume, retarget; then the phases ------------------------------------------
carry_ledger() { # the entries a fresh run carries (printed space-separated)
  local all p at e h g w f st out=
  [ -f "$statefile" ] || return 0
  p=$(st_phase) && at=$(st_get at) && all=$(ledger) || die "couldn't read the record's pins: $SOFAR"
  while IFS= read -r e; do
    [ -n "$e" ] || continue
    IFS=: read -r h g w f <<< "$e"
    [ "$p" != checkpointing ] || [ "$g" != "$at" ] || continue
    if [ "$w" != none ]; then
      st=$(ent_state "$f")
      case "$st" in
        gone) say "the pinned point $f the record names is gone: not carried" >&2; continue ;;
        bad|unread) ent_refuse "$f" "$st" ;;
      esac
    fi
    out+="$e "
  done <<< "$all"
  printf '%s
' "${out% }"
}
run_fresh() { # <target> <switch|rollback> [copy]: before any write, every check and read; then one record
  local target=$1 kind=$2 copy=${3:-} cur set ts cp pts= carried fl h
  cur=$(code_sha) || die "can't read the running code's commit: $SOFAR"
  if plain_src; then
    plain_clean
    # QC-j1-r15-20: a plain src beside releases/<its HEAD> can't be moved: refused before anything is pinned.
    [ ! -e "$REL/$cur" ] || die "src is a plain tree at $cur, and releases/$cur exists beside it: $SOFAR; resolve which is the code by hand"
  fi
  gather
  set=$G_UNITS
  local f0 c0; f0=$(rec_floor) || exit 1; c0=$(running_count "$cur") || exit 1; fl=$(max "$f0" "$c0")
  ts=$(date -u +%Y%m%dT%H%M%SZ); cp="$CUT/checkpoints/code-$ts"
  # J consult 5 (Q1): the last record's entries carried as they are (one checked: gone, dropped and said; there but failing,
  # or unread, refused); a record stopped in checkpointing never happened, so its own entries aren't carried.
  carried=$(carry_ledger) || exit 1
  # The clock limit (the owner's decision): a fresh run's stamp must be later than every kept
  # pin's generation, or its own pin would rank below them and a newer one be retired; refused before anything is
  # written (the ledger's ranking is unchanged).
  local ce cg
  for ce in $carried; do
    cg=$(printf '%s' "$ce" | cut -d: -f2)
    [[ "$cg" < "$ts" ]] || { NO_NEXT=1; die "the clock says $ts, which isn't later than the pins already kept (generation $cg): the host's clock is behind; set it (timedatectl), then run this again. Nothing changed"; }
  done
  if [ "$kind" = switch ]; then
    # shellcheck disable=SC2086
    [ -n "$copy" ] || listening_or_refuse $set
    NEW_PINS=$(for h in $( { handles_of $set; config_handles; } | sort -u); do echo "$TS/offsite/$h/pinned/.new-$ts"; done); NEW_AT=$ts
    trap drop_new_pins EXIT
    # shellcheck disable=SC2086
    pts=$(pin_points "$ts" "$([ -n "$copy" ] && echo copy || echo run)" $set | tr '\n' ' ') || exit 1
  fi
  # The left Squares' locks too (QC-j1-r16-o5): no run of theirs starts while the code moves.
  # shellcheck disable=SC2086
  take_locks $set $G_LEFT
  # Recorded before anything changes: an interruption from here on resumes with exactly this set.
  SOFAR="rerun the same command"
  st_write checkpointing kind="$kind" previous="$cur" target="$target" checkpoint="$cp" at="$ts" floor="$fl" units="@$set" running="@$G_RAN" listeners="@$G_LS" pins="@$carried $pts"
  trap - EXIT
  settle_pins "$ts" strict
  checkpoint "$cur" "$target" "$cp"
  st_write quiescing
  retire_pins
}
pin_gone_refuse() { # <handle> <path or -> [why]: the owner's point 1, (a) (J consult 5): a Square whose own pin is gone
  # (or, a record from an older promote.sh in flight, was never recorded), with no verified point from before the run:
  # no run reaches moving without it. J-r19 item 5 (QC-j1-r19-17): the PC's folder and both files named.
  local pcd="%LOCALAPPDATA%\\TensorSquare\\offsite\\$1\\pinned\\" n
  NEXT=("bash $SELF $cmd ${ARG:-}")
  # J-r20 item 3 (QC-j1-r20-13, -o3): only the step that can pass is printed. A rollback is never offered here: its own
  # resume checks this same pin and refuses the same way.
  if [ "$2" != - ]; then
    n=$(basename "$2")
    say "$1's pinned point for this run, $2, is gone, and no verified recovery point from before this run is there to copy: copy $n and $n.sha256 from the PC's off-host copy ($pcd; dev/offhost-pull.ps1 keeps both) back into $(dirname "$2"), then run the same command" >&2
  else
    say "$1 has no pinned point recorded for this run (its record is from an older promote.sh) and no verified recovery point from before the run to copy: copy a recovery point from before $at (a <stamp>.tar.gpg with its .sha256) from the PC's off-host rotation (%LOCALAPPDATA%\\TensorSquare\\offsite\\$1\\) back into $TS/offsite/$1/, then run the same command" >&2
  fi
  die "$1's pinned point is gone: nothing more changed"
}
run_resume() { # [<retarget X> [copy]]: the record's set (less a Square another owner holds now) plus what uses src since
  # (gather), validated, locked, then one write: the retarget (its target only), the sets, and pins by copy (each Square
  # taken in; each Square whose own pin is gone or damaged; on a copy retarget, each Square without a pin of its own),
  # placed before the write
  local x=${1:-} copy=${2:-} p at ru rr rl extra u h f f0 wr=() lefth=" " ku= kr= kl= left= rc e
  local sickadd=
  p=$(st_phase) && at=$(st_get at) && ru=$(st_get units) && rr=$(st_get running) && rl=$(st_get listeners) || die "couldn't read the interrupted run's record: nothing more changed"
  # J-r16 item 10 (QC-j1-r16-o4): a flag with no owner (an older hold.sh's: empty) on a recorded unit has no way on but by
  # hand. QC-j1-r17-24: only a flag read empty; one that can't be read refuses in gather, with no such step.
  for u in $ru; do
    f=; for f0 in "$HOLD_RUN/$u" "$HOLD_PERSIST/$u"; do [ -e "$f0" ] && [ ! -s "$f0" ] && f+="$f0 "; done
    [ -n "$f" ] || continue
    NEXT=("rm -f ${f% }" "bash $SELF $cmd ${ARG:-}")
    say "$u has a hold with no owner (an older hold.sh's flag, ${f% }): first check that no older promote.sh, recovery.sh or install.sh run is alive (ps -ef), then remove that flag" >&2
    die "$u is held with no owner: nothing more changed"
  done
  gather "promote $at"
  # J-r16 item 3 (QC-j1-r16-5 = o3, -24): a recorded Square another owner holds now (a cutover, restore or recovery run
  # cut off since) leaves this run in its one write: never held, moved under or started here; its locks are taken.
  for u in $G_LEFT; do lefth+="$(handles_of "$u") "; done
  for u in $ru; do h=$(handles_of "$u"); case "$lefth" in *" $h "*) [ -n "$h" ] && { left+="$u "; continue; } ;; esac; ku+="$u "; done
  for u in $rr; do h=$(handles_of "$u"); case "$lefth" in *" $h "*) [ -n "$h" ] && continue ;; esac; kr+="$u "; done
  for u in $rl; do h=$(handles_of "$u"); case "$lefth" in *" $h "*) [ -n "$h" ] && continue ;; esac; kl+="$u "; done
  # J-r17 item 1 (QC-j1-r17-6): a recorded long-running service found failed or restarting now is started with the rest.
  for u in $G_SICK; do case " $ku " in *" $u "*) case " $kr " in *" $u "*) ;; *) kr+="$u "; sickadd=1 ;; esac ;; esac; done
  # shellcheck disable=SC2086
  extra=$(comm -13 <(printf '%s\n' $ku | sort -u) <(printf '%s\n' $G_UNITS | sort -u) | tr '\n' ' ')
  # shellcheck disable=SC2086
  take_locks $ku $extra $G_LEFT
  # J-r20 item 6 (QC-j1-r20-2): a unit taken in, held by another operation since gather read it (before the locks): it
  # leaves with its Square, as a Square left does.
  local late=" " ex2=
  for u in $extra; do
    os=$(hold_owners "$u") || die "couldn't read $u's hold flag: nothing more changed"
    ! printf '%s\n' "$os" | grep -vxF "promote $at" | grep -q . || late+="$(handles_of "$u") "
  done
  if [ "$late" != " " ]; then
    for u in $extra; do h=$(handles_of "$u"); if [ -n "$h" ] && [[ "$late" == *" $h "* ]]; then G_LEFT+="$u "; else ex2+="$u "; fi; done
    extra=$ex2; say "held by another operation since it was read (left to it):${late% }"
    # (J-r21 item 7, QC-j1-r21-2: the whole Square leaves: its recorded units, running and listeners too)
    local k2= r2= l2=
    for u in $ku; do h=$(handles_of "$u"); if [ -n "$h" ] && [[ "$late" == *" $h "* ]]; then left+="$u "; else k2+="$u "; fi; done
    for u in $kr; do h=$(handles_of "$u"); [ -n "$h" ] && [[ "$late" == *" $h "* ]] && continue; r2+="$u "; done
    for u in $kl; do h=$(handles_of "$u"); [ -n "$h" ] && [[ "$late" == *" $h "* ]] && continue; l2+="$u "; done
    ku=$k2; kr=$r2; kl=$l2
  fi
  if [ -n "${extra// /}" ] || [ -n "$left" ] || [ -n "$sickadd" ]; then
    local xr= xl=
    for u in $extra; do case " $G_RAN " in *" $u "*) xr+="$u " ;; esac; done
    # (J-r22 item 6, QC-j1-r22-2: never a listener of a Square left or held late: the same filter as kl's)
    for u in $G_LS; do
      case " $kl " in *" $u "*) continue ;; esac
      h=$(handles_of "$u"); if [ -n "$h" ] && { [[ "$lefth" == *" $h "* ]] || [[ "$late" == *" $h "* ]]; }; then continue; fi
      xl+="$u "
    done
    wr=(units="@$ku $extra" running="@$kr $xr" listeners="@$kl $xl")
  fi
  # Pins (J consult 5, Q1; J-r19 item 3): for every Square of the set, every Square taken in, and every installed Square
  # (a fresh run pins each, loaded or not), this run's own entry (gen = at). It verifies: kept. There but failing, or
  # unreadable: refused, nothing retired. Gone: one copy of the newest verified point stamped before at, the entry
  # replaced; with none before at, refused (the owner's point 1, (a)). On a forward switch, a Square of the set with no
  # entry of its own (a record from an older promote.sh in flight) is as one gone. A Square taken in, an installed one
  # with none, or on a copy retarget a Square of the set with none: a copy from before at, or "none", said.
  local all0 hs repl= adds= e2 hh gg ww pp rc2 st2 own kind0 seth
  all0=$(ledger) && kind0=$(st_get kind) || die "couldn't read the record's pins: nothing more changed"
  seth=" $(handles_of $ku | tr '\n' ' ') "
  # shellcheck disable=SC2086
  hs=$( { handles_of $ku; handles_of $extra; config_handles; } | sort -u)
  NEW_PINS=$(for h in $hs; do echo "$TS/offsite/$h/pinned/.new-$at"; done); NEW_AT=x-$at
  trap drop_new_pins EXIT
  for h in $hs; do
    own=$(printf '%s\n' "$all0" | awk -F: -v h="$h" -v g="$at" '$1 == h && $2 == g {print; exit}')
    if [ -n "$own" ]; then
      IFS=: read -r hh gg ww pp <<< "$own"
      # J-r21 item 6 (QC-j1-r21-18): a "none" looked at again: a verified point from before at there now (the owner
      # returned it between commands) is copied, as for a pin gone; still none, it stays none
      if [ "$ww" = none ]; then
        rc2=0; e2=$(copy_pin "$at" "$h" "$at") || rc2=$?
        case "$rc2" in
          0) repl+="$own "; adds+="$h:$at:copy:${e2#*:} "; say "$h: a verified point from before this run is here now: pinned (it had none)" ;;
          3) ;;
          *) exit 1 ;;
        esac
        continue
      fi
      st2=$(ent_state "$pp")
      # J-r20 item 4 (QC-j1-r20-12): half placed by this run, cut off between its two moves: the member still staged in
      # .new-<at> is moved too (one already in place must have the staged one's digest), then checked again.
      if [ "$st2" = bad ] && [ -d "$(dirname "$pp")/.new-$at" ]; then finish_pair "$pp" "$at"; st2=$(ent_state "$pp"); fi
      case "$st2" in
        ok) continue ;;
        bad|unread) ent_refuse "$pp" "$st2" "nothing more changed" ;;
      esac
      # gone: one copy from before at
      rc2=0; e2=$(copy_pin "$at" "$h" "$at") || rc2=$?
      case "$rc2" in
        0) repl+="$own "; adds+="$h:$at:copy:${e2#*:} " ;;
        3) pin_gone_refuse "$h" "$pp" ;;
        *) exit 1 ;;
      esac
      continue
    fi
    # No entry of its own. On a forward switch, a Square of the set: as one gone (a copy from before at, or refused).
    # (J-r20 item 3, QC-j1-r20-1: a resume or a retarget, a copy one or not)
    if [ "$kind0" = switch ] && [[ "$seth" == *" $h "* ]]; then
      rc2=0; e2=$(copy_pin "$at" "$h" "$at") || rc2=$?
      case "$rc2" in
        0) adds+="$h:$at:copy:${e2#*:} " ;;
        3) pin_gone_refuse "$h" - ;;
        *) exit 1 ;;
      esac
      continue
    fi
    # A Square taken in, an installed one not of the set, or on a copy retarget a Square of the set: a copy, or none.
    case " $(handles_of $extra | tr '\n' ' ') " in *" $h "*) ;; *) if [[ "$seth" == *" $h "* ]]; then [ -n "$x" ] && [ -n "$copy" ] || continue; else [ "$kind0" = switch ] || continue; fi ;; esac
    rc2=0; e2=$(copy_pin "$at" "$h" "$at") || rc2=$?
    case "$rc2" in
      0) adds+="$h:$at:copy:${e2#*:} " ;;
      3) say "$h has no verified recovery point from before this run (newest: $(newest_point "$h")): no pinned point is recorded for it in this run (that point stays in the rotation)"; adds+="$h:$at:none:- " ;;
      *) exit 1 ;;
    esac
  done
  if [ -n "${adds// /}" ]; then
    # In flight the record must never name a pin that isn't in place (J consult 4, property 4): the copies move into
    # place first; cut off before the record, they are files no entry names, which the next retire removes.
    # shellcheck disable=SC2086
    place_pins "$at" $adds
    local newl=; while IFS= read -r e2; do [ -n "$e2" ] || continue; case " $repl " in *" $e2 "*) continue ;; esac; newl+="$e2 "; done <<< "$all0"
    wr+=(pins="@$newl $adds")
  fi
  if [ -n "$x" ]; then
    wr+=(target="$x")
    # From restarting the code moves again: the run goes back through moving (the hold reapplied and checked).
    [ "$p" != restarting ] || p=moving
  fi
  # Validated and read: the record changes now, once.
  SOFAR="rerun to resume"
  [ "${#wr[@]}" = 0 ] || st_write "$p" "${wr[@]}"
  trap - EXIT
  [ -z "$left" ] || say "left to its own operation (another owner holds it now): ${left% }: out of this run, never held, started or moved under here"
  [ -z "${extra// /}" ] || say "taking into this run what has used $SRC since it was recorded: ${extra% } (held and stopped with the rest, started again as it ran)"
  [ -z "$x" ] || say "retargeted: this run now goes to $x"
  say "resuming the run to $(st_get target) (phase $(st_phase))"
  settle_pins "$at"
  say_points
}
run_phases() {
  local p target kind fl
  SOFAR="rerun to resume"
  p=$(st_phase) && target=$(st_get target) && kind=$(st_get kind) || die "couldn't read the record: rerun to resume"
  if [ "$p" = quiescing ]; then quiesce; st_write moving; p=moving; fi
  # QC-j1-r17-27: restarting with src not yet at the target (its rename not on disk) goes back through moving.
  if [ "$p" = restarting ]; then
    if ! src_at "$target"; then say "src isn't releases/$target yet: back through moving"; st_write moving; p=moving; fi
  fi
  if [ "$p" = moving ]; then
    quiesce   # again on resume: the hold is reapplied and checked, and nothing may run the code
    move_code "$target"
    # I5 by release: the floor rises to the target's count in the same write as restarting, before anything starts.
    local f0 c0; f0=$(rec_floor) || exit 1; c0=$(count_of "$target") || exit 1; fl=$(max "$f0" "$c0")
    st_write restarting floor="$fl"; p=restarting
  fi
  if [ "$p" = restarting ]; then
    src_at "$target" || die "src isn't releases/$target before the start: rerun to resume"   # J-r18 item 2, QC-j1-r19-16
    release
    st_write "$([ "$kind" = rollback ] && echo rolled_back || echo switched)"
  fi
}

case "$cmd" in
  prepare)
    want="${2:?usage: promote.sh prepare <commit> [<repo>]}"; repo="${3:-$CUT/src}"; ARG="$want${3:+ $3}"
    as_ts "test -r '$repo/.git/HEAD'" || die "tensorsquare cannot read $repo (its parents must stay traversable by tensorsquare)"
    sha=$(as_ts "git -C '$repo' rev-parse --verify '$want^{commit}'") || die "no such commit in $repo, or it couldn't be read"
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { NO_NEXT=1; die "bad commit"; }
    # QC-j1-r15-20: the commit a plain src runs isn't prepared beside it (it becomes releases/<it> at the first switch).
    if plain_src; then
      pc=$(code_sha) || die "couldn't read the running code's commit: nothing changed"   # QC-j1-r16-12: a checked read
      [ "$pc" != "$sha" ] || { NO_NEXT=1; die "$sha is what the plain src runs: it becomes releases/$sha at the first switch, and isn't prepared beside it"; }
    fi
    [ -d "$REL" ] || install -d -o tensorsquare -g tensorsquare -m 0750 "$REL"
    dest="$REL/$sha"
    # QC-j1-r15-11: a marked release that doesn't verify (its build lost, say) is built again beside it and swapped in only
    # once the new one verifies; the one that runs now (src) is never rebuilt under running code.
    unsound=
    # QC-j1-r16-11: a folder there without its marker isn't a release: refused by name, never built into.
    [ ! -e "$dest" ] || [ -f "$dest/.promoted-build" ] || { NO_NEXT=1; die "releases/$sha is there but isn't marked as a prepared release: look at it, and move it aside to prepare $sha"; }
    if [ -f "$dest/.promoted-build" ]; then
      if ( verify_release "$sha" ); then
        # QC-j1-r17-10: its kept count is its build's (a damaged one is rebuilt beside it).
        n=$(schema_of_build "$dest") && [[ "$n" =~ ^[0-9]{1,9}$ ]] || die "couldn't read releases/$sha's count of migrations from its build"
        if [ ! -f "$dest/.schema" ] || [ "$(cat "$dest/.schema")" = "$n" ]; then say "releases/$sha is already prepared (verified)"; exit 0; fi
        say "releases/$sha's .schema isn't its build's count ($n)"
      fi
      # QC-j1-r18-16: both links read in checked assignments.
      rs=$(readlink -f "$SRC") && rd=$(readlink -f "$dest") || die "couldn't read src or releases/$sha's path: nothing changed"
      [ "$rs" != "$rd" ] || { NO_NEXT=1; die "releases/$sha is what runs now (src): it isn't rebuilt under running code"; }
      say "releases/$sha is marked but doesn't verify (above): building it again beside it; swapped in only once verified"
      unsound=1
    fi
    rm -rf "$dest.partial"
    as_ts "git clone -q --no-checkout '$repo' '$dest.partial' && git -C '$dest.partial' checkout -q --detach '$sha'"
    [ "$(as_ts "git -C '$dest.partial' rev-parse HEAD")" = "$sha" ] || die "the clone is not at $sha"
    st=$(as_ts "git -C '$dest.partial' status --porcelain") || die "couldn't read the clone's status (git status failed)"
    [ -z "$st" ] || die "the clone is not clean"
    as_ts ". $TS/toolchain/env.sh && cd '$dest.partial' && pnpm install --frozen-lockfile --reporter=silent && pnpm build > /tmp/promote-build-$sha.log 2>&1" || die "the build failed (/tmp/promote-build-$sha.log)"
    as_ts "echo '$sha' > '$dest.partial/.promoted-build' && echo /.promoted-build >> '$dest.partial/.git/info/exclude'"
    # QC-j1-r12-2: the release's own count of migrations, from its built code, kept beside it.
    n=$(schema_of_build "$dest.partial") && [[ "$n" =~ ^[0-9]{1,9}$ ]] || die "couldn't read the release's count of migrations from its build"
    as_ts "echo '$n' > '$dest.partial/.schema' && echo /.schema >> '$dest.partial/.git/info/exclude'"
    if [ -n "$unsound" ]; then
      ( verify_release "$sha" "$dest.partial" ) || die "the new build of $sha doesn't verify either (above): releases/$sha is left as it was"
      kept="$dest.unsound-$(date -u +%Y%m%dT%H%M%SZ)"
      mv "$dest" "$kept" && mv "$dest.partial" "$dest" || die "couldn't swap the new build of $sha in"
      say "the unsound build is kept as $kept (remove it when you choose)"
    else
      # QC-j1-r17-16: a first build is verified before it takes the release's name.
      ( verify_release "$sha" "$dest.partial" ) || die "the build of $sha doesn't verify (above): nothing was renamed"
      mv "$dest.partial" "$dest"
    fi
    chmod 0750 "$dest"
    say "prepared releases/$sha (built; nothing running touched)"
    ;;
  switch|rollback)
    ARG=
    if [ "$cmd" = switch ]; then
      # QC-j1-r19-23: no commit at all goes through the same refusal (decide: t13, no next: line).
      ARG="${2:-}"; [[ "$ARG" =~ ^[0-9a-f]{40}$ ]] || { NO_NEXT=1; die "give the full 40-character commit (usage: promote.sh switch <sha>)"; }
    fi
    decide "$cmd" "$ARG"
    say "decide: $D_ROW ($(row_text "$D_ROW"))" >&2; ROW_SAID=1
    case "$D_ACT" in
      refuse)
        ROW_FINAL=1
        case "$D_ROW" in t5|t8|t12) advice ;; *) NEXT=("${D_NEXT[@]}"); [ "${#NEXT[@]}" != 0 ] || NO_NEXT=1 ;; esac
        die "$D_WHY: $SOFAR" ;;
      fresh) run_fresh "$D_X" "$cmd" "$D_COPY" ;;
      resume) run_resume ;;
      retarget) run_resume "$D_X" "$D_COPY" ;;
    esac
    run_phases
    # (QC-j1-r20-21, and the j1-r20 gate: the run has finished; a read that fails here only leaves the releases unnamed)
    if rt=$(st_get target) && rp=$(st_get previous) && rk=$(st_get checkpoint); then say "running $rt (was $rp); checkpoint $rk"
    else say "switched; its record couldn't be read to say so: promote.sh status shows it"; fi
    ;;
  *) echo "usage: promote.sh prepare <commit> [<repo>] | switch <sha> | rollback | status | table" >&2; exit 64 ;;
esac
