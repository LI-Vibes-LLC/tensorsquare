#!/usr/bin/env bash
# deploy/promote.sh's property walk (J consult 4, section 3; J consult 5), run as an ordinary user: a copy of the script
# under TS_PROMOTE_BASE in a throwaway folder, with the real deploy/hold.sh (its folders moved into the world), and
# systemd, git, sync, cp, mv, ln, sha256sum, python3, the health check and each release's recovery.sh and install.sh as
# stand-ins over a model with state. systemd is deploy/test/systemd-model.sh's model, generated from hold.sh's own
# UNIT_TABLE (J consult 5, M7): every unit answers with a row of that table, and a start of a held unit waits (a start
# waiting in a hold) until it is stopped, or the last hold is lifted. Every stand-in call a promote.sh run or a printed
# command makes is counted across the whole walk: a seed kills the run at its k-th call, or makes its k-th read fail
# with no output, in whichever printed command's run reaches it; a seed that never fires fails. After each run the walk
# follows the printed "next:" lines, each run exactly as printed but for <fixed commit>, <new handle>, <port> and <key
# file>; among the ways on (separated by "or:") the main walk takes the first, and each other way printed at one of its
# stops (each restore onto a new Square included, J consult 5 M4) is walked in its own copy of the world. Each Square
# has its long-running services and its two oneshot jobs (offsite@, bank-backup@, on timers; the offsite job's start
# fails while its .run.lock is held); the health check needs every unit it is asked about running; every release holds
# its own deploy scripts, and a printed path is run as printed. The pins are the record's one ledger (J consult 5, Q1):
# the walk keeps its own reading of every generation it has seen past checkpointing (the oracle, M8).
# At every stopping point:
#   1 no dead end: within four printed ways the host is at rest on a healthy release, every unit in `running` a
#     long-running service and running, no "promote" hold anywhere; a stop with nothing printed meets the same end (or
#     nothing was ever promoted); a world that must refuse (a pin there that fails, or gone with nothing to copy) ends
#     refused, saying which; a printed command that refuses prints a way on
#   2 refused means unchanged: the record and every pinned/ folder byte for byte; no stop, start, hold or lift
#   3 holds: another owner's planted holds byte for byte, their units never started here; this run's own holds flushed
#     (each flag before its rename, each drop-in with its folder) and each own flag's drop-in whole
#   4 pins: each entry the record names verifies (but one the world gave failing); a switch's record holds an entry of
#     its own for every Square with a verified point from before it; a refusal at rest that prints the ways on prints
#     each recorded pin's restore, and each printed restore succeeds; (4a) per Square, the oracle's two newest
#     generations are there byte for byte and named by the record; (4b) no file of an entry there and failing is
#     removed; (4c) a run's own copy is of a point from before it; (4d) in moving or restarting, every Square of the set
#     holds an entry that verifies (or a "none" of the run's own, said, or has no verified point from before the run);
#     (4e) at rest, a Square with a verified entry of the run's own holds exactly the oracle's two newest generations;
#     src's folder flushed before each "restarting" write
#   5 exit 0 only with src at the target, every recorded unit that ran running, no long-running service of the set
#     failed or restarting, and no unit outside the record; no run starts a job (Type=oneshot)
#   6 every run says its row ("decide: tN"); the verdict is the row a separate reading of the world gives; no REFUSED line
#     holds next: text, and every printed switch names its 40-character commit
# A printed prepare that says "prepared" leaves a sound release with its true count; one that refuses renames nothing.
# The worlds: written by hand (each QC finding's), and three generated sets (J consult 5): (a) each word of UNIT_TABLE on
# each kind of unit (the Square, its worker, a job) at each stopping point (at rest, moving, restarting); (b) each event
# (a timer, a socket, a boot, a crash, a job at work) in each phase in flight; (c) each pin entry (the run's own, the
# previous and the one before) damaged each way (gone, gone with a point from before the run, half gone, failing, can't
# be read), at rest and in flight; and the sequences (consult 5's (b) between commands, J-r19 item 10): each command
# walked by its first printed way only (QC-j1-r20-17: the other ways are walked in the one-command worlds), unseeded.
# The sampling rule (the full gate within about 12 h at PAR=7; about 14 s a job): every
# world is walked unseeded, with each other way. Seeded (WALK=full): a hand-written world's main path at every call
# and every HAND_READ_STRIDE-th read (2); each other way only from the stop where it leaves the main path (its prefix
# is the main path's own), at every FORK_KILL_STRIDE-th call (2) and FORK_READ_STRIDE-th read (4); a generated world at
# every GEN_KILL_STRIDE-th call (25) and GEN_READ_STRIDE-th read (30), from its fork point. Each stride's offset turns
# with the world's name (a checksum), so the read sites the worlds share are covered across worlds. Every site of
# M5's ln and M6's hold_owners read on a path is seeded besides (a kill at its call, a fail at its read). WALK=sample: a
# hand-written world's every 7th call and 9th read, a generated world unseeded. Then the checks no walk catches, kept
# as rows.
#   bash deploy/test/promote-harness.sh             a sampled walk (WALK=full: the rule above; the gate runs it full;
#                                                    WALK=none: unseeded only; PLAN_ONLY=1: count the jobs, run none)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${PROMOTE_SH:-$HERE/../promote.sh}"
HOLDSH="${HOLD_SH:-$HERE/../hold.sh}"
TABLESH="${TABLE_SH:-$HERE/../hold.sh}"   # the model's UNIT_TABLE (a red run against an older hold.sh keeps this one's)
. "$HERE/systemd-model.sh"
WALK=${WALK:-sample}
HR=${HAND_READ_STRIDE:-2}; FK=${FORK_KILL_STRIDE:-2}; FR=${FORK_READ_STRIDE:-4}; GK=${GEN_KILL_STRIDE:-25}; GR=${GEN_READ_STRIDE:-30}
fails=0; passes=0; unfired=0
ok() { passes=$((passes + 1)); [ -n "${QUIET:-}" ] || echo "PASS $*"; }
bad() { echo "FAIL $*"; fails=$((fails + 1)); }
PREV=1111111111111111111111111111111111111111
NEXT=2222222222222222222222222222222222222222
THIRD=3333333333333333333333333333333333333333
FOURTH=4444444444444444444444444444444444444444
FIFTH=5555555555555555555555555555555555555555
OLD=6666666666666666666666666666666666666666
AT=20261126T120000Z; G1=20261125T120000Z; G0=20261124T120000Z   # a record's at; the generations before it
ENTRY_POINTS="apps/square-server/dist/main.js apps/square-server/dist/cli.js apps/worker/dist/main.js bank/apps/server/dist/main.js bank/apps/server/dist/cli.js apps/gateway/dist/main.js apps/commons/dist/main.js apps/embed/dist/main.js"
PY=/usr/bin/python3

release_dir() { # <dir> <sha> <count>: a prepared release: marker, count, every built entry point, its deploy scripts
  mkdir -p "$1/deploy"
  echo "$2" > "$1/.promoted-build"; echo "$3" > "$1/.schema"
  local e; for e in $ENTRY_POINTS; do mkdir -p "$1/$(dirname "$e")"; : > "$1/$e"; done
  cp "$W/tpl/"* "$1/deploy/"
}
tpl_stubs() { # each release's install.sh and recovery.sh stand-ins, into $W/tpl
  mkdir -p "$W/tpl"
  # install.sh: a handle installed is an empty Square (QC-j1-r20-19: absent, installed-empty or populated, per handle);
  # one there already is refused.
  printf '#!/bin/bash\n"%s/bin/.tick" write install || exit 1\n[ ! -e "%s/sqstate/$1" ] || { echo "install: $1 is there already" >&2; exit 1; }\nmkdir -p "%s/sqstate"; echo empty > "%s/sqstate/$1"; echo "installed $*" >> "%s/installed"\n' "$W" "$W" "$W" "$W" "$W" > "$W/tpl/install.sh"
  # recovery.sh run <h>: a new point (its own stamp, counted), its .sha256, status.json naming it; it fails while the
  # release running is unhealthy (its barrier's health check), or with $W/no-point-<h>. restore <bundle> <h>: only a
  # bundle that exists and verifies.
  cat > "$W/tpl/recovery.sh" <<SH
#!/bin/bash
if [ "\$1" = restore ]; then
  "$W/bin/.tick" write restore || exit 1
  [ -f "\$2" ] && [ -f "\$2.sha256" ] && ( cd "\$(dirname "\$2")" && sha256sum -c --quiet "\$(basename "\$2").sha256" ) || { echo "restore: \$2 is missing or doesn't verify" >&2; exit 1; }
  # (QC-j1-r19-21, -r20-19: only onto an installed, empty Square of that handle; it is populated after)
  [ "\$(cat "$W/sqstate/\$3" 2> /dev/null)" = empty ] || { echo "restore: \$3 isn't an installed, empty Square (\$(cat "$W/sqstate/\$3" 2> /dev/null || echo absent))" >&2; exit 1; }
  echo populated > "$W/sqstate/\$3"
  echo "restored \$2 onto \$3" >> "$W/restored"; exit 0
fi
"$W/bin/.tick" write recovery-run || exit 1
cur=\$(basename "\$(/bin/readlink -f "$W/base/src")")
! grep -qx "\$cur" "$W/unhealthy" 2> /dev/null || { echo "the release running isn't healthy: no point" >&2; exit 1; }
[ ! -e "$W/no-point-\$2" ] || exit 1
n=\$(( \$(cat "$W/pin-count" 2> /dev/null || echo 0) + 1 )); echo "\$n" > "$W/pin-count"
s=20261126T13\$(printf '%02d' "\$n")00Z; o="$W/base/offsite/\$2"; mkdir -p "\$o"
echo "made-up point \$s of \$2" > "\$o/\$s.tar.gpg"; ( cd "\$o" && sha256sum "\$s.tar.gpg" > "\$s.tar.gpg.sha256" )
[ ! -e "$W/sidecar-other" ] || { echo other > "\$o/20261124T000000Z.tar.gpg"; ( cd "\$o" && sha256sum 20261124T000000Z.tar.gpg > "\$s.tar.gpg.sha256" ); }
printf '{"newest": "%s.tar.gpg"}\n' "\$s" > "\$o/status.json"
SH
  chmod +x "$W/tpl/"*
}
# A verified rotating point for a Square (what a pin by copy takes); and one that is there but doesn't verify.
rotating() { # <h> <stamp>
  local o="$W/base/offsite/$1"; mkdir -p "$o"
  echo "rotating point $2 of $1" > "$o/$2.tar.gpg"; ( cd "$o" && sha256sum "$2.tar.gpg" > "$2.tar.gpg.sha256" )
  printf '{"newest": "%s.tar.gpg"}\n' "$2" > "$o/status.json"
}
damaged() { # <h> <stamp>: the newest point, its .sha256 not its digest
  local o="$W/base/offsite/$1"; mkdir -p "$o"
  echo "damaged point $2 of $1" > "$o/$2.tar.gpg"; printf '%064d  %s\n' 0 "$2.tar.gpg" > "$o/$2.tar.gpg.sha256"
  printf '{"newest": "%s.tar.gpg"}\n' "$2" > "$o/status.json"
}
# A unit's state in the model: running, idle, wait (a start waiting in a hold), failed, autorestart (a crash loop).
uset() { local s=$1 u; shift; for u; do echo "$s" > "$W/ust/$u"; done; }
ust_of() { cat "$W/ust/$1" 2> /dev/null || echo idle; }
square() { # <h> <schema> [inactive]: a Square: loaded, listening and (unless inactive) running; its settings and database;
  # its two oneshot jobs (offsite@, bank-backup@: idle, their timers running)
  echo "tensorsquare@$1.service" >> "$W/units"; echo "tensorsquare@$1.socket" >> "$W/sockets"
  uset running "tensorsquare@$1.socket"; [ -n "${3:-}" ] || uset running "tensorsquare@$1.service"
  local j; for j in offsite bank-backup; do
    echo "tensorsquare-$j@$1.service" >> "$W/units"; echo "tensorsquare-$j@$1.service" >> "$W/oneshot"
    echo "tensorsquare-$j@$1.timer" >> "$W/sockets"; uset running "tensorsquare-$j@$1.timer"
  done
  mkdir -p "$W/base/offsite/$1/pinned" "$W/sqstate"; : > "$W/base/config/$1.env"; schema "$1" "$2"; echo populated > "$W/sqstate/$1"
}
worker() { echo "tensorsquare-worker@$1.service" >> "$W/units"; uset running "tensorsquare-worker@$1.service"; } # <h>
deact() { uset idle "$@"; }
crash() { uset autorestart "$@"; } # <units...>: crash-looping (activating, auto-restart)
schema() { mkdir -p "$W/sq/$1"; $PY -I -c 'import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"); d.execute("DELETE FROM schema_migrations"); d.executemany("INSERT INTO schema_migrations VALUES (?, ?)", [(v, "x") for v in range(1, int(sys.argv[2]) + 1)]); d.commit()' "$W/sq/$1/square.db" "$2"; }
plant_hold() { # <scope run|persist> <unit> <owner line, or "" for an older hold.sh's empty flag>
  mkdir -p "$W/hold/$1" "$W/dropins/etc/$2.d"; printf '%s' "${3:+$3$'\n'}" > "$W/hold/$1/$2"
  echo '[Service]' > "$W/dropins/etc/$2.d/zz-tensorsquare-hold.conf"
}
own_hold() { # <units...>: this record's own hold as an earlier quiesce placed it, by the world's hold.sh (whole, flushed)
  ( . "$W/deploy/hold.sh"; NOTICK=1 PATH="$W/bin:$PATH" hold_units persistent "promote $AT" "$@" ) > /dev/null 2>&1
}
QH_ALL='"tensorsquare@qh.service", "tensorsquare-worker@qh.service", "tensorsquare-offsite@qh.service", "tensorsquare-bank-backup@qh.service"'
QH_RAN='"tensorsquare@qh.service", "tensorsquare-worker@qh.service"'
QH_LS='"tensorsquare@qh.socket", "tensorsquare-offsite@qh.timer", "tensorsquare-bank-backup@qh.timer"'
QH_UNITS="tensorsquare@qh.service tensorsquare-worker@qh.service tensorsquare-offsite@qh.service tensorsquare-bank-backup@qh.service"
world() { # world <qh's schema>: PREV knows 72, NEXT and THIRD 73, FOURTH 74, FIFTH 75; src links to PREV; one Square qh
  W=$(mktemp -d)
  mkdir -p "$W/bin" "$W/ust" "$W/deploy" "$W/base/cutover/state" "$W/base/cutover/src/.git" "$W/base/config" "$W/base/toolchain" "$W/etc/systemd/system" "$W/hold" "$W/dropins/etc" "$W/dropins/run"
  : > "$W/base/cutover/src/.git/HEAD"; : > "$W/etc/systemd/system/tensorsquare@.service"; : > "$W/unhealthy"; : > "$W/seen"; : > "$W/bad0"
  tpl_stubs
  release_dir "$W/base/releases/$PREV" "$PREV" 72; release_dir "$W/base/releases/$NEXT" "$NEXT" 73
  release_dir "$W/base/releases/$THIRD" "$THIRD" 73; release_dir "$W/base/releases/$FOURTH" "$FOURTH" 74
  release_dir "$W/base/releases/$FIFTH" "$FIFTH" 75
  : > "$W/base/cutover/state/tensorsquare-qh.lock"
  ln -s "$W/base/releases/$PREV" "$W/base/src"
  # The counter every stand-in calls first (a run's only: NOTICK for the harness's own commands): $W/kill-at kills the
  # run's whole process group at that call; $W/fail-at makes that read fail with no output.
  cat > "$W/bin/.tick" <<SH
#!/bin/bash
[ -z "\${NOTICK:-}" ] || exit 0
n=0; [ ! -f "$W/calls" ] || read -r n < "$W/calls"; n=\$((n + 1)); echo "\$n" > "$W/calls"
if [ -f "$W/kill-at" ]; then read -r k < "$W/kill-at"; if [ "\$k" = "\$n" ]; then rm -f "$W/kill-at"; : > "$W/killed"; read -r g < "$W/pgid"; kill -KILL -- "-\$g"; sleep 5; fi; fi
if [ "\$1" = read ]; then
  r=0; [ ! -f "$W/reads" ] || read -r r < "$W/reads"; r=\$((r + 1)); echo "\$r" > "$W/reads"
  # (M5's ln and M6's hold_owners: their sites noted, so the gate's sample seeds each of them, J consult 5)
  case "\$2" in ln|hold_owners|unhold) echo "\$n:\$r:\$2" >> "$W/sites" ;; esac
  if [ -f "$W/fail-at" ]; then read -r k < "$W/fail-at"; if [ "\$k" = "\$r" ]; then rm -f "$W/fail-at"; echo "\$2" >> "$W/failed"; exit 1; fi; fi
fi
exit 0
SH
  systemd_model "$W" "$TABLESH" || exit 2
  square qh "$1"
  cat > "$W/bin/install" <<'SH'
#!/bin/bash
args=(); skip=0
for a in "$@"; do if [ "$skip" = 1 ]; then skip=0; continue; fi; case "$a" in -o|-g) skip=1;; *) args+=("$a");; esac; done
exec /usr/bin/install "${args[@]}"
SH
  # git: a release's HEAD is its folder's name (or a plain tree's .head); clone, checkout and rev-parse --verify as
  # prepare asks; $W/git-status-fail names a path whose status fails.
  cat > "$W/bin/git" <<SH
#!/bin/bash
d=.; while [ \$# -gt 0 ]; do case "\$1" in -C) d=\$2; shift 2 ;; *) break ;; esac; done
for a; do last=\$a; done
case "\$1" in rev-parse|status) "$W/bin/.tick" read "git \$1" || exit 1 ;; *) "$W/bin/.tick" write "git \$1" || exit 1 ;; esac
case "\$1" in
  clone) mkdir -p "\$last/.git/info" ;;
  checkout) echo "\$last" > "\$d/.head" ;;
  rev-parse) if [ "\${2:-}" = --verify ]; then echo "\${3%%^*}"; elif [ -f "\$d/.head" ]; then cat "\$d/.head"; else basename "\$(/bin/readlink -f "\$d")"; fi ;;   # (the stand-in's own read, uncounted)
  status) [ ! -e "$W/git-status-fail" ] || case "\$d" in *"\$(cat "$W/git-status-fail")"*) exit 128 ;; esac ;;
  *) exit 1 ;;
esac
SH
  # python3: counted (a write when it is the record's own write: its phase into the event log), then the real one.
  cat > "$W/bin/python3" <<SH
#!/bin/bash
k=read; [ "\${2:-}" = - ] && [ "\${3:-}" = "$W/base/cutover/state/promote.json" ] && [ \$# -gt 3 ] && k=write
"$W/bin/.tick" \$k python3 || exit 1
[ "\$k" != write ] || echo "write \$4" >> "$W/events.log"
exec $PY "\$@"
SH
  for c in cp mv; do printf '#!/bin/bash\n"%s/bin/.tick" write %s || exit 1\nexec /bin/%s "$@"\n' "$W" "$c" "$c" > "$W/bin/$c"; done
  # ln (J consult 5, M5): counted, killed at, and failable (its call is a read's too: a seed makes it fail).
  printf '#!/bin/bash\n"%s/bin/.tick" read ln || exit 1\nexec /bin/ln "$@"\n' "$W" > "$W/bin/ln"
  # sha256sum: a read (J-r16 item 1's seed: the check of a pin failing once).
  printf '#!/bin/bash\n"%s/bin/.tick" read sha256sum || exit 1\nexec /usr/bin/sha256sum "$@"\n' "$W" > "$W/bin/sha256sum"
  printf '#!/bin/bash\n"%s/bin/.tick" write sync || exit 1\necho "sync $*" >> "%s/sync.log"; echo "sync $*" >> "%s/events.log"\n' "$W" "$W" "$W" > "$W/bin/sync"
  # wc and readlink: reads (J-r17 item 6's seeds); tar: fails once with $W/tar-fail-once (a checkpoint cut short).
  printf '#!/bin/bash\n"%s/bin/.tick" read wc || exit 1\nexec /usr/bin/wc "$@"\n' "$W" > "$W/bin/wc"
  printf '#!/bin/bash\n"%s/bin/.tick" read readlink || exit 1\nexec /bin/readlink "$@"\n' "$W" > "$W/bin/readlink"
  printf '#!/bin/bash\n[ ! -e "%s/tar-fail-once" ] || { rm -f "%s/tar-fail-once"; echo "tar: cut short" >&2; exit 2; }\nexec /bin/tar "$@"\n' "$W" "$W" > "$W/bin/tar"
  printf '#!/bin/bash\nexit 0\n' > "$W/bin/ss"
  # date: the real one, but a stamp asked while $W/clock-back holds one is that (QC-j1-r19-8: the clock set back)
  printf '#!/bin/bash\nif [ -s "%s/clock-back" ] && [ "${*: -1}" = "+%%Y%%m%%dT%%H%%M%%SZ" ]; then cat "%s/clock-back"; exit 0; fi\nexec /bin/date "$@"\n' "$W" "$W" > "$W/bin/date"
  printf '#!/bin/bash\nwhile [ $# -gt 0 ] && [ "$1" != bash ]; do shift; done\nexec "$@"\n' > "$W/bin/sudo"
  chmod +x "$W/bin/"* "$W/bin/.tick"
  # The toolchain prepare sources (as tensorsquare): pnpm builds every entry point; node answers the release's own count
  # (from $W/counts/<sha>, as its built code would).
  mkdir -p "$W/counts"; echo 72 > "$W/counts/$PREV"; echo 73 > "$W/counts/$NEXT"; echo 73 > "$W/counts/$THIRD"; echo 74 > "$W/counts/$FOURTH"; echo 75 > "$W/counts/$FIFTH"; echo 70 > "$W/counts/$OLD"
  # (A build with $W/pnpm-omit-cli-once lacks the Square's cli.js, once; every build holds the deploy scripts.)
  printf 'pnpm() { [ "$1" = build ] || return 0; local e; for e in %s; do [ "$e" != apps/square-server/dist/cli.js ] || [ ! -e "%s/pnpm-omit-cli-once" ] || { rm -f "%s/pnpm-omit-cli-once"; continue; }; mkdir -p "$(dirname "$e")"; : > "$e"; done; mkdir -p deploy; cp "%s/tpl/"* deploy/; }\nnode() { local d; d=$(basename "$(cd ../.. && pwd)"); [ "$d" != src ] || d=$(cat ../../.head); cat "%s/counts/${d%%.partial}"; }\n' "$ENTRY_POINTS" "$W" "$W" "$W" "$W" > "$W/base/toolchain/env.sh"
  # The health check (J-r17 M2): every unit it is asked about running (not crash-looping), and the release src names
  # not in $W/unhealthy.
  printf 'healthy() { shift; local u; for u; do [ "$u" != -- ] || break; [ "$(cat "%s/ust/$u" 2> /dev/null)" = running ] || return 1; done; ! grep -qx "$(basename "$(/bin/readlink -f "%s/base/src")")" "%s/unhealthy"; }\n' "$W" "$W" "$W" > "$W/deploy/health.sh"
  sed -e "s#^HOLD_RUN=.*#HOLD_RUN=$W/hold/run#" -e "s#^HOLD_PERSIST=.*#HOLD_PERSIST=$W/hold/persist#" \
      -e "s#^HOLD_DROPINS_ETC=.*#HOLD_DROPINS_ETC=$W/dropins/etc#" -e "s#^HOLD_DROPINS_RUN=.*#HOLD_DROPINS_RUN=$W/dropins/run#" -e "s#^HOLD_LOCK=.*#HOLD_LOCK=$W/hold.lock#" "$HOLDSH" > "$W/deploy/hold.sh"
  # (J-r19 item 6: _unhold's read of each flag counted and failable, M6's form)
  $PY -I - "$W/deploy/hold.sh" "$W" <<'PY'
import sys
p, w = sys.argv[1:]
s = open(p).read()
s = s.replace('o=$(_hold_line "$f") || {', 'o=$("%s/bin/.tick" read unhold && _hold_line "$f") || {' % w)
open(p, 'w').write(s)
PY
  sed -e 's/^\[ "$(id -u)" = 0 \] || .*/:/' \
      -e "s#^TS=/srv/tensorsquare\$#TS=$W/base#" \
      -e "s#/var/lib/private/tensorsquare/#$W/sq/#g" \
      -e "s#etc/systemd/system/\"\$prefix\"#${W#/}/etc/systemd/system/\"\$prefix\"#" \
      -e "s#etc/systemd/system/tensor-\\*#${W#/}/etc/systemd/system/tensor-*#" \
      "$SCRIPT" > "$W/deploy/promote.sh"
  # M6 (J consult 5): release's read of each unit's hold owners before its start, counted and failable as a read.
  $PY -I - "$W/deploy/promote.sh" "$W" <<'PY'
import sys
p, w = sys.argv[1:]
s = open(p).read()
a = 'os=$(hold_owners "$u") || die "couldn\'t read $u\'s hold flag: rerun to resume"'
s = s.replace(a, 'os=$("%s/bin/.tick" read hold_owners && hold_owners "$u") || die "couldn\'t read $u\'s hold flag: rerun to resume"' % w)
open(p, 'w').write(s)
PY
  # Every release holds the deploy scripts (J-r17 M3): a printed path is run as printed.
  cp "$W/deploy/promote.sh" "$W/deploy/health.sh" "$W/deploy/hold.sh" "$W/tpl/"
  local r; for r in "$W/base/releases"/*/; do cp "$W/tpl/"* "$r/deploy/"; done
}
st() { $PY -I -c 'import json, sys; v = json.load(open(sys.argv[1])).get(sys.argv[2]); print(" ".join(v) if isinstance(v, list) else ("" if v is None else v))' "$W/base/cutover/state/promote.json" "$1" 2> /dev/null; }
# The record's ledger as the walk reads it (J consult 5, Q1): `pins`, or an older record's points, switch_points and
# prior_points (gens: at, switch_at, prior_at), one entry "<h>:<gen>:<how>:<path>" a line.
hl() {
  $PY -I - "$W/base/cutover/state/promote.json" 2> /dev/null <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(0)
if 'pins' in d:
    for e in d['pins']:
        print(e)
else:
    for key, gk in (('prior_points', 'prior_at'), ('switch_points', 'switch_at'), ('points', 'at')):
        for e in d.get(key) or []:
            h, p = e.split(':', 1)
            print(f"{h}:{d.get(gk) or '0'}:run:{p}")
PY
}
own_path() { hl | awk -F: -v a="$(st at)" -v h="${1:-qh}" '$1 == h && $2 == a && $3 != "none" {print $4; exit}'; } # [h]
phase_now() { if [ -f "$W/base/cutover/state/promote.json" ]; then st phase; else echo none; fi; }
name_of() { case "$1" in "$OLD") echo OLD ;; "$PREV") echo PREV ;; "$NEXT") echo NEXT ;; "$THIRD") echo THIRD ;; "$FOURTH") echo FOURTH ;; "$FIFTH") echo FIFTH ;; *) echo "$1" ;; esac; }
src_now() { if [ -L "$W/base/src" ]; then name_of "$(basename "$(readlink -f "$W/base/src")")"; elif [ -d "$W/base/src" ]; then echo plain; else echo missing; fi; }
count() { cat "$W/base/releases/$1/.schema" 2> /dev/null || cat "$W/counts/$1" 2> /dev/null || cat "$W/base/src/.schema"; }
hof() { printf '%s\n' "$@" | sed -nE 's/^tensorsquare(-[a-z-]+)?@([a-z][a-z0-9-]*)\.(service|socket|timer)$/\2/p' | sort -u; }
pin_ok() { local f=$1 want name; [ -f "$f" ] && [ -f "$f.sha256" ] && read -r want name < "$f.sha256" 2> /dev/null && [ "$name" = "$(basename "$f")" ] && [ "$(sha256sum "$f" | cut -d' ' -f1)" = "$want" ]; }
has_point() { local b; for b in "$W/base/offsite/$1"/*.tar.gpg; do pin_ok "$b" && return 0; done; return 1; } # <h>: a verified rotating point
has_point_before() { # <h> <stamp>: a verified rotating point stamped before it
  local b n; for b in "$W/base/offsite/$1"/*.tar.gpg; do n=$(basename "$b" .tar.gpg); [[ "$n" < "$2" ]] && pin_ok "$b" && return 0; done; return 1
}
# The record as a reading of the world (state, pins); planted holds; a snapshot for "unchanged".
state() { printf '%s\n' "$1" > "$W/base/cutover/state/promote.json"; }
rec() { # <phase> <kind> <previous> <target> <floor or -> [ledger entries, joined by ", "]; its set from REC_UNITS,
  # REC_RUNNING and REC_LS (JSON lists' insides) or qh's Square alone
  local fl=""; [ "$5" = - ] || fl=", \"floor\": \"$5\""
  state "{\"phase\": \"$1\", \"kind\": \"$2\", \"previous\": \"$3\", \"target\": \"$4\", \"at\": \"$AT\", \"checkpoint\": \"x\"$fl, \"units\": [${REC_UNITS:-\"tensorsquare@qh.service\"}], \"running\": [${REC_RUNNING:-\"tensorsquare@qh.service\"}], \"listeners\": [${REC_LS:-\"tensorsquare@qh.socket\"}], \"pins\": [${6:-}]}"
}
pinf() { # <stamp> [h]: a pinned point's two files; prints its path
  local p="$W/base/offsite/${2:-qh}/pinned/$1.tar.gpg"; mkdir -p "$(dirname "$p")"
  echo "the pin of $1" > "$p"; ( cd "$(dirname "$p")" && sha256sum "$(basename "$p")" > "$(basename "$p").sha256" ); printf '%s' "$p"
}
pinx() { local p; p=$(pinf "$1" "${3:-qh}"); printf '"%s:%s:run:%s"' "${3:-qh}" "${2:-$AT}" "$p"; } # <stamp> [gen] [h]: a run pin's entry
pin1() { pinx 20261126T115900Z; }
copyx() { # <h> <stamp> [gen]: a copy pin of that rotating point, as a ledger entry
  local o="$W/base/offsite/$1"; cp -p "$o/$2.tar.gpg" "$o/$2.tar.gpg.sha256" "$o/pinned/"; printf '"%s:%s:copy:%s"' "$1" "${3:-$AT}" "$o/pinned/$2.tar.gpg"
}
snapshot() { # <file> [<staging folder>...]: what "refused means unchanged" compares (the folders given left out)
  local o=$1 x=() d; shift; for d; do x+=(-not -path "$d/*"); done
  { cat "$W/base/cutover/state/promote.json" 2> /dev/null; find "$W/base/offsite" -path '*/pinned/*' -type f "${x[@]}" -print0 2> /dev/null | sort -z | xargs -0 -r sha256sum 2> /dev/null; find "$W/hold" -type f -print0 | sort -z | xargs -0 -r sha256sum; readlink "$W/base/src"; } > "$o"
}
# The oracle (J consult 5, M8; J-r19 items 1 and 10): every pin the walk has seen in a record past checkpointing (an
# entry of a record stopped there, of its own run, never happened), verified when seen: "<seq> <h> <gen> <path>
# <digest>", one line per Square and generation, <seq> the order the walk saw it (a world's own entries by gen). A
# kept pin's bytes never change (QC-j1-r19-19: a changed digest fails, never adopted); a generation's file changes only
# when its own was gone and a copy now stands for it.
seen_note() { # [case]
  [ -f "$W/base/cutover/state/promote.json" ] || return 0
  local c=${1:-the world} p at h g w f d n o od
  p=$(phase_now); at=$(st at)
  while IFS=: read -r h g w f; do
    [ -n "$h" ] && [ "$w" != none ] || continue
    [ "$g" != "$at" ] || [ "$p" != checkpointing ] || continue
    pin_ok "$f" || continue
    d=$(sha256sum < "$f" | cut -d' ' -f1)
    read -r _ _ _ o od <<< "$(awk -v h="$h" -v g="$g" '$2 == h && $3 == g' "$W/seen" | tail -n 1)"
    if [ -n "${o:-}" ]; then
      [ "$o" = "$f" ] && [ "$od" = "$d" ] && continue
      if [ "$o" = "$f" ]; then bad "$c: property 4a: $f ($h, generation $g), a pin the walk saw verified, now has other bytes"; continue; fi
      [ ! -e "$o" ] && [ "$w" = copy ] || { bad "$c: property 4a: $h's generation $g names $f, and its pin $o is still there"; continue; }
      awk -v h="$h" -v g="$g" '!($2 == h && $3 == g)' "$W/seen" > "$W/seen.t"; mv "$W/seen.t" "$W/seen"
    fi
    n=$(( $(cat "$W/seq" 2> /dev/null || echo 0) + 1 )); echo "$n" > "$W/seq"
    echo "$n $h $g $f $d" >> "$W/seen"
  done < <(hl | sort -t: -k2,2)
}
top2() { # <h>: the oracle's two newest distinct files ("<path> <digest>"), newest first
  awk -v h="$1" '$2 == h' "$W/seen" | sort -k1,1nr | awk '!s[$4]++ {print $4, $5}' | head -n 2
}
members_note() { # QC-j1-r20-18: each member of a pin the world gives failing (bad0), as its raw digest
  local f m; while IFS= read -r f; do for m in "$f" "$f.sha256"; do [ ! -e "$m" ] || echo "$m $(sha256sum < "$m" 2> /dev/null | cut -d' ' -f1)"; done; done < "$W/bad0" > "$W/members0"
}
members_check() { # <case>: 4b: each of them still there, byte for byte (a pin there but failing is never removed or rewritten)
  local m d; while read -r m d; do [ -e "$m" ] && [ "$(sha256sum < "$m" 2> /dev/null | cut -d' ' -f1)" = "$d" ] || bad "$1: property 4b: $m, a member of a pin there but failing, was removed or changed"; done < "$W/members0"
}
bad_named() { # the entries the record names whose file is there and fails (or can't be read): "<path>" a line; not a
  # record stopped in checkpointing's own (that run never happened: a pin of it cut off half placed goes with it)
  local h g w f p at; p=$(phase_now); at=$(st at)
  while IFS=: read -r h g w f; do
    [ "$p" = checkpointing ] && [ "$g" = "$at" ] && continue
    [ "$w" != none ] && { [ -e "$f" ] || [ -e "$f.sha256" ]; } && ! pin_ok "$f" && echo "$f"
  done < <(hl); return 0
}
pins_check() { # <case>: 4a, 4c, 4e after a run (4f in check_run)
  local c=$1 h g f d p at own w e ok_f want
  p=$(phase_now); at=$(st at)
  for h in $(awk '{print $2}' "$W/seen" | sort -u); do
    while read -r f d; do
      [ -n "$f" ] || continue
      [ -f "$f" ] && [ "$(sha256sum < "$f" | cut -d' ' -f1)" = "$d" ] || bad "$c: property 4a: $f ($h: one of its two newest pins) is gone or changed"
      [ ! -f "$W/base/cutover/state/promote.json" ] || hl | grep -qE "^$h:[^:]*:[a-z]+:$f\$" || bad "$c: property 4a: the record no longer names $f ($h: one of its two newest pins)"
    done <<< "$(top2 "$h")"
  done
  cmp -s "$W/rec0" "$W/base/cutover/state/promote.json" 2> /dev/null && return 0
  [ -f "$W/base/cutover/state/promote.json" ] || return 0
  # 4c: a copy a resume made (in flight) is of a point from before the run (a fresh run's copies come before it moves)
  if [ "$(cat "$W/pre.at" 2> /dev/null)" = "$at" ]; then
    while IFS=: read -r h g w f; do
      [ "$g" = "$at" ] && [ "$w" = copy ] || continue
      grep -qxF "$h:$g:$w:$f" "$W/pre.hl" 2> /dev/null && continue
      [[ "$(basename "$f" .tar.gpg)" < "$at" ]] || bad "$c: property 4c: $h's copy pin $f, made in flight, is of a point from after the run began ($at)"
    done < <(hl)
  fi
  # 4e: at rest, a Square with a verified entry of the run's own holds exactly the oracle's two newest files
  case "$p" in switched|rolled_back) ;; *) return 0 ;; esac
  for h in $(hl | cut -d: -f1 | sort -u); do
    own=$(own_path "$h"); [ -n "$own" ] && pin_ok "$own" || continue
    ok_f=$(hl | awk -F: -v h="$h" '$1 == h && $3 != "none" {print $4}' | while read -r f; do pin_ok "$f" && echo "$f"; done | sort -u | tr '\n' ' ')
    want=$(top2 "$h" | awk '{print $1}' | sort -u | tr '\n' ' ')
    [ "$ok_f" = "$want" ] || bad "$c: property 4e: at rest $h's verified pins are [${ok_f% }], the oracle's two newest [${want% }]"
  done
}

# ---- one run, seeded, and its properties --------------------------------------------------------------------------
promote() { # [@<script path>] <args...>: the run in its own process group (a kill seed ends the whole group); output in
  # $W/out.txt; the world's own copy of the script unless a path is given (a printed one, or a release's own)
  local sc="$W/deploy/promote.sh"; case "${1:-}" in @*) sc=${1#@}; shift ;; esac
  rm -f "$W/killed"; echo "run" >> "$W/events.log"
  PATH="$W/bin:$PATH" TS_PROMOTE_BASE="$W/base" setsid -w bash -c 'echo $$ > "$1/pgid"; shift; exec bash "$@"' _ "$W" "$sc" "$@" > "$W/out.txt" 2>&1 < /dev/null
  local rc=$?; cat "$W/out.txt" >> "$W/allout.txt"; return "$rc"
}
runcmd() { # <line>: a printed command other than promote.sh, run as printed in its own process group, counted (J consult
  # 5, M4: a seed reaches it as it reaches a promote.sh run); output in $W/cmd.txt
  rm -f "$W/killed"
  PATH="$W/bin:$PATH" setsid -w bash -c 'echo $$ > "$1/pgid"; eval "$2"' _ "$W" "$1" > "$W/cmd.txt" 2>&1 < /dev/null
}
row_of() { sed -n 's/.*decide: \(t[0-9]*\).*/\1/p' "$W/out.txt" | head -n 1; }
check_run() { # <case> <rc> <verb>: properties 2 to 5 after one run (5: a switch or rollback only)
  local c=$1 rc=$2 verb=${3:-} u p k f h d g w a
  # 2: a refusal that says nothing changed changed nothing (the snapshot taken before the run, and no stop, start or hold)
  if [ ! -e "$W/killed" ] && grep -q 'REFUSED: .*nothing changed' "$W/out.txt"; then
    # (only a pinned/.new-<stamp> folder the run itself named as kept, its record unreadable, is excused)
    local kept; kept=$(sed -n 's#^[^ ]* \(/[^ ]*/pinned/\.new-[0-9]\{8\}T[0-9]\{6\}Z\) is kept: the record couldn.t be read to say whose it is.*#\1#p' "$W/out.txt")
    # shellcheck disable=SC2086
    snapshot "$W/after" $kept
    cmp -s "$W/before" "$W/after" || bad "$c: property 2: a refusal that says 'nothing changed' changed the record, a pin, a hold or src ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-160))"
    ! grep -qE '^systemctl (stop|start|mask|unmask) ' "$W/sysrun.log" || bad "$c: property 2: a refusal stopped or started a unit ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-120))"
  fi
  # 3: planted holds untouched, their units never started; this record's own holds flushed
  if [ -s "$W/planted" ]; then
    find "$W/hold" -type f -print0 | sort -z | xargs -0 -r sha256sum | grep -F -f "$W/planted.names" > "$W/planted.now" || true
    cmp -s "$W/planted" "$W/planted.now" || bad "$c: property 3: another owner's hold was changed"
    for u in $(cat "$W/planted.units"); do ! grep -qE "^systemctl start .*\\b$u\\b" <(grep -vE '\((a queued connection|a timer fired)\)' "$W/sysrun.log") || bad "$c: property 3: $u, held by another owner, was started"; done
  fi
  # (J-r22 item 1, QC-j1-r22-o2: every flag has its drop-in: a lift never removes the drop-in of another owner's hold)
  for f in $(find "$W/hold" -type f ! -name '.*' 2> /dev/null); do u=$(basename "$f"); [ -e "$W/dropins/etc/$u.d/zz-tensorsquare-hold.conf" ] || [ -e "$W/dropins/run/$u.d/zz-tensorsquare-hold.conf" ] || bad "$c: property 3: $u has a hold flag without its drop-in ($f)"; done
  for f in $(find "$W/hold" -type f ! -name '.*' 2> /dev/null); do   # a flag's .new (a run cut off) isn't a flag
    case "$(head -n 1 "$f")" in "promote "*) ;; *) continue ;; esac
    u=$(basename "$f"); d=$(dirname "$f")
    grep -qxF "sync $d/.$u.new" "$W/sync.log" 2> /dev/null || bad "$c: property 3: $u's hold flag wasn't flushed before its rename"
    grep -F "sync $W/dropins/" "$W/sync.log" 2> /dev/null | grep -qF "/$u.d" || bad "$c: property 3: $u's hold drop-in wasn't flushed"
    d=$W/dropins/run; [[ "$f" == "$W/hold/persist/"* ]] && d=$W/dropins/etc
    grep -q '^ExecStartPre=' "$d/$u.d/zz-tensorsquare-hold.conf" 2> /dev/null && grep -q '^TimeoutStartSec=infinity' "$d/$u.d/zz-tensorsquare-hold.conf" || bad "$c: property 3: $u's hold drop-in isn't whole"
  done
  # 4: every entry the record names verifies (but one the world gave failing or gone: bad0), when the record is one a
  # run of this walk wrote and past checkpointing; a switch's record holds an entry of its own for every Square with a
  # verified point from before it; a refusal at rest printing the ways on prints each restore
  if [ "$(phase_now)" != checkpointing ] && [ "$(phase_now)" != none ] && ! cmp -s "$W/rec0" "$W/base/cutover/state/promote.json"; then
    a=$(st at)
    while IFS=: read -r h g w f; do [ "$w" != none ] || continue; pin_ok "$f" || grep -qxF "$f" "$W/bad0" || bad "$c: property 4: the record names $f ($h, generation $g), which isn't there or doesn't verify"; done < <(hl)
    # (J-r19 item 4: at rest the record names only pins in place: one the world gave gone is no excuse)
    case "$(phase_now)" in switched|rolled_back)
      while IFS=: read -r h g w f; do [ "$w" != none ] || continue; [ -e "$f" ] || [ -e "$f.sha256" ] || bad "$c: property 4: at rest the record still names $f ($h, generation $g), which is gone"; done < <(hl) ;;
    esac
    # (only a record this run wrote: a Square installed since an earlier run's record has no entry of that run's own)
    if [ "$(st kind)" = switch ] && ! cmp -s "$W/rec.pre" "$W/base/cutover/state/promote.json"; then
      # shellcheck disable=SC2046
      for h in $( { hof $(st units); ls "$W/base/config" | sed 's/\.env$//'; } | sort -u); do
        # (J-r19 item 2: every Square of the set, and every installed one, holds an entry of the switch's own: a pin, or a
        # "none" said; a pin with a verified point from before the switch)
        hl | grep -qE "^$h:$a:(run|copy|none):" || bad "$c: property 4: $h holds no entry of the switch's own (generation $a)"
        ! has_point_before "$h" "$a" || hl | grep -qE "^$h:$a:(run|copy):" || bad "$c: property 4: $h has a verified recovery point from before the switch but no pin of the switch's own"
      done
    fi
  fi
  case "$([ -e "$W/killed" ] || row_of)" in
    t5|t8) if ! grep -q "couldn't read" "$W/out.txt"; then
      # (a Square whose ranking couldn't be read is said, its restores not printed)
      while IFS=: read -r h g w f; do [ "$w" != none ] && pin_ok "$f" || continue; ! grep -qF "couldn't rank $h's pins: its restores aren't printed here" "$W/out.txt" || continue; grep -qF "recovery.sh restore $f <new handle>" "$W/out.txt" || bad "$c: property 4: the refusal at rest doesn't print the restore of $f"; done < <(hl)
    fi ;;
  esac
  for f in $(grep -oE 'recovery\.sh restore [^ ]+' "$W/out.txt" | cut -d' ' -f3); do pin_ok "$f" || bad "$c: property 4: a printed restore names $f, which isn't there or doesn't verify"; done
  [ ! -f "$W/members0" ] || members_check "$c"
  # 4b: no file of an entry there and failing (before this run) is removed
  while IFS= read -r f; do [ -z "$f" ] || [ -e "$f" ] || [ -e "$f.sha256" ] || bad "$c: property 4b: $f, a pin there that failed to verify, was removed"; done < "$W/badnamed.before"
  # 4d: in moving or restarting, every Square of the set holds an entry that verifies, or a "none" of the run's own
  # (said), or has no verified point from before the run
  cmp -s "$W/rec0" "$W/base/cutover/state/promote.json" || case "$(phase_now)" in moving|restarting)
    a=$(st at)
    # shellcheck disable=SC2046
    for h in $(hof $(st units)); do
      k=; while IFS=: read -r p g w f; do [ "$p" = "$h" ] || continue; { [ "$w" != none ] && pin_ok "$f"; } || { [ "$w" = none ] && [ "$g" = "$a" ]; } && k=1; done < <(hl)
      [ -n "$k" ] || ! has_point_before "$h" "$a" || bad "$c: property 4d: in $(phase_now), $h holds no entry that verifies, and has a verified point from before the run"
    done ;;
  esac
  # 4f (J-r19 item 1): no file an entry the record keeps names is removed (it was there before the run)
  while IFS=: read -r h g w f; do
    [ "$w" != none ] || continue
    grep -qxF "$f" "$W/pre.files" 2> /dev/null && [ ! -e "$f" ] && bad "$c: property 4f: $f, which the record still names ($h, generation $g), was removed"
  done < <(hl)
  seen_note "$c"; pins_check "$c"
  # 1 (J-r20 item 1): a run is never refused on a start waiting in its own hold (the lift serves the set's own)
  ! grep -q 'REFUSED: .*keeps waiting in a hold' "$W/out.txt" || bad "$c: property 1: the run was refused on a start waiting in its own hold ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-160))"
  # 4: src's folder flushed between a move ("moving") and the "restarting" write that follows it
  awk -v b="sync $W/base" '$0 == "run" { m = 0 } $0 == b { s = 1 } /^write / { if ($2 == "restarting" && m && !s) bad = 1; m = ($2 == "moving"); s = 0 } END { exit bad }' "$W/events.log" 2> /dev/null || bad "$c: property 4: a restarting write came before src's folder was flushed"
  # 5: no run starts a job (its timer runs it)
  for u in $(grep -vE '\((a queued connection|a timer fired)\)' "$W/sysrun.log" | sed -n 's/^systemctl start //p' | sed 's/ (.*//' | tr ' ' '\n' | grep -v '^-'); do ! grep -qxF "$u" "$W/oneshot" || bad "$c: property 5: the run started $u, a job"; done
  # 5: exit 0 only at the target, with what ran running and nothing outside the record
  if [ "$rc" = 0 ] && [ -f "$W/base/cutover/state/promote.json" ] && { [ "$verb" = switch ] || [ "$verb" = rollback ]; }; then
    [ "$(readlink -f "$W/base/src")" = "$(readlink -f "$W/base/releases/$(st target)")" ] || bad "$c: property 5: exit 0 with src at $(readlink -f "$W/base/src"), not releases/$(name_of "$(st target)")"
    for u in $(st running); do grep -qxF "$u" "$W/oneshot" && continue; [ "$(ust_of "$u")" = running ] || bad "$c: property 5: exit 0 with $u (it ran) $(ust_of "$u"), not running"; done
    for u in $(st units); do grep -qxF "$u" "$W/oneshot" && continue; case "$(ust_of "$u")" in autorestart|failed) bad "$c: property 5: exit 0 with $u (a long-running service of the set) $(ust_of "$u")" ;; esac; done
    for u in $(cat "$W/units"); do grep -qxF "$u" "$W/planted.units" 2> /dev/null && continue; [[ " $(st units) " == *" $u "* ]] || bad "$c: property 5: exit 0 with $u using src outside the record"; done
  fi
}
# 6: the row a separate reading of the world gives, before the run (the oracle reads the record and the model only).
oracle() { # <switch|rollback> [X]: prints the expected row
  local c=$1 x=${2:-} p k tg pv cls cur cnt fl ok h v e sound cov a u
  if [ "$c" = switch ] && ! [[ "$x" =~ ^[0-9a-f]{40}$ ]]; then echo t13; return; fi
  p=$(phase_now); case "$p" in none) cls=none ;; quiescing|moving|restarting) cls=flight ;; *) cls=rest ;; esac
  cur=$(basename "$(readlink -f "$W/base/src")"); [ -L "$W/base/src" ] || cur=$(cat "$W/base/src/.head" 2> /dev/null)
  k=$(st kind); tg=$(st target); pv=$(st previous); a=$(st at)
  if [ "$c" = rollback ]; then
    [ "$cls" != none ] || { echo t7; return; }
    if [ "$p" = checkpointing ] && [ "$k" = switch ]; then echo t7; return; fi
    if [ "$k" = rollback ] && { [ "$cls" = flight ] || [ "$p" = checkpointing ]; }; then x=$tg; else x=$pv; fi
    if [ "$cls" = rest ] && [ "$x" = "$cur" ] && { [ ! -L "$W/base/src" ] || [ "$(readlink -f "$W/base/src")" = "$(readlink -f "$W/base/releases/$x")" ]; } && [ "$p" != checkpointing ]; then echo t7; return; fi
  fi
  # t1: sound: its marker, every built entry point, a count of at most 9 digits that is its build's; or the plain src at
  # it, built
  sound=1
  if [ -f "$W/base/releases/$x/.promoted-build" ]; then
    [ "$(cat "$W/base/releases/$x/.promoted-build")" = "$x" ] || sound=
    for e in $ENTRY_POINTS; do [ -f "$W/base/releases/$x/$e" ] || sound=; done
    [ ! -e "$W/base/releases/$x/.schema" ] || { grep -qxE '[0-9]{1,9}' "$W/base/releases/$x/.schema" && [ "$(cat "$W/base/releases/$x/.schema")" = "$(cat "$W/counts/$x" 2> /dev/null)" ]; } || sound=
  elif [ -L "$W/base/src" ] || [ "$x" != "$cur" ]; then sound=
  else for e in $ENTRY_POINTS; do [ -f "$W/base/src/$e" ] || sound=; done; fi
  [ -n "$sound" ] || { echo t1; return; }
  cnt=$(count "$x")
  fl=$(st floor); [ -n "$fl" ] || { if [ "$cls" = none ]; then fl=$(count "$cur"); else fl=$( { count "$pv"; count "$tg"; } | sort -n | tail -1); fi; }
  [[ "$fl" =~ ^[0-9]{1,9}$ ]] || { echo t13; return; }   # a floor that is not a count: refused
  ok=1; [ "$cnt" -ge "$fl" ] || ok=
  # (nor below the running release's own count, as fits takes it)
  # (QC-post-ship-5 = O1: at rest only; in flight the record's floor holds it)
  if [ "$cls" != flight ]; then local frun; frun=$(count "$cur" 2> /dev/null); [ -z "$frun" ] || [ "$cnt" -ge "$frun" ] || ok=; fi
  for h in $(ls "$W/sq"); do v=$($PY -I -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").fetchone()[0])' "$W/sq/$h/square.db"); [ "$v" -le "$cnt" ] || ok=; done
  if [ "$cls" = flight ]; then
    [ -n "$ok" ] || { echo t12; return; }
    [ "$x" != "$tg" ] || { echo t9; return; }
    # t10 when every Square of the set has an entry of the run's own that verifies (or the counts are the same)
    cov=1
    # shellcheck disable=SC2046
    for h in $(hof $(st units)); do e=$(own_path "$h"); [ -n "$e" ] && pin_ok "$e" || cov=; done
    # (J-r21 item 7, QC-j1-r21-20: a set with no Square has nothing to pin: covered, as own_pins says)
    if [ -n "$cov" ] || [ "$cnt" = "$fl" ]; then echo t10; else echo t11; fi; return
  fi
  if [ "$x" = "$cur" ] && { [ ! -L "$W/base/src" ] || [ "$(readlink -f "$W/base/src")" = "$(readlink -f "$W/base/releases/$x")" ]; }; then echo t2; return; fi
  if [ -n "$ok" ]; then
    [ "$c" != rollback ] || { echo t6; return; }
    grep -qx "$cur" "$W/unhealthy" && { echo t4; return; }
    # a long-running service (not a job, not a Square another owner holds) failed or restarting
    for u in $(cat "$W/units"); do grep -qxF "$u" "$W/oneshot" && continue; grep -qxF "$u" "$W/planted.units" 2> /dev/null && continue
      case "$(ust_of "$u")" in autorestart|failed) echo t4; return ;; esac; done
    echo t3; return
  fi
  if [ "$c" = rollback ]; then echo t8; else echo t5; fi
}
step() { # <case> [@<script>] <args...>: one run, with properties 2-6; sets RC
  local c=$1; shift
  LAST=("$@")
  local at=; case "${1:-}" in @*) at=$1; shift ;; esac
  local want=; case "${1:-}" in switch|rollback) want=$(oracle "$@") ;; esac
  snapshot "$W/before"; cp "$W/systemctl.log" "$W/systemctl.log.0" 2> /dev/null || : > "$W/systemctl.log.0"
  bad_named > "$W/badnamed.before"
  hl > "$W/pre.hl"; st at > "$W/pre.at" 2> /dev/null || : > "$W/pre.at"
  cp "$W/base/cutover/state/promote.json" "$W/rec.pre" 2> /dev/null || : > "$W/rec.pre"
  while IFS=: read -r _ _ w f; do [ "$w" != none ] && [ -e "$f" ] && echo "$f"; done < "$W/pre.hl" > "$W/pre.files"
  promote ${at:+"$at"} "$@"; RC=$?
  { diff "$W/systemctl.log.0" "$W/systemctl.log" 2> /dev/null || true; } | sed -n 's/^> //p' > "$W/sysrun.log"
  if [ ! -e "$W/killed" ] && [ -n "$want" ]; then
    local got; got=$(row_of)
    [ -z "$got" ] || echo "$got" >> "$W/rows"
    if [ -z "$got" ]; then bad "$c: property 6: the run said no row ($*; $(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-120))"
    elif [ "$got" != t13 ] && [ "$got" != "$want" ]; then bad "$c: property 6: decide gave $got, the world reads $want ($*)"; fi
  fi
  ! grep -q 'REFUSED: .*next:' "$W/out.txt" || bad "$c: property 6: a REFUSED line holds next: text ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-160))"
  ! grep -E '^next: .*promote\.sh switch' "$W/out.txt" | grep -vqE 'promote\.sh switch ([0-9a-f]{40}|<fixed commit>)$' || bad "$c: property 6: a printed switch lacks its 40-character commit ($(grep -E '^next: .*switch' "$W/out.txt" | head -1 | cut -c1-160))"
  check_run "$c" "$RC" "${1:-}"
}
fill() { # a printed command with only its placeholders filled: <fixed commit> -> FOURTH (a release that fits)
  local l=$1
  l=${l//<fixed commit>/$FOURTH}; l=${l//<new handle>/qr}; l=${l//<port>/7799}; l=${l//<key file>//dev/null}
  printf '%s' "$l"
}
prepared_ok() { # <case> <sha>: a prepare that said "prepared" left a sound release, its count its build's
  local d="$W/base/releases/$2" e
  [ "$(cat "$d/.promoted-build" 2> /dev/null)" = "$2" ] && [ ! -e "$d/$2.partial" ] || { bad "$1: a printed prepare said prepared, and releases/$(name_of "$2") isn't sound"; return 1; }
  for e in $ENTRY_POINTS; do [ -f "$d/$e" ] || { bad "$1: a printed prepare left releases/$(name_of "$2") without $e"; return 1; }; done
  [ ! -e "$d/.schema" ] || [ "$(cat "$d/.schema")" = "$(cat "$W/counts/$2")" ] || { bad "$1: a printed prepare left releases/$(name_of "$2") with a .schema of $(cat "$d/.schema"), its build knows $(cat "$W/counts/$2")"; return 1; }
}
rel_state() { [ -e "$W/base/releases/$1" ] && { cat "$W/base/releases/$1/.promoted-build" 2> /dev/null; ls "$W/base/releases/$1" | sort | tr '\n' ' '; } || echo absent; }
noway() { # <case> <line>: a printed command that refused must print a way on (J consult 5); but "nothing to do" at
  # rest on a healthy release (t2, t7: a command printed again after its run had finished) is the end itself
  [ "$RC" != 0 ] && [ ! -e "$W/killed" ] && ! grep -q '^next: ' "$W/out.txt" || return 0
  case "$(row_of)" in t2|t7) ! at_rest_healthy || return 0 ;; esac
  # (the walk's own first command printed again after a read that failed: its refusal is the world's own end)
  local fa=${2##*deploy/promote.sh }; fa=${fa% }; [ "$fa" != "${FIRST_ARGS:-}" ] || return 0
  bad "$1: a printed command refused with no way on: '$2' ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-160))"
}
run_next() { # <case> <line>: one printed command, run as printed (its own script path) but for its placeholders
  local c=$1 l a sc x r0
  l=$(fill "$2")
  case "$l" in
    "bash "*"deploy/promote.sh "*) sc=${l#bash }; sc=${sc%% *}; a=${l#*deploy/promote.sh }
      [ -f "$sc" ] || { bad "$c: a printed script that isn't there: $sc"; return 1; }
      case "$a" in
        "prepare "*) x=${a#prepare }; x=${x%% *}; r0=$(rel_state "$x"); step "$c" "@$sc" $a
          if [ "$RC" != 0 ]; then noway "$c" "$l"; [ -e "$W/killed" ] || [ "$(rel_state "$x")" = "$r0" ] || bad "$c: a refused prepare changed releases/$(name_of "$x")"; return 1; fi
          [ -e "$W/killed" ] || prepared_ok "$c" "$x" ;;
        *) step "$c" "@$sc" $a; [ "$RC" = 0 ] || { noway "$c" "$l"; return 1; } ;;
      esac ;;
    "systemctl start "*) runcmd "$l" || { [ -e "$W/killed" ] || bad "$c: the printed '$l' failed"; return 1; } ;;
    "rm -f "*) for a in ${l#rm -f }; do case "$a" in "$W/hold/"*) rm -f "$a" ;; *) bad "$c: a printed rm outside the holds: $l"; return 1 ;; esac; done ;;
    # (a read seed that fires inside the printed command itself is the fault
    # the seed injects, not the command's: it is run once more, as the owner would, and only then judged)
    *install.sh*|*"recovery.sh restore "*) local f0; f0=$(cat "$W/failed" 2> /dev/null | wc -l)
      if ! runcmd "$l"; then
        [ -e "$W/killed" ] && return 1
        if [ "$(cat "$W/failed" 2> /dev/null | wc -l)" != "$f0" ]; then runcmd "$l" || { [ -e "$W/killed" ] || bad "$c: property 4: the printed '$l' failed when run again after a seeded read failure ($(tail -1 "$W/cmd.txt"))"; return 1; }
        else bad "$c: property 4: the printed '$l' failed ($(tail -1 "$W/cmd.txt"))"; return 1; fi
      fi ;;
    *) bad "$c: an unknown printed command '$l'"; return 1 ;;
  esac
}
groups() { awk 'BEGIN { g = 0 } /^or:$/ { g++; next } /^next: / { sub(/^next: /, ""); print g " " $0 }' "$W/out.txt"; }
run_group() { # <case> <group>: its lines in order (a run cut off, or one that refuses printing only itself again, is
  # run again once), each exit checked
  local c=$1 g=$2 l r
  while IFS= read -r l; do
    run_next "$c" "$l"; r=$?
    if [ -e "$W/killed" ]; then run_next "$c (rerun after a kill)" "$l"; r=$?
    elif [ "$r" != 0 ] && [ "$(grep '^next: ' "$W/out.txt")" = "next: $(fill "$l")" ]; then run_next "$c (run again, as printed)" "$l"; r=$?; fi
    [ "$r" = 0 ] || return 1
  done < <(sed -n "s/^$g //p" "$W/groups.now")
}
at_rest_healthy() { # property 1's end state
  local p u; p=$(phase_now)
  case "$p" in switched|rolled_back) ;; *) return 1 ;; esac
  ! grep -qx "$(basename "$(readlink -f "$W/base/src")")" "$W/unhealthy" || return 1
  # (a unit of a Square another owner holds now is that owner's: not this release's health)
  for u in $(st running); do grep -qxF "$u" "$W/planted.units" 2> /dev/null && continue; ! grep -qxF "$u" "$W/oneshot" && [ "$(ust_of "$u")" = running ] || return 1; done
  local f; for f in $(find "$W/hold" -type f ! -name '.*' 2> /dev/null); do ! grep -qE '^promote ' "$f" || return 1; done   # (a flag's .new isn't a flag)
}
walk() { # <case> <args...>: the first run, then the printed ways on (CHOICES picks one at each stop), up to four
  local c=$1 n=0 stop=0 ch alts last chs; shift
  read -ra chs <<< "${CHOICES:-}"; last=$(( ${#chs[@]} - 1 ))
  FIRST_ARGS="$*"; FIRST_ARGS=${FIRST_ARGS#@* }
  step "$c" "$@"
  while [ "$n" -lt 4 ]; do
    if [ -e "$W/killed" ]; then step "$c (rerun after a kill)" "${LAST[@]}"; n=$((n + 1)); continue; fi
    # The owner's step a refusal says (J-r19 item 5: the PC's copy of a pin and its .sha256 put back), once, where the
    # world keeps that copy.
    if [ -d "$W/pc-copy" ] && grep -q "from the PC's off-host copy" "$W/out.txt"; then
      ( cd "$W/pc-copy" && find . -type f ) | while read -r f; do mkdir -p "$W/$(dirname "$f")"; cp -p "$W/pc-copy/$f" "$W/$f"; done; rm -rf "$W/pc-copy"
    fi
    groups > "$W/groups.now"
    # Every way printed (each restore onto a new Square a way of its own, J consult 5 M4); the main walk takes the first.
    read -ra alts <<< "$(cut -d' ' -f1 "$W/groups.now" | awk '!s[$0]++' | tr '\n' ' ')"
    [ "${#alts[@]}" -gt 0 ] || break
    [ -z "${ALTS_LOG:-}" ] || echo "$stop ${#alts[@]}" >> "$ALTS_LOG"
    ch=${chs[$stop]:-0}; [ "$ch" -lt "${#alts[@]}" ] || ch=0
    [ "$stop" != "$last" ] || echo "$(cat "$W/calls" 2> /dev/null || echo 0) $(cat "$W/reads" 2> /dev/null || echo 0)" > "$W/fork-at"
    n=$((n + 1)); stop=$((stop + 1))
    run_group "$c" "${alts[$ch]}" || { [ -e "$W/killed" ] || [ "$RC" != 0 ] || break; }
  done
  # (a seed's kill in the walk's last step: the command it cut off is run again, as after any kill)
  [ ! -e "$W/killed" ] || step "$c (rerun after a kill)" "${LAST[@]}"
  if [ -n "${SEEDED:-}" ] && { [ -e "$W/kill-at" ] || [ -e "$W/fail-at" ]; }; then bad "$c: its seed never fired (the walk's own counts are off)"; unfired=$((unfired + 1)); return; fi
  if [ -f "$W/expect-srcfull" ] && [ "$(readlink -f "$W/base/src")" != "$(readlink -f "$W/base/releases/$(cat "$W/expect-srcfull")")" ]; then
    bad "$c: the walk ended with src at $(readlink -f "$W/base/src"), not releases/$(name_of "$(cat "$W/expect-srcfull")") itself"
  fi
  if [ -f "$W/expect-served" ]; then   # (J-r20 item 1: the queued callers served by the release the lift let run)
    local es; while IFS= read -r es; do
      [ "$(ust_of "$es")" = running ] && [ "$(cat "$W/queued/$es" 2> /dev/null || echo 0)" = 0 ] || bad "$c: $es's queued callers weren't served ($(ust_of "$es"), $(cat "$W/queued/$es" 2> /dev/null) queued)"
    done < "$W/expect-served"
  fi
  # (J-r21 item 2, o1: property 1 at the lift: it never times a waiting start out)
  [ ! -s "$W/lift-timeout" ] || bad "$c: property 1: the lift timed a waiting start out ($(sort -u "$W/lift-timeout" | tr '\n' ' '))"
  # (J-r21 item 7: a world that must finish in so many runs: the late Square left whole in the one write, no rerun)
  if [ -f "$W/expect-runs" ] && [ -z "${SEEDED:-}" ] && [ -z "${CHOICES:-}" ] && [ "$(wc -l < "$W/rows" 2> /dev/null || echo 0)" != "$(cat "$W/expect-runs")" ]; then bad "$c: took $(wc -l < "$W/rows") runs (rows $(tr '\n' ' ' < "$W/rows")); this world must take $(cat "$W/expect-runs")"; fi
  if [ -f "$W/expect-schema" ]; then   # (J-r22 item 4: a release's .schema as its build says)
    local sf sv; read -r sf sv < "$W/expect-schema"; [ "$(cat "$sf" 2> /dev/null)" = "$sv" ] || bad "$c: $sf holds $(cat "$sf" 2> /dev/null || echo nothing), not its build's $sv"
  fi
  if [ -f "$W/expect-kept" ]; then   # (J-r22 item 2: no verified file a kept entry named is removed)
    local kp; while IFS= read -r kp; do [ -z "$kp" ] || [ -e "$kp" ] || bad "$c: a verified pin the record kept was removed ($kp)"; done < "$W/expect-kept"
  fi
  if [ -f "$W/expect-absent-text" ]; then
    local at2; while IFS= read -r at2; do [ -z "$at2" ] || ! grep -qF -- "$at2" "$W/allout.txt" || bad "$c: the walk printed '$at2'"; done < "$W/expect-absent-text"
  fi
  if [ -f "$W/expect-notin-record" ]; then   # (J-r21 item 7: a Square left is out of the record's set, whole)
    local nr; while IFS= read -r nr; do [ -z "$nr" ] || [[ " $(st units) $(st running) $(st listeners) " != *" $nr "* ]] || bad "$c: the record keeps $nr (units, running or listeners), of a Square left to another operation"; done < "$W/expect-notin-record"
  fi
  if [ -f "$W/expect-notext" ]; then   # (J-r20 item 3: a way that can't make progress is never printed)
    local nt; while IFS= read -r nt; do [ -z "$nt" ] || ! grep -E '^next: ' "$W/allout.txt" | grep -qF -- "$nt" || bad "$c: the walk printed '$nt' as a way on, which can't pass here"; done < "$W/expect-notext"
  fi
  if [ -f "$W/expect-text" ]; then
    local et; while IFS= read -r et; do [ -z "$et" ] || grep -qF -- "$et" "$W/allout.txt" || bad "$c: the walk never printed '$et'"; done < "$W/expect-text"
  fi
  if [ -z "${SEEDED:-}" ] && [ -f "$W/expect-text-unseeded" ]; then
    local eu; while IFS= read -r eu; do [ -z "$eu" ] || grep -qF -- "$eu" "$W/allout.txt" || bad "$c: the walk never printed '$eu'"; done < "$W/expect-text-unseeded"
  fi
  if [ -f "$W/expect-text-any" ]; then   # (h3: a check a resume reaches by another path; one of the line's tab-separated texts)
    local ea alt hit; while IFS= read -r ea; do
      [ -z "$ea" ] && continue; hit=0
      while IFS= read -r alt; do [ -n "$alt" ] && grep -qF -- "$alt" "$W/allout.txt" && { hit=1; break; }; done < <(printf '%s\n' "$ea" | tr '\t' '\n')
      [ "$hit" = 1 ] || bad "$c: the walk printed none of '$(printf '%s' "$ea" | sed 's/\t/'"'"' or '"'"'/g')'"
    done < "$W/expect-text-any"
  fi
  if [ -f "$W/expect-refuse" ]; then
    # (a seed's refusal at the walk's last step: its printed way is taken, at most twice more, to the world's own end)
    local more=0
    while [ "$more" -lt 2 ] && ! grep -qE "$(cat "$W/expect-refuse")" "$W/out.txt" && grep -q '^next: ' "$W/out.txt"; do
      groups > "$W/groups.now"; run_group "$c (to its end)" "$(head -n 1 "$W/groups.now" | cut -d' ' -f1)"; more=$((more + 1))
    done
    if [ "$RC" != 0 ] && grep -qE "$(cat "$W/expect-refuse")" "$W/out.txt"; then ok "$c (refused, as this world must: $(grep REFUSED "$W/out.txt" | tail -1 | sed 's/.*REFUSED: //' | cut -c1-90))"
    else bad "$c: property 1: this world must end refused ($(cat "$W/expect-refuse")); it ended in phase $(phase_now), src $(src_now), exit $RC ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-160))"; fi
    return
  fi
  if [ -f "$W/expect-src" ] && [ "$(basename "$(readlink -f "$W/base/src")")" != "$(cat "$W/expect-src")" ]; then bad "$c: property 1: the walk ended with src at $(src_now), and this world must end on $(name_of "$(cat "$W/expect-src")") ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-160))"
  elif at_rest_healthy; then ok "$c (rows $(tr '\n' ' ' < "$W/rows" 2> /dev/null))"
  elif grep -q '^next: ' "$W/out.txt"; then bad "$c: property 1: not at rest on a healthy release within four printed ways (phase $(phase_now), src $(src_now); $(grep -E 'REFUSED|next:' "$W/out.txt" | tail -2 | cut -c1-200 | tr '\n' ' '))"
  elif [ "$(phase_now)" = none ]; then ok "$c (nothing promoted, nothing printed)"
  else bad "$c: property 1: stopped in $(phase_now), src $(src_now), not at rest on a healthy release, with no next: line ($(grep REFUSED "$W/out.txt" | tail -1 | cut -c1-200))"; fi
}

# ---- the worlds ------------------------------------------------------------------------------------------------------
# Each scenario builds its world (POST: what happens once the planted holds are read: this record's own hold, an event);
# command_of gives the first command; the walk seeds its runs.
sysstart() { NOTICK=1 PATH="$W/bin:$PATH" systemctl start "$@" > /dev/null 2>&1; }
boot() { # a reboot: runtime holds gone, every long-running service and every socket and timer started (a held one waits)
  rm -rf "$W/hold/run" "$W/dropins/run"; mkdir -p "$W/dropins/run"
  local u; for u in $(cat "$W/units"); do grep -qxF "$u" "$W/oneshot" || sysstart "$u"; done
  for u in $(cat "$W/sockets"); do uset running "$u"; done
}
flight_sets() { REC_UNITS=$QH_ALL; REC_RUNNING=$QH_RAN; REC_LS=$QH_LS; }
ga() { # (a) <word> <sq|wk|bank|job|host> <rest|moving|restarting|t14>: that UNIT_TABLE word on that unit at that
  # stopping point (t14: restarting after an unhealthy end, the holds lifted, what ran running again)
  local u own all ran
  case "$2" in sq) u=tensorsquare@qh.service ;; wk) u=tensorsquare-worker@qh.service ;; bank) u=tensorsquare-bank@qh.service ;; job) u=tensorsquare-offsite@qh.service ;; host) u=tensor-gateway.service ;; esac
  world 73; worker qh; rotating qh 20261126T125500Z; flight_sets
  all=$QH_UNITS; ran="tensorsquare@qh.service tensorsquare-worker@qh.service"
  case "$2" in bank|host) echo "$u" >> "$W/units"; uset running "$u"; all+=" $u"; ran+=" $u"; REC_UNITS+=", \"$u\""; REC_RUNNING+=", \"$u\"" ;; esac
  own=$all; [ "$1" != wait-other ] || own=$(printf '%s\n' $all | grep -vxF "$u" | tr '\n' ' ')
  case "$3" in
    rest) ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; POST=:; GCMD="switch $THIRD" ;;
    moving) rec moving switch "$PREV" "$NEXT" 73 "$(pin1)"; POST="own_hold $own; deact $ran"; GCMD="switch $NEXT" ;;
    restarting) ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"; POST="own_hold $own; deact $ran"; GCMD="switch $NEXT" ;;
    t14) ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"; POST=:; GCMD="switch $NEXT" ;;
  esac
  case "$1" in
    running) POST+="; uset running $u" ;;
    idle) POST+="; uset idle $u" ;;
    wait-mine) POST+="; uset wait $u" ;;
    wait-other) plant_hold persist "$u" "cutover qh"; POST+="; uset wait $u" ;;
    failed|job-failed) POST+="; uset failed $u" ;;
    restarting) POST+="; uset autorestart $u" ;;
    job-work) POST+="; echo $u > \"\$W/job-running\"" ;;
  esac
  # Another owner's flag on one unit of a Square whose others run (at rest, or after t14): refused, until that
  # operation's own command finishes it.
  case "$1:$3" in wait-other:rest|wait-other:t14) echo 'runs while another operation holds' > "$W/expect-refuse" ;; esac
}
gb() { # (b) <event> <quiescing|moving|restarting>: that event while the run is in that phase: a timer or a socket
  # fires, a boot, a crash, a job at work, another owner's flag on a unit (the worker: a cutover cut off since), a Square
  # installed, a rotating point sealed
  local own=$QH_UNITS
  world 73; worker qh; flight_sets
  [ "$1" != foreign ] || { plant_hold persist tensorsquare-worker@qh.service "cutover qh"; own=$(printf '%s\n' $QH_UNITS | grep -vxF tensorsquare-worker@qh.service | tr '\n' ' '); }
  case "$2" in
    quiescing) rec quiescing switch "$PREV" "$NEXT" 73 "$(pin1)"; POST=: ;;
    moving) rec moving switch "$PREV" "$NEXT" 73 "$(pin1)"; POST="own_hold $own; deact tensorsquare@qh.service tensorsquare-worker@qh.service" ;;
    restarting) ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"; POST="own_hold $own; deact tensorsquare@qh.service tensorsquare-worker@qh.service" ;;
  esac
  case "$1" in
    timer) POST+="; sysstart tensorsquare-offsite@qh.service" ;;
    socket) POST+="; sysstart tensorsquare@qh.service" ;;
    boot) POST+="; boot" ;;
    crash) POST+="; uset failed tensorsquare-worker@qh.service" ;;
    jobrun) POST+="; echo tensorsquare-bank-backup@qh.service > \"\$W/job-running\"" ;;
    foreign) [ "$2" != quiescing ] || echo 'runs while another operation holds' > "$W/expect-refuse" ;;   # (the worker runs yet)
    install) POST+="; square qn 73" ;;
    sealed) POST+="; rotating qh 20261126T125500Z" ;;
  esac
  GCMD="switch $NEXT"
}
gc() { # (c) <own|prev|prior> <gone|gonept|half|bad|unread> <rest|moving>: that pin entry damaged that way
  local f
  world 73
  local e0 e1 e2; e0=$(pinx 20261126T115900Z); e1=$(pinx 20261126T115800Z "$G1"); e2=$(pinx 20261126T115700Z "$G0")
  case "$3" in
    rest) ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$e0, $e1, $e2"; GCMD="switch $THIRD" ;;
    moving) rec moving switch "$PREV" "$NEXT" 73 "$e0, $e1, $e2"; POST="own_hold tensorsquare@qh.service; deact tensorsquare@qh.service"; GCMD="switch $NEXT" ;;
  esac
  case "$1" in own) f=20261126T115900Z ;; prev) f=20261126T115800Z ;; prior) f=20261126T115700Z ;; esac
  f="$W/base/offsite/qh/pinned/$f.tar.gpg"
  case "$2" in
    gone) rm -f "$f" "$f.sha256" ;;
    gonept) rm -f "$f" "$f.sha256"; rotating qh 20261126T115500Z ;;
    half) rm -f "$f" ;;
    bad) printf '%064d  %s\n' 0 "$(basename "$f")" > "$f.sha256" ;;
    unread) chmod 000 "$f.sha256" ;;
  esac
  # What it must end in: a pin there that fails, or can't be read, refuses (never dropped); in flight, the run's own
  # gone with no point from before the run refuses too (the owner's point 1, (a)); every other way heals.
  case "$3:$1:$2" in
    rest:*:half|rest:*:bad|rest:*:unread|moving:own:gone|moving:own:half|moving:own:bad|moving:own:unread|moving:*:unread) echo 'pinned point' > "$W/expect-refuse" ;;
  esac
}
seq_event() { # <event>: one event between two commands of a sequence (J-r19 item 10; consult 5's (b) as written)
  local cur u
  case "$1" in
    timer) sysstart tensorsquare-offsite@qh.service ;;
    socket) sysstart tensorsquare@qh.service ;;
    boot) boot ;;
    crash) # the release running crash-loops and makes no recovery point (its health check fails)
      cur=$(basename "$(readlink -f "$W/base/src")"); echo "$cur" >> "$W/crash-on"; echo "$cur" >> "$W/unhealthy"
      for u in tensorsquare@qh.service tensorsquare@qk.service; do uset autorestart "$u"; done ;;
    foreign) plant_hold persist tensorsquare@qk.service "cutover qk"; deact tensorsquare@qk.service ;;
    installl) square qn 72 ;;
    installu) schema qn 72; : > "$W/base/config/qn.env"; rotating qn 20261126T125000Z ;;
    unload) for u in units sockets; do { grep -v '@qk\.' "$W/$u" || true; } > "$W/$u.t"; mv "$W/$u.t" "$W/$u"; done; rotating qk 20261126T125000Z ;;
    sealed) rotating qh 20261126T125500Z ;;
    queued) echo 2 > "$W/queued/tensorsquare@qh.service"; echo 2 > "$W/queued/tensorsquare@qk.service" ;;   # (callers queued: served by the next start that runs, inside the next command's hold)
  esac
}
seq_names() {
  local e i
  echo s-none.0
  for e in timer socket boot crash foreign installl installu unload sealed queued; do for i in 1 2 3; do [ "$e:$i" != crash:3 ] || continue; echo "s-$e.$i"; done; done
}
gen_names() {
  local c w s e d ws
  for c in sq wk bank job host; do
    case "$c" in job) ws="running idle wait-mine wait-other job-failed job-work" ;; host) ws="running idle wait-mine failed restarting" ;; *) ws="running idle wait-mine wait-other failed restarting" ;; esac
    for w in $ws; do for s in rest moving restarting t14; do case "$w:$s" in wait-mine:rest|wait-mine:t14) continue ;; esac; echo "g-a.$w.$c.$s"; done; done
  done
  for e in timer socket boot crash jobrun foreign install sealed; do for s in quiescing moving restarting; do echo "g-b.$e.$s"; done; done
  for e in own prev prior; do for d in gone gonept half bad unread; do for s in rest moving; do echo "g-c.$e.$d.$s"; done; done; done
}
plant_scan() { # the holds planted so far (another owner's), and the units of a Square another owner holds (its own)
  local u h
  { find "$W/hold" -type f -print0 | sort -z | xargs -0 -r sha256sum; } > "$W/planted"
  find "$W/hold" -type f -printf '%f\n' | sort -u > "$W/planted.units"; find "$W/hold" -type f > "$W/planted.names"
  for u in $(cat "$W/planted.units"); do h=${u#*@}; h=${h%.service}; grep -E "@$h\\.(service|socket)$" "$W/units" "$W/sockets" -h; done >> "$W/planted.units" 2> /dev/null || true
  sort -u -o "$W/planted.units" "$W/planted.units"
  [ -s "$W/planted" ] || : > "$W/planted.units"
}
scenario() { # <name>: sets up $W
  local p1 p0 gw gc gs
  POST=; GCMD=; REC_UNITS=; REC_RUNNING=; REC_LS=; SEQ=; EVENT=; EVPOS=
  case "$1" in
    first) world 72 ;;                                                                         # t3: a first switch
    plain) world 72; rm "$W/base/src"; release_dir "$W/base/src" "$PREV" 72; rm -f "$W/base/src/.promoted-build"; echo "$PREV" > "$W/base/src/.head"; rm -rf "$W/base/releases/$PREV" ;;
    two) world 72; square qk 72 ;;
    held) world 72; square qx 72 inactive; plant_hold persist tensorsquare@qx.service "restore qx"; plant_hold persist tensorsquare-worker@qx.service "restore qx" ;;
    held-empty) world 72; square qx 72 inactive; plant_hold persist tensorsquare@qx.service "" ;;
    held-run) world 72; square qx 72 inactive; plant_hold run tensorsquare@qx.service "run qx" ;;
    switched-mig) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)" ;;
    switched-old) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" - "$(pin1)" ;;
    sick-after) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo "$NEXT" >> "$W/unhealthy"; rotating qh 20261126T125500Z ;;
    # J-r16 item 2: switched on NEXT, then the Square and its worker crash-loop (activating, auto-restart).
    crash-after) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; worker qh; echo "$NEXT" >> "$W/unhealthy"; echo "$NEXT" > "$W/crash-on"; crash tensorsquare@qh.service tensorsquare-worker@qh.service; rotating qh 20261126T125500Z ;;
    same-count|same-count-back) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pin1)" ;;   # t6; t5 with both ways
    # A same-count switch that ends unhealthy (t14 with both ways: rollback, or forward).
    sick-same) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo "$THIRD" >> "$W/unhealthy" ;;
    unsound-back) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pin1)"; rm -f "$W/base/releases/$NEXT/apps/worker/dist/main.js" ;;
    # J-r16 item 8: the release to go back to without the Square's CLI, unmarked, or with a damaged count.
    unsound-cli) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pin1)"; rm -f "$W/base/releases/$NEXT/apps/square-server/dist/cli.js" ;;
    unsound-unmarked) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pin1)"; rm -f "$W/base/releases/$NEXT/.promoted-build" ;;
    unsound-schema) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pin1)"; echo x > "$W/base/releases/$NEXT/.schema" ;;
    sick-target) world 72; echo "$NEXT" >> "$W/unhealthy" ;;
    rollback-flight) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec moving rollback "$THIRD" "$NEXT" 73 "$(pinx 20261126T115900Z "$G1")"; rotating qh 20261126T125500Z ;;
    switch-flight) world 72; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)" ;;
    # J-r16 item 4: a Square installed since (a verified point of its own, after the run began: none; one from before it:
    # a copy); one at a schema the target can't open.
    extra-since) world 72; rec quiescing switch "$PREV" "$NEXT" 72 "$(pin1)"; square qn 72; rotating qn 20261126T125000Z ;;
    extra-since-before) world 72; rec quiescing switch "$PREV" "$NEXT" 72 "$(pin1)"; square qn 72; rotating qn 20261126T115000Z ;;
    extra-since-74) world 72; rec quiescing switch "$PREV" "$NEXT" 72 "$(pin1)"; square qn 74 ;;
    back-switch|again) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)" ;;   # t5, t2
    nothing) world 72 ;;                                                                                                              # t7 (none)
    ckpt) world 72; rec checkpointing switch "$PREV" "$NEXT" 72 ;;                                                                   # t7, then its switch
    flight-nofit) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)" ;;   # t12
    # J-r16 item 1: two generations (NEXT, then THIRD switched); a rollback over them cut off in checkpointing; a rollback
    # retargeted with a copy pin (of a point from before it), a newer point sealed since, retargeted again.
    two-gen) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pinx 20261126T115900Z), $(pinx 20261126T115800Z "$G1")" ;;
    rollback-ckpt) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec checkpointing rollback "$THIRD" "$NEXT" 73 "$(pinx 20261126T115900Z "$G1"), $(pinx 20261126T115800Z "$G0")" ;;
    rollback-twice) world 74; ln -sfn "$W/base/releases/$FOURTH" "$W/base/src"; echo "$FOURTH" >> "$W/unhealthy"; rotating qh 20261126T115500Z; p1=$(copyx qh 20261126T115500Z); rotating qh 20261126T130500Z
      rec restarting rollback "$THIRD" "$FOURTH" 74 "$p1, $(pinx 20261126T115900Z "$G1")" ;;
    # J-r16 item 3: after an unhealthy end (restarting, holds lifted), a cutover cut off since holds the recorded Square.
    restarting-held) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"; deact tensorsquare@qh.service; plant_hold persist tensorsquare@qh.service "cutover qh" ;;
    # J-r16 item 5: the newest point damaged, an older one verified, for the Square and for an unloaded one.
    copy-damaged) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo "$NEXT" >> "$W/unhealthy"
      rotating qh 20261126T125000Z; damaged qh 20261126T125500Z; schema qu 73; : > "$W/base/config/qu.env"; rotating qu 20261126T125000Z; damaged qu 20261126T125500Z ;;
    # J-r16 item 10: an older hold.sh's ownerless flag on the record's own Square, in moving.
    held-empty-set) world 72; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"; deact tensorsquare@qh.service; POST='plant_hold persist tensorsquare@qh.service ""' ;;
    # J-r17 item 1: the oneshot jobs: the offsite job's last run failed; the Bank backup running now; with a crash loop.
    job-failed) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; uset failed tensorsquare-offsite@qh.service ;;
    job-running) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo tensorsquare-bank-backup@qh.service > "$W/job-running" ;;
    crash-after-job) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; worker qh; echo "$NEXT" >> "$W/unhealthy"; echo "$NEXT" > "$W/crash-on"; crash tensorsquare@qh.service tensorsquare-worker@qh.service; rotating qh 20261126T125500Z; uset failed tensorsquare-offsite@qh.service ;;
    # J-r17 item 1 (6): restarting, the worker recorded idle, failed since.
    restarting-sick) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; worker qh; uset failed tensorsquare-worker@qh.service
      REC_UNITS='"tensorsquare@qh.service", "tensorsquare-worker@qh.service"' rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)" ;;
    # J-r17 item 4: a third switch stopped at checkpointing (1); a rollback's own copy pins, then a switch (o2); a pin
    # gone in flight with no point from before the run (the owner's point 1, (a): refused, the PC's copy to put back), and
    # with one (a copy of it).
    third-ckpt) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pinx 20261126T115900Z), $(pinx 20261126T115800Z "$G1")"; : > "$W/tar-fail-once" ;;
    retarget-forward) world 74; ln -sfn "$W/base/releases/$FOURTH" "$W/base/src"; rotating qh 20261126T115500Z; p1=$(copyx qh 20261126T115500Z); rotating qh 20261126T125500Z
      rec rolled_back rollback "$THIRD" "$FOURTH" 74 "$p1, $(pinx 20261126T115900Z "$G1")" ;;
    pin-gone-flight) world 72; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"; rm -f "$W/base/offsite/qh/pinned/20261126T115900Z.tar.gpg"*; rotating qh 20261126T125500Z; echo "pinned point is gone" > "$W/expect-refuse"
      printf '%s\n' '%LOCALAPPDATA%\TensorSquare\offsite\qh\pinned\' "20261126T115900Z.tar.gpg.sha256" > "$W/expect-text"; echo 'promote.sh rollback' > "$W/expect-notext" ;;
    pin-gone-copy) world 72; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"; rm -f "$W/base/offsite/qh/pinned/20261126T115900Z.tar.gpg"*; rotating qh 20261126T115500Z; rotating qh 20261126T125500Z ;;
    # J-r17 item 5 (8): quiescing, this run's own flags on qh's Square, a cutover since on its worker.
    left-partial|left-partial-queued) world 72; worker qh; deact tensorsquare-worker@qh.service; rec quiescing switch "$PREV" "$NEXT" 72 "$(pin1)"; plant_hold persist tensorsquare-worker@qh.service "cutover qh"
      POST='own_hold tensorsquare@qh.service; deact tensorsquare@qh.service'
      # (J-r18 item 6: and its socket fired since: the Square's start waits in this run's own hold, on a Square left)
      [ "$1" != left-partial-queued ] || POST+='; sysstart tensorsquare@qh.service; echo 3 > "$W/queued/tensorsquare@qh.service"' ;;
    # J-r21 item 4 (QC-j1-r21-1): the same left Square with its Bank (two sockets, each starting it: install.sh's drop-in),
    # this run's own hold on the Bank, a caller queued on its MCP socket: every socket that starts it is stopped, and no
    # unit of the left Square starts (property 3), the lift's included
    left-bank-two-sockets) world 72; worker qh; deact tensorsquare-worker@qh.service
      echo tensorsquare-bank@qh.service >> "$W/units"; printf '%s\n' tensorsquare-bank-admin@qh.socket tensorsquare-bank-mcp@qh.socket >> "$W/sockets"
      printf '%s\n' "tensorsquare-bank-admin@qh.socket tensorsquare-bank@qh.service" "tensorsquare-bank-mcp@qh.socket tensorsquare-bank@qh.service" >> "$W/triggers"
      uset running tensorsquare-bank-admin@qh.socket tensorsquare-bank-mcp@qh.socket; deact tensorsquare-bank@qh.service
      REC_UNITS='"tensorsquare@qh.service", "tensorsquare-bank@qh.service"'; rec quiescing switch "$PREV" "$NEXT" 72 "$(pin1)"; REC_UNITS=
      plant_hold persist tensorsquare-worker@qh.service "cutover qh"
      POST='own_hold tensorsquare@qh.service tensorsquare-bank@qh.service; deact tensorsquare@qh.service; mkdir -p "$W/queued-on"; echo tensorsquare-bank-mcp@qh.socket > "$W/queued-on/tensorsquare-bank@qh.service"; sysstart tensorsquare-bank@qh.service; echo 2 > "$W/queued/tensorsquare-bank@qh.service"' ;;
    # J-r17 item 2: a host's first switch with this promote.sh: every release prepared by an older one (no .schema), a record in its
    # keys (no floor, no points) at switched, or at rolled_back after an abandoned switch; a variant with a failed job.
    first-ship|first-ship-rb|first-ship-job) world 72; release_dir "$W/base/releases/$OLD" "$OLD" 70; rm -f "$W/base/releases/"*/.schema
      if [ "$1" = first-ship-rb ]; then state "{\"phase\": \"rolled_back\", \"kind\": \"rollback\", \"previous\": \"$OLD\", \"target\": \"$PREV\", \"checkpoint\": \"x\", \"at\": \"20261120T100000Z\", \"units\": [\"tensorsquare@qh.service\"], \"running\": [\"tensorsquare@qh.service\"], \"listeners\": [\"tensorsquare@qh.socket\"], \"abandoned\": \"$OLD\", \"abandoned_at_phase\": \"restarting\"}"
      else state "{\"phase\": \"switched\", \"kind\": \"switch\", \"previous\": \"$OLD\", \"target\": \"$PREV\", \"checkpoint\": \"x\", \"at\": \"20261120T100000Z\", \"units\": [\"tensorsquare@qh.service\"], \"running\": [\"tensorsquare@qh.service\"], \"listeners\": [\"tensorsquare@qh.socket\"]}"; fi
      [ "$1" != first-ship-job ] || uset failed tensorsquare-offsite@qh.service
      echo "$NEXT" > "$W/expect-src" ;;   # (the walk must end on S)
    # J consult 5 (Q1): records in 88049773's keys (points, switch_points, prior_points; switch_at, prior_at), read as the
    # ledger: a switch's, and a rollback's.
    old-keys) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; p1=$(pinf 20261126T115900Z); p0=$(pinf 20261126T115800Z)
      state "{\"phase\": \"switched\", \"kind\": \"switch\", \"previous\": \"$PREV\", \"target\": \"$NEXT\", \"at\": \"$AT\", \"checkpoint\": \"x\", \"floor\": \"73\", \"units\": [\"tensorsquare@qh.service\"], \"running\": [\"tensorsquare@qh.service\"], \"listeners\": [\"tensorsquare@qh.socket\"], \"points\": [\"qh:$p1\"], \"switch_points\": [], \"switch_at\": \"\", \"prior_points\": [\"qh:$p0\"], \"prior_at\": \"$G1\"}" ;;
    old-keys-rb) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; p1=$(pinf 20261126T115900Z); p0=$(pinf 20261126T115800Z)
      state "{\"phase\": \"rolled_back\", \"kind\": \"rollback\", \"previous\": \"$THIRD\", \"target\": \"$NEXT\", \"at\": \"$AT\", \"checkpoint\": \"x\", \"floor\": \"73\", \"units\": [\"tensorsquare@qh.service\"], \"running\": [\"tensorsquare@qh.service\"], \"listeners\": [\"tensorsquare@qh.socket\"], \"points\": [], \"switch_points\": [\"qh:$p1\"], \"switch_at\": \"$G1\", \"prior_points\": [\"qh:$p0\"], \"prior_at\": \"$G0\"}" ;;
    # J-r18 item 1 (QC-j1-r18-o1 = 3): a timer fired while the run was held (the job's start waits in this run's own hold);
    # a reboot in restarting (every held start waiting); a job at work when a stopped run is resumed.
    timer-in-flight) world 72; worker qh; flight_sets; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare@qh.service tensorsquare-worker@qh.service; sysstart tensorsquare-offsite@qh.service" ;;
    boot-in-flight) world 73; worker qh; flight_sets; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare@qh.service tensorsquare-worker@qh.service; boot" ;;
    old-running-job) world 72; worker qh; flight_sets; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare@qh.service tensorsquare-worker@qh.service; echo tensorsquare-bank-backup@qh.service > \"\$W/job-running\"" ;;
    # J-r17 item 6: a floor that isn't a count (a record edited by hand), or a count of 10 digits (J-r18 item 7):
    # refused, unchanged, nothing printed.
    bad-floor) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" x "$(pin1)" ;;
    huge-floor) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 9999999999 "$(pin1)" ;;
    # J-r17 item 7: the forward release not yet prepared, its first build lacking the Square's CLI once; a .schema of 75
    # on a build that knows 74, at rest (J-r18 item 7: a switch to it is t1, prepare rebuilds it).
    prepare-omit) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; rm -rf "$W/base/releases/$FOURTH"; : > "$W/pnpm-omit-cli-once" ;;
    schema-wrong|schema-wrong-switch) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo 75 > "$W/base/releases/$FOURTH/.schema" ;;
    # J-r18 item 8: a plain src at X, not built (the Square's CLI missing): t1, with a note and no next: line.
    unsound-plain-running) world 72; rm "$W/base/src"; release_dir "$W/base/src" "$PREV" 72; rm -f "$W/base/src/.promoted-build" "$W/base/src/apps/square-server/dist/cli.js"; echo "$PREV" > "$W/base/src/.head"; rm -rf "$W/base/releases/$PREV" ;;
    short-commit) world 72 ;;   # QC-j1-r18-o3: a commit that isn't the full 40 characters: refused, never printed back
    # J-r17 item 8 (27): restarting, src still at the previous release.
    restarting-src-old) world 72; rec restarting switch "$PREV" "$NEXT" 72 "$(pin1)" ;;
    # J-r17 item 11: at t11, a Square taken in with no verified point (said).
    extra-since-nopoint) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec moving rollback "$THIRD" "$NEXT" 73 "$(pinx 20261126T115900Z "$G1")"; rotating qh 20261126T125500Z; square qn 73 ;;
    # J-r19 item 1 (QC-j1-r19-o1 = 1, -3): two generations on one file. X switched by a run pin of its newest point R
    # (pinned/R), then X crash-loops before its first point; Y (t4) copies R, the same file (copy-same-y); and the state
    # after Y, then Z (copy-same-point). An installed, unloaded Square copied from the same point at every switch
    # (unloaded-three).
    copy-same-y) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rotating qh 20261126T115900Z; p1=$(copyx qh 20261126T115900Z); p1=${p1/:copy:/:run:}
      rec switched switch "$PREV" "$NEXT" 73 "$p1"; echo "$NEXT" >> "$W/unhealthy"; echo "$NEXT" > "$W/crash-on"; crash tensorsquare@qh.service ;;
    copy-same-point) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rotating qh 20261126T115900Z; p1=$(copyx qh 20261126T115900Z "$G1"); p1=${p1/:copy:/:run:}
      p0=$(copyx qh 20261126T115900Z); rec switched switch "$NEXT" "$THIRD" 73 "$p0, $p1, $(pinx 20261126T115700Z "$G0")" ;;
    unloaded-three) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; schema qu 73; : > "$W/base/config/qu.env"; mkdir -p "$W/base/offsite/qu/pinned"; rotating qu 20261126T115000Z
      p1=$(copyx qu 20261126T115000Z); p0=$(copyx qu 20261126T115000Z "$G1")
      rec switched switch "$NEXT" "$THIRD" 73 "$(pinx 20261126T115900Z), $(pinx 20261126T115800Z "$G1"), $p1, $p0" ;;
    # J-r19 item 2 (QC-j1-r19-8): the clock set back behind both earlier generations: the run's own pin keeps its place.
    clock-back) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec switched switch "$NEXT" "$THIRD" 73 "$(pinx 20261126T115900Z), $(pinx 20261126T115800Z "$G1")"; echo 20261120T000000Z > "$W/clock-back"; echo "which isn't later than the pins already kept" > "$W/expect-refuse" ;;   # (the owner's clock decision: refused, nothing changed)
    # J-r19 item 3 (QC-j1-r19-6, -5): an installed, unloaded Square's own copy gone in flight, no point from before the
    # run: refused once with the put-back step, the PC's copy put back, then on; an older record in flight (no pins):
    # a copy from before the run, recorded before moving.
    unloaded-pin-gone-flight) world 72; schema qu 72; : > "$W/base/config/qu.env"; pq=$(pinf 20261126T115000Z qu); rotating qu 20261126T125000Z
      rec moving switch "$PREV" "$NEXT" 72 "$(pin1), \"qu:$AT:copy:$pq\""
      mkdir -p "$W/pc-copy/base/offsite/qu/pinned"; cp -p "$pq" "$pq.sha256" "$W/pc-copy/base/offsite/qu/pinned/"; rm -f "$pq" "$pq.sha256"
      printf '%s\n' '%LOCALAPPDATA%\TensorSquare\offsite\qu\pinned\' "20261126T115000Z.tar.gpg.sha256" > "$W/expect-text" ;;
    # (J-r20 item 3, QC-j1-r20-1: and retargeted to a release of the same count, t10: a copy from before at too)
    old96-quiescing|old96-moving|old96-retarget-quiescing|old96-retarget-moving) world 72; rotating qh 20261126T115500Z; p1=${1##*-}
      state "{\"phase\": \"$p1\", \"kind\": \"switch\", \"previous\": \"$PREV\", \"target\": \"$NEXT\", \"checkpoint\": \"x\", \"at\": \"$AT\", \"units\": [\"tensorsquare@qh.service\", \"tensorsquare-offsite@qh.service\", \"tensorsquare-bank-backup@qh.service\"], \"running\": [\"tensorsquare@qh.service\"], \"listeners\": [\"tensorsquare@qh.socket\", \"tensorsquare-offsite@qh.timer\", \"tensorsquare-bank-backup@qh.timer\"]}"
      [ "$p1" != moving ] || POST='own_hold tensorsquare@qh.service tensorsquare-offsite@qh.service tensorsquare-bank-backup@qh.service; deact tensorsquare@qh.service' ;;
    # J-r19 item 4 (QC-j1-r19-7): an interrupted rollback's carried entry whose two files are gone: dropped, said.
    rollback-carried-gone) world 73; ln -sfn "$W/base/releases/$THIRD" "$W/base/src"; rec moving rollback "$THIRD" "$NEXT" 73 "$(pinx 20261126T115900Z "$G1"), $(pinx 20261126T115800Z "$G0")"
      rm -f "$W/base/offsite/qh/pinned/20261126T115800Z.tar.gpg"* ;;
    # J-r19 item 8 (QC-j1-r19-14, -9, -16): a waiting start with a live main PID (no row: refused); the running release's
    # .schema edited (refused, the floor never raised by it); restarting with src at another folder named <target>.
    pid-mismatch) world 72; worker qh; flight_sets; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare@qh.service tensorsquare-worker@qh.service; uset waitpid tensorsquare@qh.service"; echo "isn't one this promote.sh knows" > "$W/expect-refuse" ;;
    schema-wrong-running) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo 99 > "$W/base/releases/$NEXT/.schema"; echo "the release running, has a .schema of 99" > "$W/expect-refuse" ;;
    src-elsewhere-restarting) world 73; mkdir -p "$W/elsewhere"; cp -a "$W/base/releases/$NEXT" "$W/elsewhere/$NEXT"; ln -sfn "$W/elsewhere/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)" ;;
    # J-r19 item 6 (QC-j1-r19-11 = o2): restarting, the Square's start waiting in this run's own
    # hold; when release stops it, the offsite timer fires (the job's start waits in the hold): stopped too before the lift.
    timer-gap) world 73; worker qh; flight_sets; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare@qh.service tensorsquare-worker@qh.service; uset wait tensorsquare@qh.service; echo 'tensorsquare@qh.service tensorsquare-offsite@qh.service' > \"\$W/fire-after-stop\"" ;;
    # J-r20 item 1 (QC-j1-r20-o1 = 16): a connection queued on a socket from quiesce to release (the tunnel's caller on
    # the gateway; a caller on a Square): the lift serves it with the target release; and the same met in restarting.
    queued-gateway) world 72; echo tensor-gateway.service >> "$W/units"; echo tensor-gateway.socket >> "$W/sockets"; uset running tensor-gateway.service tensor-gateway.socket
      echo 3 > "$W/queued/tensor-gateway.service"; echo tensor-gateway.service > "$W/expect-served" ;;
    # J-r21 item 2 (o1): the same caller, its start waiting past the gateway's own start timeout (a hold of more than
    # 90 s): the lift lets the start run before its drop-in goes, never times it out (property 1)
    queued-gateway-long) world 72; echo tensor-gateway.service >> "$W/units"; echo tensor-gateway.socket >> "$W/sockets"; uset running tensor-gateway.service tensor-gateway.socket
      echo 3 > "$W/queued/tensor-gateway.service"; echo tensor-gateway.service > "$W/expect-served"; echo tensor-gateway.service > "$W/long-wait" ;;
    queued-square) world 72; echo 3 > "$W/queued/tensorsquare@qh.service"; echo tensorsquare@qh.service > "$W/expect-served" ;;
    # J-r21 item 4 (QC-j1-r21-3): an idle Square a caller reaches during the hold (its start waits), served by the lift
    # on a release that crash-loops it: checked with what ran (it wasn't running before), so t14, never switched
    lift-served-crash) world 72; deact tensorsquare@qh.service; echo 3 > "$W/queued/tensorsquare@qh.service"
      echo "$NEXT" > "$W/crash-on"; echo tensorsquare@qh.service > "$W/crash-units"
      # (h3: after a kill or read seed the resume checks the Square through gather's sick path, so either text)
      printf '%s\t%s\n' 'tensorsquare@qh.service: the lift served its waiting start: checked with what ran' \
        'not healthy now (failed or restarting): tensorsquare@qh.service' > "$W/expect-text-any" ;;
    # QC-j1-r22-3: a caller's first start of the idle Square between the scan and the lift (at
    # release's job-list read): it runs after the lift, unseen by the scan: checked with what ran, said
    read-after-lift) world 72; deact tensorsquare@qh.service; echo tensorsquare@qh.service > "$W/start-at-list-jobs"
      echo 'tensorsquare@qh.service runs after the lift (started since the scan): checked with what ran' > "$W/expect-text-unseeded" ;;
    # ... on a release that crash-loops it: never switched (t14, then the way on)
    read-after-lift-crash) world 72; deact tensorsquare@qh.service; echo tensorsquare@qh.service > "$W/start-at-list-jobs"
      echo "$NEXT" > "$W/crash-on"; echo tensorsquare@qh.service > "$W/crash-units"
      printf '%s\t%s\n' 'tensorsquare@qh.service runs after the lift (started since the scan): checked with what ran' \
        'not healthy now (failed or restarting): tensorsquare@qh.service' > "$W/expect-text-any" ;;
    # A refusal at rest (switch PREV, which knows 72 under the floor 73: t5) with two
    # generations of qh's pins, the ranking failing once inside the advice: said, never an empty list of restores
    advice-ranked-fails) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"
      rec switched switch "$PREV" "$NEXT" 73 "$(pinx 20261126T115900Z), $(pinx 20261126T115800Z "$G1")"
      cat > "$W/bin/sort" <<SH
#!/bin/bash
if [ -e "$W/sort-fail-once" ] && [ "\$*" = "-t: -k2,2r" ]; then
  in=\$(cat)
  if [ "\$(printf '%s\n' "\$in" | grep -c .)" -ge 2 ]; then rm -f "$W/sort-fail-once"; echo "sort: read error" >&2; exit 2; fi
  printf '%s\n' "\$in" | /usr/bin/sort "\$@"; exit
fi
exec /usr/bin/sort "\$@"
SH
      chmod +x "$W/bin/sort"; : > "$W/sort-fail-once"
      # (unseeded only: a seed that fails an earlier read of the advice says that instead, and the sort then fails in the
      # next switch's retire, said there)
      echo "couldn't rank qh's pins: its restores aren't printed here" > "$W/expect-text-unseeded" ;;
    # The running release (FOURTH) knows more migrations than the record's floor: a
    # target that knows fewer (NEXT, 73) never fits, as run_fresh's floor takes it; refused, nothing changed
    fits-running-count) world 73; ln -sfn "$W/base/releases/$FOURTH" "$W/base/src"; rec switched switch "$THIRD" "$FOURTH" 73 "$(pin1)"
      echo "a release that knows 74 has started here" > "$W/expect-text" ;;
    queued-flight) world 73; worker qh; flight_sets; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare-worker@qh.service; uset wait tensorsquare@qh.service; echo 3 > \"\$W/queued/tensorsquare@qh.service\""; echo tensorsquare@qh.service > "$W/expect-served" ;;
    # J-r20 item 6 (QC-j1-r20-2): a Square installed since (taken in) that another operation holds between the resume's
    # read and its locks (a flock stand-in plants that operation's flag as the locks are taken): left to it, never held.
    extra-held-late) world 72; square qn 72; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"
      # (qn's units are that operation's from the moment its flag lands: never this run's)
      POST='own_hold tensorsquare@qh.service; deact tensorsquare@qh.service; grep "@qn\." "$W/units" "$W/sockets" -h >> "$W/planted.units"'
      printf '#!/bin/bash\nfor a; do last=$a; done\nif [ -e "%s/plant-at-lock" ] && case "$(/bin/readlink "/proc/$PPID/fd/$last" 2>/dev/null)" in */cutover/state/tensorsquare-*.lock) true ;; *) false ;; esac; then rm -f "%s/plant-at-lock"; mkdir -p "%s/hold/persist" "%s/dropins/etc/tensorsquare@qn.service.d"; echo "cutover qn" > "%s/hold/persist/tensorsquare@qn.service"; echo "[Service]" > "%s/dropins/etc/tensorsquare@qn.service.d/zz-tensorsquare-hold.conf"; echo idle > "%s/ust/tensorsquare@qn.service"; fi\nexec /usr/bin/flock "$@"\n' "$W" "$W" "$W" "$W" "$W" "$W" "$W" > "$W/bin/flock"; chmod +x "$W/bin/flock"; : > "$W/plant-at-lock"; echo "held by another operation since it was read" >> "$W/expect-text" ;;
    # J-r20 item 7 (QC-j1-r20-6, -8): a floorless record (88049773's keys) in flight whose previous release's .schema is
    # understated by hand (refused, the floor never taken from it); src at another folder named <X> at rest (not t2:
    # the switch moves src to releases/<X> itself).
    legacy-floor-understated) world 72; p1=$(pinf 20261126T115900Z); echo 70 > "$W/base/releases/$PREV/.schema"
      state "{\"phase\": \"moving\", \"kind\": \"switch\", \"previous\": \"$PREV\", \"target\": \"$NEXT\", \"at\": \"$AT\", \"checkpoint\": \"x\", \"units\": [\"tensorsquare@qh.service\"], \"running\": [\"tensorsquare@qh.service\"], \"listeners\": [\"tensorsquare@qh.socket\"], \"points\": [\"qh:$p1\"], \"switch_points\": [], \"switch_at\": \"\", \"prior_points\": [], \"prior_at\": \"\"}"
      echo "has a .schema of 70 and its build knows 72" > "$W/expect-refuse" ;;
    # J-r21 item 7 (QC-j1-r21-2): a recorded Square whose worker (taken in since) another operation holds at the locks
    # (that operation stops its socket too): the whole Square leaves, its recorded service and its listeners too, and
    # quiesce never starts its socket again (property 3; J-r22 item 6)
    extra-held-late-sibling) world 72; square qn 72; worker qn
      REC_UNITS='"tensorsquare@qh.service", "tensorsquare@qn.service"'; REC_RUNNING='"tensorsquare@qh.service", "tensorsquare@qn.service"'; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"; REC_UNITS=; REC_RUNNING=
      POST='own_hold tensorsquare@qh.service tensorsquare@qn.service; deact tensorsquare@qh.service tensorsquare@qn.service; grep "@qn\." "$W/units" "$W/sockets" -h >> "$W/planted.units"'
      printf '#!/bin/bash\nfor a; do last=$a; done\nif [ -e "%s/plant-at-lock" ] && case "$(/bin/readlink "/proc/$PPID/fd/$last" 2>/dev/null)" in */cutover/state/tensorsquare-*.lock) true ;; *) false ;; esac; then rm -f "%s/plant-at-lock"; mkdir -p "%s/hold/persist" "%s/dropins/etc/tensorsquare-worker@qn.service.d"; echo "cutover qn" > "%s/hold/persist/tensorsquare-worker@qn.service"; echo "[Service]" > "%s/dropins/etc/tensorsquare-worker@qn.service.d/zz-tensorsquare-hold.conf"; echo idle > "%s/ust/tensorsquare-worker@qn.service"; echo idle > "%s/ust/tensorsquare@qn.socket"; fi\nexec /usr/bin/flock "$@"\n' "$W" "$W" "$W" "$W" "$W" "$W" "$W" "$W" > "$W/bin/flock"; chmod +x "$W/bin/flock"; : > "$W/plant-at-lock"; echo "held by another operation since it was read" >> "$W/expect-text"; printf '%s\n' tensorsquare@qn.service tensorsquare@qn.socket tensorsquare-offsite@qn.timer tensorsquare-bank-backup@qn.timer > "$W/expect-notin-record"; echo 1 > "$W/expect-runs" ;;
    # (J-r22 item 6: the same, resumed from quiescing: quiesce restarts the record's listeners, never the late Square's)
    extra-held-late-sibling-q) world 72; square qn 72; worker qn
      REC_UNITS='"tensorsquare@qh.service", "tensorsquare@qn.service"'; REC_RUNNING='"tensorsquare@qh.service", "tensorsquare@qn.service"'; rec quiescing switch "$PREV" "$NEXT" 72 "$(pin1)"; REC_UNITS=; REC_RUNNING=
      POST='own_hold tensorsquare@qh.service tensorsquare@qn.service; deact tensorsquare@qh.service tensorsquare@qn.service; grep "@qn\." "$W/units" "$W/sockets" -h >> "$W/planted.units"'
      printf '#!/bin/bash\nfor a; do last=$a; done\nif [ -e "%s/plant-at-lock" ] && case "$(/bin/readlink "/proc/$PPID/fd/$last" 2>/dev/null)" in */cutover/state/tensorsquare-*.lock) true ;; *) false ;; esac; then rm -f "%s/plant-at-lock"; mkdir -p "%s/hold/persist" "%s/dropins/etc/tensorsquare-worker@qn.service.d"; echo "cutover qn" > "%s/hold/persist/tensorsquare-worker@qn.service"; echo "[Service]" > "%s/dropins/etc/tensorsquare-worker@qn.service.d/zz-tensorsquare-hold.conf"; echo idle > "%s/ust/tensorsquare-worker@qn.service"; echo idle > "%s/ust/tensorsquare@qn.socket"; fi\nexec /usr/bin/flock "$@"\n' "$W" "$W" "$W" "$W" "$W" "$W" "$W" "$W" > "$W/bin/flock"; chmod +x "$W/bin/flock"; : > "$W/plant-at-lock"; echo "held by another operation since it was read" >> "$W/expect-text"; printf '%s\n' tensorsquare@qn.service tensorsquare@qn.socket tensorsquare-offsite@qn.timer tensorsquare-bank-backup@qn.timer > "$W/expect-notin-record"; echo 1 > "$W/expect-runs" ;;
    # J-r21 item 7 (QC-j1-r21-16): a plain src with a stale .schema placed by hand: its count is its build's
    plain-src-stale-schema) world 72; rm "$W/base/src"; release_dir "$W/base/src" "$PREV" 72; rm -f "$W/base/src/.promoted-build"; echo "$PREV" > "$W/base/src/.head"; rm -rf "$W/base/releases/$PREV"; echo 99 > "$W/base/src/.schema" ;;
    # J-r21 item 7 (QC-j1-r21-17): at rest after a switch, src relinked by hand to another folder named the previous
    # release: a rollback isn't "nothing to roll back"
    rollback-src-elsewhere-rest) world 72; mkdir -p "$W/elsewhere"; cp -a "$W/base/releases/$PREV" "$W/elsewhere/$PREV"; ln -sfn "$W/elsewhere/$PREV" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 72 "$(pin1)"; echo "$PREV" > "$W/expect-srcfull" ;;
    # J-r21 item 7 (QC-j1-r21-20): a run in flight whose set has no Square (host services only), retargeted to a release
    # of another count: nothing to pin, t10 in code and oracle
    host-only-retarget) world 72; echo tensor-gateway.service >> "$W/units"; echo tensor-gateway.socket >> "$W/sockets"; uset running tensor-gateway.service tensor-gateway.socket
      REC_UNITS='"tensor-gateway.service"'; REC_RUNNING='"tensor-gateway.service"'; REC_LS='"tensor-gateway.socket"'; rec moving switch "$PREV" "$NEXT" 72 ""; REC_UNITS=; REC_RUNNING=; REC_LS=
      POST='own_hold tensor-gateway.service; deact tensor-gateway.service' ;;
    # J-r21 item 7 (QC-j1-r21-21): a unit of the code that can't load (bad-setting): refused, the owner's to look at
    loadstate-bad) world 72; worker qh; deact tensorsquare-worker@qh.service; echo tensorsquare-worker@qh.service > "$W/badload"; echo "can't be loaded .LoadState bad-setting" > "$W/expect-refuse" ;;
    # J-r21 item 6 (QC-j1-r21-8): a resume finishing its own pair cut off half placed (the bundle in place, its .sha256
    # still staged), whose move fails once: the staging folder is kept, and the next command finishes the pair
    half-placed-mv-fail) world 73; rec moving switch "$PREV" "$NEXT" 73 "$(pin1)"; POST="own_hold tensorsquare@qh.service; deact tensorsquare@qh.service"
      hpf="$W/base/offsite/qh/pinned/20261126T115900Z.tar.gpg"; mkdir -p "$W/base/offsite/qh/pinned/.new-$AT"; mv "$hpf.sha256" "$W/base/offsite/qh/pinned/.new-$AT/"
      printf '#!/bin/bash\nif [ -e "%s/mv-fail-once" ]; then case "$1" in */.new-*) rm -f "%s/mv-fail-once"; echo "mv: cannot move: Input/output error" >&2; exit 1 ;; esac; fi\nexec /bin/mv "$@"\n' "$W" "$W" > "$W/bin/mv"; chmod +x "$W/bin/mv"; : > "$W/mv-fail-once" ;;
    # J-r21 item 6 (QC-j1-r21-18): a run in flight whose own entry is "none", a verified point from before it returned
    # since: the resume pins it (property 4)
    none-returned) world 72; rec moving switch "$PREV" "$NEXT" 72 "\"qh:$AT:none:-\""; rotating qh 20261126T115500Z; POST="own_hold tensorsquare@qh.service; deact tensorsquare@qh.service" ;;
    # J-r22 item 2 (QC-j1-r22-7): a resume past checkpointing with two verified generations (and a second Square), the
    # ranking of qh's pins failing once inside retire_pins: nothing retired on a failed read (the previous generation
    # kept), the rerun retires as the rule says
    retire-ranked-fails) world 73; square qn 73
      re0=$(pinx 20261126T115900Z); re1=$(pinx 20261126T115800Z "$G1"); re2=$(pinx 20261126T115700Z "$G0"); rn0=$(pinx 20261126T115900Z "$AT" qn)
      REC_UNITS='"tensorsquare@qh.service", "tensorsquare@qn.service"'; REC_RUNNING='"tensorsquare@qh.service", "tensorsquare@qn.service"'; rec moving switch "$PREV" "$NEXT" 73 "$re0, $re1, $re2, $rn0"; REC_UNITS=; REC_RUNNING=
      POST="own_hold tensorsquare@qh.service tensorsquare@qn.service; deact tensorsquare@qh.service tensorsquare@qn.service"
      cat > "$W/bin/sort" <<SH
#!/bin/bash
if [ -e "$W/sort-fail-once" ] && [ "\$*" = "-t: -k2,2r" ]; then
  in=\$(cat)
  if [ "\$(printf '%s\n' "\$in" | grep -c .)" -ge 2 ] && ! printf '%s\n' "\$in" | grep -v '^\$' | grep -vq '^qh:'; then rm -f "$W/sort-fail-once"; echo "sort: read error" >&2; exit 2; fi
  printf '%s\n' "\$in" | /usr/bin/sort "\$@"; exit
fi
exec /usr/bin/sort "\$@"
SH
      chmod +x "$W/bin/sort"; : > "$W/sort-fail-once"; echo "$W/base/offsite/qh/pinned/20261126T115800Z.tar.gpg" > "$W/expect-kept" ;;
    # J-r22 item 2 (QC-j1-r22-o3): a fresh switch pinning by copy (the release running is sick) the point an older
    # generation already pinned (the same file name in pinned/), its .sha256's copy failing once: the staging folder is
    # dropped, never "kept: the same command finishes it"
    pin-copy-same-name) world 73; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; worker qh
      echo "$NEXT" >> "$W/unhealthy"; echo "$NEXT" > "$W/crash-on"; crash tensorsquare@qh.service tensorsquare-worker@qh.service
      cp -p "$W/base/offsite/qh/pinned/20261126T115900Z.tar.gpg" "$W/base/offsite/qh/pinned/20261126T115900Z.tar.gpg.sha256" "$W/base/offsite/qh/"
      printf '{"newest": "%s.tar.gpg"}\n' 20261126T115900Z > "$W/base/offsite/qh/status.json"
      cat > "$W/bin/cp" <<SH
#!/bin/bash
for a; do last=\$a; done
if [ -e "$W/cp-fail-once" ]; then case "\$last" in */.new-*/.*.sha256.part) rm -f "$W/cp-fail-once"; echo "cp: write error" >&2; exit 1 ;; esac; fi
exec /bin/cp "\$@"
SH
      chmod +x "$W/bin/cp"; : > "$W/cp-fail-once"; echo "is kept: a pin half in place" > "$W/expect-absent-text" ;;
    # J-r22 item 4 (QC-j1-r22-4): a host's first switch from a plain src, cut off before the rename (phase moving), then
    # a rollback: the plain tree becomes releases/<it> and src points at it; it ends rolled back, never a loop
    # QC-post-ship-5 = O1 (a): moving, src already at the target (FOURTH, 74, not started; the floor still 72): a rollback
    # to PREV (72) fits by the record's floor, never refused as though FOURTH had started (t12)
    moving-src-at-target-rollback) world 72; ln -sfn "$W/base/releases/$FOURTH" "$W/base/src"; rec moving switch "$PREV" "$FOURTH" 72 "$(pin1)"
      POST="own_hold tensorsquare@qh.service; deact tensorsquare@qh.service" ;;
    # QC-post-ship-5 = O1 (b): a host's first switch cut after src's rename into releases/ and before the link: src is
    # gone; the same command resumes (t9), never a way that can't pass
    first-switch-cut-after-rename) world 72; rm "$W/base/src"; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"
      POST="own_hold tensorsquare@qh.service; deact tensorsquare@qh.service" ;;
    first-switch-rollback-before-rename) world 72; rm "$W/base/src"; release_dir "$W/base/src" "$PREV" 72; rm -f "$W/base/src/.promoted-build"; echo "$PREV" > "$W/base/src/.head"; rm -rf "$W/base/releases/$PREV"
      rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"; POST="own_hold tensorsquare@qh.service; deact tensorsquare@qh.service"; echo "$PREV" > "$W/expect-srcfull" ;;
    # J-r22 item 4 (QC-j1-r22-18): the first switch from a plain src with a stale .schema placed by hand: the release
    # it becomes carries its build's count (a later rollback reads it as sound)
    plain-src-stale-schema-moved) world 72; rm "$W/base/src"; release_dir "$W/base/src" "$PREV" 72; rm -f "$W/base/src/.promoted-build"; echo "$PREV" > "$W/base/src/.head"; rm -rf "$W/base/releases/$PREV"; echo 99 > "$W/base/src/.schema"
      echo "$W/base/releases/$PREV/.schema 72" > "$W/expect-schema" ;;
    # A4 part 2 (the owner's capture, q10a and q10c): a reboot while restarting queued the Bank backup's start behind the
    # held Square (After=); release cancels it before the lift, never lets it run beside the Square's first start
    boot-in-restarting) world 73; worker qh; ln -sfn "$W/base/releases/$NEXT" "$W/base/src"; rec restarting switch "$PREV" "$NEXT" 73 "$(pin1)"
      POST="own_hold $QH_UNITS; deact tensorsquare@qh.service tensorsquare-worker@qh.service; echo tensorsquare-bank-backup@qh.service > \"\$W/jobs\"" ;;
    src-elsewhere-rest) world 73; mkdir -p "$W/elsewhere"; cp -a "$W/base/releases/$NEXT" "$W/elsewhere/$NEXT"; ln -sfn "$W/elsewhere/$NEXT" "$W/base/src"; rec switched switch "$PREV" "$NEXT" 73 "$(pin1)"; echo "$NEXT" > "$W/expect-srcfull" ;;
    # J-r19 item 9 (QC-j1-r19-23): switch with no commit at all.
    no-commit) world 72 ;;
    s-*) world 72; square qk 72; IFS=. read -r EVENT EVPOS <<< "${1#s-}"; SEQ="switch $NEXT|switch $THIRD|switch $FOURTH|rollback"; GCMD="switch $NEXT" ;;
    g-a.*) IFS=. read -r _ gw gc gs <<< "$1"; ga "$gw" "$gc" "$gs" ;;
    g-b.*) IFS=. read -r _ gw gs <<< "$1"; gb "$gw" "$gs" ;;
    g-c.*) IFS=. read -r _ gw gc gs <<< "$1"; gc "$gw" "$gc" "$gs" ;;
  esac
  plant_scan
  # An ownerless flag isn't another owner's (the printed manual step removes it); this record's own flags aren't either.
  [ -z "$POST" ] || eval "$POST"
  cp "$W/base/cutover/state/promote.json" "$W/rec0" 2> /dev/null || : > "$W/rec0"
  # The entries the world gives gone or failing (kept, never judged as a run's own), and the oracle's first reading.
  hl | while IFS=: read -r h g w f; do [ "$w" != none ] && ! pin_ok "$f" && echo "$f"; done > "$W/bad0"
  members_note
  seen_note
}
command_of() { # <scenario>: the first command
  case "$1" in
    g-*|s-*) echo "$GCMD" ;;
    no-commit) echo "switch" ;;
    copy-same-y) echo "switch $THIRD" ;;
    copy-same-point|unloaded-three|clock-back) echo "switch $FOURTH" ;;
    old96-retarget-quiescing|old96-retarget-moving) echo "switch $THIRD" ;;
    half-placed-mv-fail|none-returned|retire-ranked-fails|plain-src-stale-schema-moved|boot-in-restarting) echo "switch $NEXT" ;;
    first-switch-rollback-before-rename|moving-src-at-target-rollback) echo "rollback" ;;
    first-switch-cut-after-rename) echo "switch $NEXT" ;;
    pin-copy-same-name) echo "switch $THIRD" ;;
    extra-held-late|extra-held-late-sibling|extra-held-late-sibling-q|legacy-floor-understated|src-elsewhere-rest|plain-src-stale-schema|loadstate-bad) echo "switch $NEXT" ;;
    rollback-src-elsewhere-rest) echo "rollback" ;;
    host-only-retarget) echo "switch $FOURTH" ;;
    unloaded-pin-gone-flight|old96-quiescing|old96-moving|pid-mismatch|src-elsewhere-restarting|timer-gap|queued-gateway|queued-gateway-long|queued-square|lift-served-crash|queued-flight|read-after-lift|read-after-lift-crash|fits-running-count) echo "switch $NEXT" ;;
    advice-ranked-fails) echo "switch $PREV" ;;
    schema-wrong-running) echo "switch $THIRD" ;;
    rollback-carried-gone) echo "rollback" ;;
    first|plain|two|held|held-empty|held-run|sick-target|extra-since|extra-since-before|extra-since-74|held-empty-set|pin-gone-flight|pin-gone-copy|left-partial|left-partial-queued|left-bank-two-sockets|restarting-src-old|timer-in-flight|boot-in-flight|old-running-job) echo "switch $NEXT" ;;
    first-ship|first-ship-rb|first-ship-job) echo "@$W/base/releases/$NEXT/deploy/promote.sh switch $NEXT" ;;   # S's own script
    switched-mig|switched-old|unsound-back|unsound-cli|unsound-unmarked|unsound-schema|same-count|two-gen|bad-floor) echo "rollback" ;;
    sick-after|crash-after|copy-damaged|job-failed|job-running|crash-after-job|old-keys|huge-floor) echo "switch $THIRD" ;;
    rollback-flight|rollback-ckpt|third-ckpt|extra-since-nopoint|old-keys-rb|schema-wrong-switch) echo "switch $FOURTH" ;;
    rollback-twice|retarget-forward) echo "switch $FIFTH" ;;
    restarting-sick) echo "switch $NEXT" ;;
    prepare-omit|schema-wrong|unsound-plain-running) echo "switch $PREV" ;;
    short-commit) echo "switch 2222222" ;;
    restarting-held) echo "switch $NEXT" ;;
    switch-flight) echo "switch $THIRD" ;;
    back-switch|same-count-back) echo "switch $PREV" ;;
    sick-same) echo "switch $THIRD" ;;
    again) echo "switch $NEXT" ;;
    nothing|ckpt|flight-nofit) echo "rollback" ;;
  esac
}
HAND="first plain two held held-empty held-run switched-mig switched-old sick-after crash-after same-count same-count-back sick-same unsound-back unsound-cli unsound-unmarked unsound-schema sick-target rollback-flight switch-flight extra-since extra-since-before extra-since-74 back-switch again nothing ckpt flight-nofit two-gen rollback-ckpt rollback-twice restarting-held copy-damaged held-empty-set job-failed job-running crash-after-job restarting-sick third-ckpt retarget-forward pin-gone-flight pin-gone-copy left-partial left-partial-queued left-bank-two-sockets first-ship first-ship-rb first-ship-job old-keys old-keys-rb timer-in-flight boot-in-flight old-running-job bad-floor huge-floor prepare-omit schema-wrong schema-wrong-switch unsound-plain-running short-commit restarting-src-old extra-since-nopoint copy-same-y copy-same-point unloaded-three clock-back unloaded-pin-gone-flight old96-quiescing old96-moving rollback-carried-gone pid-mismatch schema-wrong-running src-elsewhere-restarting no-commit timer-gap queued-gateway queued-gateway-long queued-square lift-served-crash queued-flight old96-retarget-quiescing old96-retarget-moving extra-held-late legacy-floor-understated src-elsewhere-rest extra-held-late-sibling extra-held-late-sibling-q plain-src-stale-schema rollback-src-elsewhere-rest host-only-retarget loadstate-bad half-placed-mv-fail none-returned retire-ranked-fails pin-copy-same-name first-switch-rollback-before-rename plain-src-stale-schema-moved boot-in-restarting read-after-lift read-after-lift-crash fits-running-count advice-ranked-fails moving-src-at-target-rollback first-switch-cut-after-rename"
SCEN="${SCEN_ONLY:-$HAND $(gen_names | tr '\n' ' ') $(seq_names | tr '\n' ' ')}"
# One job: a scenario, unseeded (it also reports its count of calls and reads, the seeds' range, and walks each other
# way printed at one of its stops in a world of its own, reporting where it leaves the main path), or with one seed.
run_job() { # <scenario> <none|kill|fail> <k> [<path: choices joined by commas, or ->]
  local al st na i j ch
  case "$2" in
    none)
      scenario "$1"; read -ra C <<< "$(command_of "$1")"
      if [ -n "$SEQ" ]; then
        # A sequence (consult 5's (b)): each command walked in turn, one event between two of them; no other ways.
        local sq i=0 cmd; IFS='|' read -ra sq <<< "$SEQ"
        for cmd in "${sq[@]}"; do
          [ "$i" = 0 ] || [ "$i" != "$EVPOS" ] || { NOTICK=1 PATH="$W/bin:$PATH" seq_event "$EVENT"; plant_scan; }
          read -ra C <<< "$cmd"; walk "$1, unseeded: $cmd" "${C[@]}"; i=$((i + 1))
        done
        echo "COUNTS $1 - $(cat "$W/calls" 2> /dev/null || echo 0) $(cat "$W/reads" 2> /dev/null || echo 0) 0 0 -"; rm -rf "$W"; W=$(mktemp -d); rm -rf "$W"; return
      fi
      ALTS_LOG="$W/alts.log" walk "$1, unseeded" "${C[@]}"; echo "COUNTS $1 - $(cat "$W/calls" 2> /dev/null || echo 0) $(cat "$W/reads" 2> /dev/null || echo 0) 0 0 $(tr '\n' ',' < "$W/sites" 2> /dev/null)-"
      al=$(cat "$W/alts.log" 2> /dev/null); rm -rf "$W"
      while read -r st na; do
        [ -n "$st" ] || continue
        for (( i = 1; i < na; i++ )); do
          ch=; for (( j = 0; j < st; j++ )); do ch+="0,"; done; ch+="$i"
          scenario "$1"; read -ra C <<< "$(command_of "$1")"
          CHOICES="${ch//,/ }" walk "$1, way $((i + 1)) at stop $((st + 1))" "${C[@]}"
          echo "COUNTS $1 $ch $(cat "$W/calls" 2> /dev/null || echo 0) $(cat "$W/reads" 2> /dev/null || echo 0) $(cat "$W/fork-at" 2> /dev/null || echo 0 0) $(tr '\n' ',' < "$W/sites" 2> /dev/null)-"; rm -rf "$W"
        done
      done <<< "$al"
      W=$(mktemp -d) ;;
    kill|fail)
      scenario "$1"; read -ra C <<< "$(command_of "$1")"
      local path=${4:--} label=; [ "$path" = - ] || label=" (way ${path//,/.})"
      echo "$3" > "$W/$2-at"
      if [ "$2" = kill ]; then CHOICES="$([ "$path" = - ] || echo "${path//,/ }")" SEEDED=1 QUIET=1 walk "$1$label, killed at call $3" "${C[@]}"
      else CHOICES="$([ "$path" = - ] || echo "${path//,/ }")" SEEDED=1 QUIET=1 walk "$1$label, read $3 failing" "${C[@]}"; fi ;;
  esac
  rm -rf "$W"
}
if [ -n "${ONE_JOB:-}" ]; then
  # shellcheck disable=SC2086
  run_job $ONE_JOB; echo "JOBRESULT $passes $fails $unfired"; exit 0
fi
# The jobs run PAR at a time (default 4: the host runs other work), each in its own process and world.
ME="$HERE/$(basename "${BASH_SOURCE[0]}")"; PAR=${PAR:-4}; T=$(mktemp -d)
jobs_run() { xargs -P "$PAR" -I{} sh -c 'ONE_JOB="$3" bash "$1" > "$2/$(printf "%s" "$3" | tr " " _).out" 2>&1' _ "$ME" "$T" {}; }
printf '%s none 0\n' $SCEN | jobs_run
cat "$T"/*none_0.out | grep '^COUNTS ' > "$T/counts"
# The sampling rule (the header); each other way's seeds from where it leaves the main path, each stride's offset
# turned by the world's name.
while read -r _ s path calls reads fc fr sites; do
  [ "$WALK" != none ] || continue
  k0=$((fc + 1)); r0=$((fr + 1)); o=$(printf '%s' "$s" | cksum | cut -d' ' -f1)
  case "$s:$path:$WALK" in
    s-*) continue ;;   # (a sequence: walked unseeded only)
    g-*:*:full) ks=$(seq "$((k0 + o % GK))" "$GK" "$calls"); rs=$(seq "$((r0 + o % GR))" "$GR" "$reads") ;;
    g-*) ks=; rs= ;;
    *:-:full) ks=$(seq "$k0" "$calls"); rs=$(seq "$((r0 + o % HR))" "$HR" "$reads") ;;
    *:full) ks=$(seq "$((k0 + o % FK))" "$FK" "$calls"); rs=$(seq "$((r0 + o % FR))" "$FR" "$reads") ;;
    *) ks=$(seq "$k0" 7 "$calls"); rs=$(seq "$((r0 + 1))" 9 "$reads") ;;
  esac
  # Every ln and hold_owners site on the path (from its fork point) seeded too: a kill at its call, a fail at its read.
  for x in ${sites//,/ }; do [ "$x" != - ] || continue; IFS=: read -r xn xr _ <<< "$x"; [ "$xn" -lt "$k0" ] || ks+=$'\n'$xn; [ "$xr" -lt "$r0" ] || rs+=$'\n'$xr; done
  ks=$(printf '%s\n' $ks | sort -nu); rs=$(printf '%s\n' $rs | sort -nu)
  for k in $ks; do echo "$s kill $k $path"; done; for r in $rs; do echo "$s fail $r $path"; done
  echo "walk $s ($path): $calls calls, $reads reads, from $fc and $fr; $(echo $ks | wc -w) kill seeds, $(echo $rs | wc -w) read seeds" >&2
done < "$T/counts" > "$T/seeded"
echo "the walk: $(echo $SCEN | wc -w) worlds, $(wc -l < "$T/counts") paths, $(wc -l < "$T/seeded") seeded jobs (WALK=$WALK)" >&2
# M5's and M6's sites in the plan: at least one world seeds each (J consult 5)
if [ "$WALK" != none ]; then
  for x in ln hold_owners; do grep -q ":$x," "$T/counts" || bad "the walk: no path reaches a $x site"; done
fi
[ -n "${PLAN_ONLY:-}" ] || jobs_run < "$T/seeded"
cat "$T"/*.out | grep -E '^(PASS|FAIL) '
passes=$(( passes + $(cat "$T"/*.out | awk '/^JOBRESULT/ {s += $2} END {print s + 0}') )); fails=$(( fails + $(cat "$T"/*.out | awk '/^JOBRESULT/ {s += $3} END {print s + 0}') ))
unfired=$(( unfired + $(cat "$T"/*.out | awk '/^JOBRESULT/ {s += $4} END {print s + 0}') ))
if [ -z "${PLAN_ONLY:-}" ]; then
  missing=$(( $(wc -l < "$T/seeded") + $(echo $SCEN | wc -w) - $(cat "$T"/*.out | grep -c '^JOBRESULT') ))   # (one job per seed and path)
  [ "$missing" = 0 ] || bad "the walk: $missing jobs didn't report (cut off?)"
fi
rm -rf "$T"

# ---- the checks no walk catches ---------------------------------------------------------------------------------------
# J-r22 item 1 (QC-j1-r22-o2): holds and lifts serialized. Another owner's hold_units, started while a lift polls its
# unit (the lift's flag gone, its drop-in still there), lands after the lift: its flag keeps its drop-in (is_held).
world 72
hr=$( . "$W/deploy/hold.sh"; export PATH="$W/bin:$PATH" NOTICK=1
  hold_units persistent "promote A" u5.service > /dev/null 2>&1 || echo hold-failed
  echo "u5.service cutover q5" > "$W/plant-at-poll"
  unhold_units "promote A" u5.service > /dev/null 2>&1
  for _ in $(seq 1 100); do [ -e "$W/plant.done" ] && break; sleep 0.1; done
  echo "plant=$(cat "$W/plant.done" 2> /dev/null) owners=$(hold_owners u5.service | tr '\n' ,) held=$(is_held u5.service && echo yes || echo no)" )
if [ "$hr" = "plant=0 owners=cutover q5, held=yes" ]; then ok "J-r22 item 1: another owner's hold during a lift's poll waits for the lift and keeps its drop-in"; else bad "J-r22 item 1 (a hold during a lift): $hr"; fi
rm -rf "$W"
# Hold ownership (Q1): a hold is placed only where no other owner holds the unit, and lifted only by its own owner; an
# empty flag (an older hold.sh's) has no owner and is never lifted by an owner's call.
world 72
if (
  . "$W/deploy/hold.sh"; export PATH="$W/bin:$PATH"
  hold_units persistent "promote A" u1.service u2.service; r1=$?
  plant_hold persist u3.service "restore q3"
  hold_units persistent "promote A" u3.service u4.service 2> "$W/h.err"; r2=$?
  unhold_units "promote B" u1.service 2> "$W/h2.err"
  unhold_units "promote A" u2.service
  plant_hold persist u5.service ""
  unhold_units "promote A" u5.service 2> "$W/h3.err"
  # not_running (J consult 5): a unit that isn't loaded runs nothing (install.sh asks it of a Bank's units
  # that may not be installed); a running one, a waiting one and an idle one read as the table says.
  not_running nothere.service; r3=$?; not_running tensorsquare@qh.service; r4=$?
  echo wait > "$W/ust/tensorsquare-worker@qh.service"; echo tensorsquare-worker@qh.service >> "$W/units"; not_running tensorsquare-worker@qh.service; r5=$?
  not_running tensorsquare-offsite@qh.service; r6=$?
  [ "$r3" = 0 ] && [ "$r4" != 0 ] && [ "$r5" = 0 ] && [ "$r6" = 0 ] || echo "not_running: not loaded $r3, running $r4, waiting $r5, idle $r6" >> "$W/h3.err"
  [ "$r3" = 0 ] && [ "$r4" != 0 ] && [ "$r5" = 0 ] && [ "$r6" = 0 ] && [ "$r1" = 0 ] && [ "$(hold_owners u1.service)" = "promote A" ] && [ "$r2" != 0 ] && [ ! -e "$W/hold/persist/u4.service" ] && [ "$(hold_owners u3.service)" = "restore q3" ] && grep -q 'u3.service is held by "restore q3"' "$W/h.err" \
    && [ -e "$W/hold/persist/u1.service" ] && grep -q 'a hold of "promote A" is left' "$W/h2.err" && [ ! -e "$W/hold/persist/u2.service" ] && [ -e "$W/hold/persist/u5.service" ] && grep -q 'a hold of no owner is left' "$W/h3.err"
); then ok "Q1: a hold has an owner: placed only where none other holds, lifted only by its own, an ownerless one never; not_running reads the table (a unit not loaded runs nothing)"
else bad "Q1: $(cat "$W/h.err" "$W/h2.err" "$W/h3.err" 2> /dev/null | tr '\n' ' ')"; fi
rm -rf "$W"
# QC-j1-r17-24: a recorded Square's hold flag that can't be read (mode 000) is never taken as "no owner": the resume
# refuses, saying it couldn't read it, with no rm line, the record unchanged. (A dead end the walk can't take: the flag
# stays unreadable until the owner looks.)
world 72; rec moving switch "$PREV" "$NEXT" 72 "$(pin1)"; deact tensorsquare@qh.service; plant_hold persist tensorsquare@qh.service "cutover qh"; chmod 000 "$W/hold/persist/tensorsquare@qh.service"
cp "$W/base/cutover/state/promote.json" "$W/rec.before"; cp "$W/base/cutover/state/promote.json" "$W/rec0"; step "r17-24" switch "$NEXT"
if [ "$RC" != 0 ] && grep -q "couldn't read tensorsquare@qh.service's hold flag" "$W/out.txt" && ! grep -q '^next: rm ' "$W/out.txt" && cmp -s "$W/rec.before" "$W/base/cutover/state/promote.json"; then ok "QC-j1-r17-24: a hold flag that can't be read refuses, with no rm line, the record unchanged"; else bad "QC-j1-r17-24: exit $RC; $(grep -E 'REFUSED|next:' "$W/out.txt" | tr '\n' ' ' | cut -c1-200)"; fi
chmod 600 "$W/hold/persist/tensorsquare@qh.service"; rm -rf "$W"
# The pin's two files and every folder up to / flushed (r13-9); the run's own point pinned, never the newest by mtime
# (r13-8); a sidecar naming another bundle refused (r14-19).
world 72; : > "$W/rec0"; step "r13-9" switch "$NEXT"
p=$(own_path); d=$(dirname "$p"); flushed=1
grep -qE "^sync $d/\.new-[0-9]{8}T[0-9]{6}Z/$(basename "$p")$" "$W/sync.log" || flushed=
q=$d; while :; do grep -qxF "sync $q" "$W/sync.log" || flushed=; [ "$q" = / ] && break; q=$(dirname "$q"); done
if [ "$RC" = 0 ] && [ -n "$flushed" ]; then ok "r13-9: the pin's files, pinned/ and every parent up to / flushed"; else bad "r13-9: exit $RC"; fi
rm -rf "$W"
world 72; : > "$W/rec0"; o="$W/base/offsite/qh"; mkdir -p "$o"; echo old > "$o/20261101T000000Z.tar.gpg"; ( cd "$o" && sha256sum 20261101T000000Z.tar.gpg > 20261101T000000Z.tar.gpg.sha256 ); touch -d 2030-01-01 "$o/20261101T000000Z.tar.gpg"
step "r13-8" switch "$NEXT"
if [ "$RC" = 0 ] && [ "$(own_path)" = "$o/pinned/20261126T130100Z.tar.gpg" ]; then ok "r13-8: the run's own point pinned, not an older one with a later mtime"; else bad "r13-8: $(hl | tr '\n' ' ')"; fi
rm -rf "$W"
world 72; : > "$W/rec0"; : > "$W/sidecar-other"; step "r14-19" switch "$NEXT"
if [ "$RC" != 0 ] && grep -q "can't be checked (its .sha256 must name it and match): nothing changed" "$W/out.txt"; then ok "r14-19: a sidecar naming another bundle refused"; else bad "r14-19: $(tail -1 "$W/out.txt")"; fi
rm -rf "$W"
# The lock-error texts (r12-19, r13-18): a lock that fails, not held, is said as such.
world 72; : > "$W/rec0"
printf '#!/bin/sh\nfor a; do last=$a; done\n[ "$last" = 9 ] || exec /usr/bin/flock "$@"\necho "flock: Input/output error" >&2; exit 1\n' > "$W/bin/flock"; chmod +x "$W/bin/flock"
step "r13-18" switch "$NEXT"
if [ "$RC" != 0 ] && grep -q "couldn't take promote.lock (flock exit 1): nothing changed" "$W/out.txt"; then ok "r13-18: the promotion lock's error said as such"; else bad "r13-18: $(tail -1 "$W/out.txt")"; fi
rm -rf "$W"
world 72; : > "$W/rec0"
printf '#!/bin/sh\nfor a; do last=$a; done\n[ "$last" = 9 ] && exec /usr/bin/flock "$@"\necho "flock: Input/output error" >&2; exit 1\n' > "$W/bin/flock"; chmod +x "$W/bin/flock"
step "r12-19" switch "$NEXT"
if [ "$RC" != 0 ] && grep -q "flock exit 1" "$W/out.txt" && ! grep -q 'is busy' "$W/out.txt"; then ok "r12-19: a per-Square lock's error said as such"; else bad "r12-19: $(tail -1 "$W/out.txt")"; fi
rm -rf "$W"
# Two generations (j1-r15, J consult 5): three forward switches keep the last two pins; a refusal at rest prints both
# restores; the ledger names both, then the newest two.
world 72; : > "$W/rec0"; : > "$W/bump-on-stop"
step "gen" switch "$NEXT"; P1=$(own_path)
step "gen" switch "$THIRD"; P2=$(own_path)
step "gen" switch "$PREV"
if grep -qF "restore $P2 <new handle>" "$W/out.txt" && grep -qF "restore $P1 <new handle>" "$W/out.txt" && hl | grep -qF ":run:$P1" && hl | grep -qF ":run:$P2"; then ok "j1-r15: a refusal at rest prints both generations' restores"; else bad "j1-r15 (both restores): $(grep -c 'recovery.sh restore' "$W/out.txt"); $(hl | tr '\n' ' ')"; fi
step "gen" switch "$FOURTH"; P3=$(own_path)
if [ "$RC" = 0 ] && [ ! -e "$P1" ] && pin_ok "$P2" && pin_ok "$P3" && ! hl | grep -qF ":$P1" && [ "$(hl | grep -c '^qh:')" = 2 ]; then ok "j1-r15: a third switch retires only the oldest generation"; else bad "j1-r15 (third switch): exit $RC; $(hl | tr '\n' ' ')"; fi
rm -rf "$W"
# The table is printed read-only, every row the dispatch names is in it.
world 72
PATH="$W/bin:$PATH" TS_PROMOTE_BASE="$W/base" bash "$W/deploy/promote.sh" table > "$W/table.txt" 2>&1
if grep -q '^t14 ' "$W/table.txt" && [ "$(grep -oE 'D_ROW=t[0-9]+|row_text t[0-9]+' "$SCRIPT" | grep -oE 't[0-9]+' | sort -u | while read -r r; do grep -q "^$r " "$W/table.txt" || echo "$r"; done)" = "" ]; then ok "the table: printed, and every row the decision gives is in it"; else bad "the table: $(head -2 "$W/table.txt")"; fi
rm -rf "$W"
# J-r22 item 8 (QC-j1-r22-o4): every caller of healthy in HC_FILES tells its 2 (a state read that failed) apart from
# not healthy. Each file named is read, or the check fails: it never passes on a file it didn't read.
HC_FILES="recovery.sh"
hc=$(for f in $HC_FILES; do [ -f "$HERE/../$f" ] || { echo "$f: not found"; continue; }; grep -nE '^[^#]*\bhealthy [0-9]+ ' "$HERE/../$f" | grep -vE '\|\| hrc=\$\?' | sed "s#^#$f:#"; done | head -3)
if [ -z "$hc" ]; then ok "J-r22 item 8: every healthy caller in $HC_FILES tells a failed read apart"; else bad "J-r22 item 8 (healthy callers): $hc"; fi
# J consult 5 (Q2, property T): a unit's state is read in one place, hold.sh's unit_state: no is-active, ActiveState or
# SubState anywhere else in promote.sh or hold.sh.
tl=$( { grep -nE '^[^#]*(is-active|ActiveState|SubState)' "$SCRIPT" | sed 's/^/promote.sh:/'; awk '/^unit_state\(\) \{/ { f = 1 } !f && /^[^#]*(is-active|ActiveState|SubState)/ { print "hold.sh:" NR ": " $0 } f && /^\}/ { f = 0 }' "$HOLDSH"; } | head -3)
if [ -z "$tl" ]; then ok "J consult 5: a unit's state is read only through hold.sh's unit_state"; else bad "J consult 5 (one reading of a unit's state): $tl"; fi
# J consult 5: a seed that never fires fails the walk (its counts are off), never passes quietly: one past the end.
st_out=$(ONE_JOB="first kill 999999 -" bash "$ME" 2>&1)
if printf '%s\n' "$st_out" | grep -q '^FAIL .*never fired' && printf '%s\n' "$st_out" | grep -q '^JOBRESULT [0-9]* 1 1$'; then ok "self-test: a seed that never fires fails"; else bad "self-test (an unfired seed): $(printf '%s\n' "$st_out" | tail -2 | tr '\n' ' ')"; fi

# J-r19 item 10 (QC-j1-r19-19): the oracle never adopts a kept pin's new bytes: a pin rewritten whole (bundle and
# sidecar agreeing) after the walk saw it fails 4a.
world 72; : > "$W/rec0"; step "st-oracle" switch "$NEXT"; P=$(own_path)
echo "other bytes" > "$P"; ( cd "$(dirname "$P")" && /usr/bin/sha256sum "$(basename "$P")" > "$(basename "$P").sha256" )
o=$(seen_note "st-oracle" 2>&1)
if printf '%s\n' "$o" | grep -q 'now has other bytes'; then ok "self-test: a kept pin rewritten whole fails the oracle (never adopted)"; else bad "self-test (the oracle adopts): $o"; fi
rm -rf "$W"
# QC-j1-r19-15: health.sh's identity read (restarts and main PID) in a checked assignment, the PID named: a read that
# fails, or a unit with no main process, is no identity.
W=$(mktemp -d); mkdir -p "$W/bin"
printf '#!/bin/bash\ncase "$(cat %s/mode)" in fail) exit 1 ;; nopid) printf "NRestarts=0\\nMainPID=0\\n" ;; *) printf "MainPID=321\\nNRestarts=2\\n" ;; esac\n' "$W" > "$W/bin/systemctl"; chmod +x "$W/bin/systemctl"
hr=$( . "$HERE/../health.sh"; export PATH="$W/bin:$PATH"
  echo ok > "$W/mode"; a=$(_h_ident u.service) || a=x
  echo fail > "$W/mode"; _h_ident u.service > /dev/null 2>&1; b=$?
  echo nopid > "$W/mode"; _h_ident u.service > /dev/null 2>&1; c=$?
  echo "$a|$b|$c" )
if [ "$hr" = "2 321|2|1" ]; then ok "QC-j1-r19-15, -r20-7: health.sh's identity read is checked and needs a main PID; a read that fails is 2 (couldn't read), never 1 (unhealthy)"; else bad "QC-j1-r19-15, -r20-7: $hr"; fi
rm -rf "$W"
# J-r21 item 5 (QC-j1-r21-o3 = 7): a unit's is-active that fails as a read (any exit but 0, 3, 4) is 2 from the probe
# and from healthy, never 1 (unhealthy); not active (3) and no such unit (4) are 1.
W=$(mktemp -d); mkdir -p "$W/bin"
printf '#!/bin/bash\ncase "$1" in is-active) exit "$(cat %s/ia)" ;; show) printf "NRestarts=0\\nMainPID=321\\n" ;; esac\n' "$W" > "$W/bin/systemctl"; chmod +x "$W/bin/systemctl"
hr=$( . "$HERE/../health.sh"; export PATH="$W/bin:$PATH"; _h_units=(u.service); _h_ports=()
  r=; for x in 1 3 4 0; do echo "$x" > "$W/ia"; _health_probe 2> /dev/null; r+=$?; done
  echo 1 > "$W/ia"; healthy 3 u.service -- 2> /dev/null; d=$?
  echo 3 > "$W/ia"; healthy 1 u.service -- 2> /dev/null; e=$?
  echo "$r|$d|$e" )
if [ "$hr" = "2110|2|1" ]; then ok "J-r21 item 5: is-active failing as a read is 2 from the probe and from healthy (couldn't read), never 1; 3 and 4 are not healthy"; else bad "J-r21 item 5 (health reads): $hr"; fi
rm -rf "$W"

# health.sh's final probe is tried up to 3 times, 2 s apart: one slow answer
# passes; three failures are "came up, then stopped answering"; a unit that restarted during the tries still fails.
W=$(mktemp -d); mkdir -p "$W/bin"; echo 0 > "$W/nr"; echo 0 > "$W/calls"
printf '#!/bin/bash\ncase "$1" in is-active) exit 0 ;; show) printf "NRestarts=%%s\\nMainPID=321\\n" "$(cat %s/nr)" ;; esac\n' "$W" > "$W/bin/systemctl"
printf '#!/bin/bash\nn=$(( $(cat %s/calls) + 1 )); echo "$n" > %s/calls; [ "$n" != "$(cat %s/bump-at 2> /dev/null)" ] || echo 1 > %s/nr\nr=0; if [ -s %s/seq ]; then r=$(head -n 1 %s/seq); sed -i 1d %s/seq; fi; exit "$r"\n' "$W" "$W" "$W" "$W" "$W" "$W" "$W" > "$W/bin/curl"
chmod +x "$W/bin/systemctl" "$W/bin/curl"
hr=$( . "$HERE/../health.sh"; export PATH="$W/bin:$PATH"
  printf '0\n7\n0\n' > "$W/seq"; healthy 3 u.service -- 7000 2> "$W/e1"; a=$?
  echo 0 > "$W/calls"; printf '0\n7\n7\n7\n' > "$W/seq"; healthy 3 u.service -- 7000 2> "$W/e2"; b=$?
  echo 0 > "$W/calls"; echo 0 > "$W/nr"; echo 3 > "$W/bump-at"; printf '0\n7\n0\n' > "$W/seq"; healthy 3 u.service -- 7000 2> "$W/e3"; c=$?
  echo "$a|$b|$c" )
if [ "$hr" = "0|1|1" ] && grep -q "came up, then stopped answering" "$W/e2" && grep -q "u.service restarted while being checked" "$W/e3"; then
  ok "health.sh's final probe is tried 3 times: one slow answer passes; three failures stop; a restart during the tries fails"
else bad "health.sh's final probe: $hr; $(tr '\n' ' ' < "$W/e2" | cut -c1-80); $(tr '\n' ' ' < "$W/e3" | cut -c1-80)"; fi
rm -rf "$W"

# J-r20 item 2 (A2), J-r21 item 1: the model's tables against a real systemd. With the capture's fixture
# (deploy/test/systemd-capture.fixture), it must be one complete capture by this tree's systemd-capture.sh and hold.sh
# (capture_check), and every captured row and answer what UNIT_TABLE and TRANSITIONS say (transitions_check); a fixture
# that fails either fails the gate. Without one the gate says "no capture yet" (the comparison waits on the capture).
W=$(mktemp -d); mkdir -p "$W/bin"; printf '#!/bin/sh\nexit 0\n' > "$W/bin/.tick"; chmod +x "$W/bin/.tick"; systemd_model "$W" "$TABLESH"
FX="$HERE/systemd-capture.fixture"
if [ -f "$FX" ]; then
  mm=$(capture_check "$FX" "$HERE/systemd-capture.sh" "$HERE/systemd-capture.hold.sh"; transitions_check "$FX" "$W/transitions" "$W/unit-table")
  if [ -z "$mm" ]; then ok "J-r20 item 2: the model's UNIT_TABLE and TRANSITIONS agree with the capture ($(sed -n 's/^# systemd in the container: //p' "$FX"))"; else bad "J-r20 item 2: the model disagrees with the capture: $(printf '%s\n' "$mm" | head -3 | tr '\n' ';')"; fi
  capture_hold_note "$HERE/systemd-capture.hold.sh" "$HERE/../hold.sh"
else echo "NOTE J-r20 item 2: no capture yet (deploy/test/systemd-capture.fixture): the model's tables aren't checked against a real systemd"; fi
# The comparison itself (a self-test): a fixture with the answers the tables give agrees; a model edited to drain a
# queued connection on a stop disagrees.
cat > "$W/fx" <<'FX'
row running type=simple active=active sub=running pid=1 isactive=0
row idle type=simple active=inactive sub=dead pid=0 isactive=3
row wait type=simple active=activating sub=start-pre pid=0 isactive=3
q1-held-start-with-a-connection activating/start-pre
q2-stop-of-the-waiting-start activating/start-pre
q4-socket-stop-then-start-the-backlog inactive/dead
q5-six-stops-in-ten-seconds service=failed/failed result=signal socket=failed/failed
q6-a-held-job-its-timer-elapsed activating/start-pre
q6b-the-job-after-its-stop failed/failed timer=active/elapsed
q7-the-lift-serves-the-queue served
FX
sed 's/^stop    service  queued     restart      keep$/stop    service  queued     idle         drop/' "$W/transitions" > "$W/transitions.drain"
a1=$(transitions_check "$W/fx" "$W/transitions" "$W/unit-table"); a2=$(transitions_check "$W/fx" "$W/transitions.drain" "$W/unit-table")
if [ -z "$a1" ] && printf '%s\n' "$a2" | grep -q '^q2-[a-z-]*: captured a restart'; then ok "self-test: the tables' comparison passes its own answers, and fails a model that drains a queue on a stop"; else bad "self-test (the tables' comparison): agree [$a1]; drain [$a2]"; fi
# J-r21 item 1 (q13, self-tests): a complete fixture with the tables' own answers passes both checks; a headers-only
# one, one missing q9-3, a repeated line, a setup-failed line, a wrong script digest and a not-found that isn't 4 each
# fail the capture check; a q8 that didn't time out fails the comparison (J-r21 item 2: the model has one); a tree hold.sh
# that isn't the captured one is a NOTE naming the lift's answers, and the same one none.
grep -v '^end ' "$HERE/systemd-capture.fixture" > "$W/full"   # (the owner's capture: the tables answer as it does)
echo "end $(grep -cE '^(row|q)' "$W/full") $(sha256sum < "$HERE/systemd-capture.sh" | cut -d' ' -f1) $(sha256sum < "$HERE/systemd-capture.hold.sh" | cut -d' ' -f1)" >> "$W/full"
cc() { capture_check "$1" "$HERE/systemd-capture.sh" "$HERE/systemd-capture.hold.sh"; }
c0=$(cc "$W/full"; transitions_check "$W/full" "$W/transitions" "$W/unit-table")
grep '^#' "$W/full" > "$W/c1"; grep -v '^q9-3 ' "$W/full" > "$W/c2"; sed '/^q7-/p' "$W/full" > "$W/c3"
sed '/^q8-/i setup-failed systemctl start cap-gw.socket' "$W/full" > "$W/c4"; sed -E 's/^(end [0-9]+ )[0-9a-f]{64}/\10000000000000000000000000000000000000000000000000000000000000000/' "$W/full" > "$W/c5"
sed 's/^\(row not-found .*\)isactive=4$/\1isactive=3/' "$W/full" > "$W/c6"; sed 's/^\(q8-dropin-gone-flag-kept \).*/\1state=activating\/start-pre result=success nrestarts=0 timedout=no/' "$W/full" > "$W/c7"
{ cat "$HERE/../hold.sh"; echo '# a later lift'; } > "$W/hold.new"; n0=$(capture_hold_note "$HERE/../hold.sh" "$HERE/../hold.sh"); n1=$(capture_hold_note "$HERE/../hold.sh" "$W/hold.new")
r1=$(cc "$W/c1"); r2=$(cc "$W/c2"); r3=$(cc "$W/c3"); r4=$(cc "$W/c4"); r5=$(cc "$W/c5"); r6=$(cc "$W/c6"); r7=$(cc "$W/c7"; transitions_check "$W/c7" "$W/transitions" "$W/unit-table")
if [ -z "$c0" ] && printf '%s\n' "$r1" | grep -q '^no end line' && printf '%s\n' "$r1" | grep -q '^missing: q9-control' \
   && printf '%s\n' "$r2" | grep -q '^missing: q9-3$' && printf '%s\n' "$r3" | grep -q '^a repeated line: q7-the-lift-serves-the-queue$' \
   && printf '%s\n' "$r4" | grep -q "^the capture's setup failed" && printf '%s\n' "$r5" | grep -q "script digest isn't this tree's" \
   && printf '%s\n' "$r6" | grep -q "^row not-found: is-active didn't answer 4" && [ "$r7" = "$(printf '%s' "$r7" | grep '^q8: captured no timeout')" ] && [ -n "$r7" ] \
   && [ -z "$n0" ] && printf '%s\n' "$n1" | grep -q '^NOTE J-r21 item 1: .* q9-1..5 '; then
  ok "J-r21 item 1 (q13) self-test: a complete capture of the tables' own answers passes; headers only, a missing q9-3, a repeated line, a setup-failed line, a wrong digest, a not-found not 4 each fail; a q8 with no timeout is a mismatch; a changed hold.sh is a NOTE naming the lift's answers"
else bad "J-r21 item 1 (q13) self-test: full [$c0] hdr [$(printf '%s' "$r1" | head -2 | tr '\n' ';')] q9 [$r2] rep [$r3] setup [$r4] digest [$r5] nf [$r6] q8 [$r7] note [$n0|$n1]"; fi
rm -rf "$W"

# QC-j1-r20-18, -19 (self-tests): one member of a pin there but failing removed is caught; a restore onto a populated
# Square (one of the world's own) is refused by the stand-in, as recovery.sh refuses it.
world 72; : > "$W/rec0"; pf=$(pinf 20261126T115900Z); printf '%064d  %s\n' 0 "$(basename "$pf")" > "$pf.sha256"; rec switched switch "$PREV" "$NEXT" 72 "\"qh:$AT:run:$pf\""
hl | while IFS=: read -r h g w f; do [ "$w" != none ] && ! pin_ok "$f" && echo "$f"; done > "$W/bad0"; members_note; rm -f "$pf"
o=$(members_check st-members 2>&1)
NOTICK=1 PATH="$W/bin:$PATH" bash "$W/tpl/recovery.sh" restore "$pf.sha256" qh > "$W/rs.out" 2>&1; rr=$?
rotating qh 20261126T125500Z; NOTICK=1 PATH="$W/bin:$PATH" bash "$W/tpl/recovery.sh" restore "$W/base/offsite/qh/20261126T125500Z.tar.gpg" qh > "$W/rs.out" 2>&1; rr=$?
if printf '%s\n' "$o" | grep -q 'a member of a pin there but failing, was removed' && [ "$rr" != 0 ] && grep -q "isn't an installed, empty Square (populated)" "$W/rs.out"; then ok "self-test: a damaged pin's member removed fails 4b; a restore onto a populated Square is refused"; else bad "self-test (members, restore): [$o] restore $rr $(cat "$W/rs.out")"; fi
rm -rf "$W"

echo "$passes passed, $fails failed ($unfired of them seeds that never fired)"
[ "$fails" = 0 ] && echo "all passed" || exit 1
