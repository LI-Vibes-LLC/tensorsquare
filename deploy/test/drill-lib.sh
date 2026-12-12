# Shared by the drills (deploy/test/container-drill.sh, systemd-trial.sh) and checked by drill-lib.selftest.sh.
# The rule (a3-qc2, class D): observe into a file, then test the file. A predicate never reads a pipe, so it has three
# outcomes kept apart: yes (0), no (1), and couldn't look (2, "couldn't look: ..." in the log), which every check treats
# as a failure.
#   check <name> <function> [args]   a named check run as a function; its output goes to the run's private log; prints
#                                    "ok    <name>" or "FAIL  <name>" (with "(couldn't look)" for status 2)
#   observe <file> <command...>      the command's output (and errors) in the file, or status 2 if it failed
#   in_log / not_in_log <container> <text>   on an observed copy of the container's log
#   manifest <volume> <file>         every entry of a volume: type, owner, group, mode, path, link target, and each plain
#                                    file's SHA-256 (status 2 if it couldn't be read)
#   unchanged <volume> <command...>  manifest, run the command (its status in LAST_RC), manifest again: 0 if identical,
#                                    2 if either manifest couldn't be taken
#   drill_names <checks file>        every listed name ran (or is in dropped.txt with a reason), and none ran unlisted
#   ownership by label               every container and volume carries tsq.drill=<run id>; cleanup removes what carries
#                                    this run's label, nothing else (no lists kept in shell variables)
#   trial_listing <root> <token> <dir>...   (consult 2 T2) every entry directly in each watched folder (relative to
#                                    root; / on a host) whose name carries the token, sorted; status 2 for a bad token
#   trial_cleanup <root> <token> <journal> <dir>...   stop and disable the token's units (TRIAL_SYSTEMCTL, default
#                                    systemctl; ":" off a host), remove each journal line and each entry now listed
#                                    that is under root and carries the token, reload; the journal goes once none is left
#   trial_ports_free <port>...       0 all free, 1 one is taken, 2 couldn't look (ss failed): never "free" on a failed look
# Secrets never go in an argument: they live in 0600 files in the run's folder and reach commands on stdin, as files
# (curl -H @file) or are compared with cmp. Notes (measured numbers) go to the run's own output, never only the log.
# The caller sets: P (the podman command), TAG (the image), and calls drill_init <name>.

DRILL_FAILED=0
LAST_RC=0

drill_init() { # drill_init <name>: a run id, a private folder and log, the label, cleanup at exit
  # DRILL_TMP: the folder the private folder goes in (default /tmp); a trial puts it in its own record (QC-j1-r5-22).
  RUN_ID="$(date +%s)-$$-$(head -c 4 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  LABEL="tsq.drill=$RUN_ID"
  umask 077
  W=$(mktemp -d "${DRILL_TMP:-/tmp}/$1.XXXXXX")
  LOG="$W/checks.log"
  : > "$LOG"
  : > "$W/ran"
  exec 3>&1 # the run's own output: notes reach it from inside a check
  trap drill_exit EXIT
}
drill_exit() { # QC-j1-r8-23: the cleanup, then (DRILL_LAST_LINE set) the run's last line: the status it exits with,
  # which a cleanup that fails turns to 1
  local rc=$?
  ( drill_cleanup ) || rc=1
  [ "$rc" != 0 ] || [ "$DRILL_FAILED" = 0 ] || rc=1
  [ -z "${DRILL_LAST_LINE:-}" ] || echo "drill exit $rc"
  exit "$rc"
}

drill_leftovers() { # drill_leftovers: what of this run is left, one "<kind> <name>" a line, each once (QC-j1-r8-o8: an
  # object carries both the label and the run id); 2 when a listing failed
  local all
  all=$(drill_leftovers_each) || return 2
  [ -z "$all" ] || printf '%s\n' "$all" | LC_ALL=C sort -u
}
drill_leftovers_each() {
  local out
  out=$($P ps -aq --filter "label=$LABEL") || return 2; [ -z "$out" ] || printf 'container %s\n' $out
  out=$($P volume ls -q --filter "label=$LABEL") || return 2; [ -z "$out" ] || printf 'volume %s\n' $out
  out=$($P ps -aq --filter "name=$RUN_ID") || return 2; [ -z "$out" ] || printf 'container %s\n' $out
  out=$($P volume ls -q --filter "name=$RUN_ID") || return 2; [ -z "$out" ] || printf 'volume %s\n' $out
  out=$($P images --format '{{.Repository}}:{{.Tag}}') || return 2
  out=$(printf '%s\n' "$out" | grep -F -- "$RUN_ID")
  [ -z "$out" ] || printf 'image %s\n' $out
  return 0
}
drill_cleanup() { # QC-j1-r7-28: list, remove, list again; a listing or a removal that fails, or anything left, fails the run
  local list kind n crc=0
  list=$(drill_leftovers 2>/dev/null) || { echo "drill cleanup: couldn't list what run $RUN_ID made" >&2; crc=1; }
  while read -r kind n; do
    [ -n "$n" ] || continue
    case "$kind" in
      container) $P rm -f "$n" > /dev/null 2>&1 || crc=1 ;;
      volume) ;;
      image) ;;
    esac
  done <<< "$list"
  while read -r kind n; do
    [ -n "$n" ] || continue
    case "$kind" in
      volume) $P volume rm -f "$n" > /dev/null 2>&1 || crc=1 ;;
      image) $P rmi "$n" > /dev/null 2>&1 || crc=1 ;;
    esac
  done <<< "$list"
  # DRILL_LOG_COPY=<file>: the checks' own output kept for the operator (0600; the run's folder goes either way).
  [ -n "${DRILL_LOG_COPY:-}" ] && cp "$LOG" "$DRILL_LOG_COPY" 2>/dev/null
  # QC-j1-r9-22: the run's folder too, checked gone.
  rm -rf "$W" 2> /dev/null; [ ! -e "$W" ] || { echo "drill cleanup: couldn't remove $W" >&2; crc=1; }
  list=$(drill_leftovers 2>/dev/null) || { echo "drill cleanup: couldn't list what run $RUN_ID made, again" >&2; crc=1; }
  if [ -n "$list" ]; then printf 'drill cleanup: left: %s\n' "$(printf '%s' "$list" | tr '\n' ' ')" >&2; crc=1; fi
  [ "$crc" = 0 ] || { echo "drill cleanup failed for run $RUN_ID" >&2; exit 1; }
}

check() { # check <name> [needs <earlier check>] <function> [args...]
  local name=$1 rc; shift
  echo "$name" >> "$W/ran"
  echo "--- $name" >> "$LOG"
  # Consult 3 T7: a step doesn't run when the step it needs didn't pass; it is counted failed, "not run".
  if [ "${1:-}" = needs ]; then
    if ! grep -qxF -- "$2" "$W/passed" 2> /dev/null; then echo "FAIL  $name (not run: $2 didn't pass)"; DRILL_FAILED=1; return 0; fi
    shift 2
  fi
  "$@" >> "$LOG" 2>&1; rc=$?
  case $rc in
    0) echo "ok    $name"; echo "$name" >> "$W/passed" ;;
    2) echo "FAIL  $name (couldn't look)"; DRILL_FAILED=1 ;;
    *) echo "FAIL  $name"; DRILL_FAILED=1 ;;
  esac
}
note() { echo "      $*" >&3; }

observe() { # observe <file> <command...>
  local f=$1; shift
  if ! "$@" > "$f" 2>&1; then echo "couldn't look: $1"; return 2; fi
}
# grep's own three outcomes, kept: 0 found, 1 not found, 2 couldn't read (never folded into "not found").
found() { grep -qF -- "$1" "$2"; local rc=$?; [ $rc -le 1 ] && return $rc; echo "couldn't look: grep $2"; return 2; }
in_log() { observe "$W/log-$1" $P logs "$1" || return 2; found "$2" "$W/log-$1"; }
not_in_log() { observe "$W/log-$1" $P logs "$1" || return 2; found "$2" "$W/log-$1"; case $? in 0) return 1 ;; 1) return 0 ;; *) return 2 ;; esac; }
# None of the lines of <patterns> in <file>; an empty or missing patterns file is "couldn't look", never "none found".
none_of() { [ -s "$1" ] || { echo "couldn't look: no patterns in $1"; return 2; }; grep -qF -f "$1" -- "$2"; case $? in 0) return 1 ;; 1) return 0 ;; *) echo "couldn't look: grep $2"; return 2 ;; esac; }

volume() { $P volume create --label "$LABEL" "$1" >/dev/null; } # volume <name>
# A container: created with this run's label; started. Its name is its handle (labels, not shell lists, track it).
ctr() { # ctr <name> <volume> [podman args...] [-- image args...]
  local name=$1 v=$2; shift 2
  local opts=() rest=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do opts+=("$1"); shift; done
  [ "${1:-}" = -- ] && { shift; rest=("$@"); }
  $P create --log-driver k8s-file --label "$LABEL" --name "$name" -v "$v:/data" "${CAPS[@]}" "${opts[@]}" "$TAG" "${rest[@]}" >/dev/null || return 1
  $P start "$name" >/dev/null
}
# A root shell on a volume, removed when done (labelled too, so an interrupted one is still this run's).
onvol() { $P run --rm --label "$LABEL" --log-driver k8s-file -v "$1:/data" --entrypoint sh "$TAG" -c "$2"; }
stopped() { local i; for i in $(seq 1 120); do [ "$($P inspect "$1" --format '{{.State.Running}}' 2>/dev/null)" = false ] && return 0; sleep 1; done; return 1; }
exitcode() { $P inspect "$1" --format '{{.State.ExitCode}}'; }
# QC-j1-r13 item 4 (J-r4-drill-a3, J-r12-drill-a2): the containment rows stay strict (the Bank user's process is killed,
# 137); only their timing bound is load-tolerant: 1000 ms plus three times what an empty exec takes on the host right
# now, measured in the row. Never skipped: an exec that can't run is "couldn't look".
# QC-j1-r14-16: times from the kernel's monotonic uptime (a wall clock stepped back can't make a negative time pass).
mono_ms() { local up; read -r up _ < /proc/uptime || return 1; echo $(( ${up%.*} * 1000 + 10#${up#*.} * 10 )); }
still_running() { [ ! -s "$1" ]; } # still_running <result file>: the background exec hasn't written its end yet
# after_the_kill <exec end> <kill returned> <baseline>, all in ms (QC-j1-r15-19): the exec's end isn't earlier than the
# kill command's return less one empty exec's time (an exec that ended on its own just before the kill isn't counted).
after_the_kill() { [ "$1" -ge $(( $2 - $3 )) ]; }
# pinned_named <exit> <output file> (QC-j1-r16-22): the pinned point a `recovery:now --pin` run named, printed, only when
# that run exited 0; a run that names one and then fails is a failed pin (1).
# point_named <exit> <output file> (QC-j1-r17-23): the same, for an ordinary point (`recovery:now`).
point_named() {
  local f; [ "$1" = 0 ] || return 1
  f=$(grep -oE '/data/recovery/[0-9]{8}T[0-9]{6}Z\.tar\.gpg' "$2" | head -1); [ -n "$f" ] || return 1
  printf '%s\n' "$f"
}
pinned_named() {
  local f; [ "$1" = 0 ] || return 1
  f=$(grep -oE '/data/recovery/[0-9]{8}T[0-9]{6}Z\.pinned\.tar\.gpg' "$2" | head -1); [ -n "$f" ] || return 1
  printf '%s\n' "$f"
}
exec_ms() { # exec_ms <container>: an empty exec's round trip now, in ms
  local t0 t1; t0=$(mono_ms)
  $P exec --user 10002 "$1" /bin/true > /dev/null 2>&1 || { echo "couldn't look: an exec in $1" >&2; return 2; }
  t1=$(mono_ms); echo $(( t1 - t0 ))
}
contain_bound() { echo $(( 1000 + 3 * $1 )); } # contain_bound <baseline ms>
ended_in_time() { # ended_in_time <exit code> <ms after the Square> <baseline ms>: killed (137), after the kill, and
  # within the bound
  [ "$1" = 137 ] && [ "$2" -ge 0 ] && [ "$2" -le "$(contain_bound "$3")" ]
}
logs_of() { $P logs "$1" 2>&1; }

manifest() { # manifest <volume> <file>: no pipe inside (each step's failure fails it); errors to the log
  onvol "$1" 'cd /data && find . -printf "%y %U %G %m %p %l\n" > /tmp/m-entries && find . -type f -exec sha256sum {} + > /tmp/m-sums && sort /tmp/m-entries && sort -k2 /tmp/m-sums' > "$2" || { echo "couldn't look: manifest of $1"; return 2; }
  [ -s "$2" ] || { echo "couldn't look: empty manifest of $1"; return 2; }
}
unchanged() { # unchanged <volume> <command...>
  local v=$1; shift
  local before="$W/unchanged-before" after="$W/unchanged-after"
  manifest "$v" "$before" || return 2
  "$@"; LAST_RC=$?
  manifest "$v" "$after" || return 2
  cmp -s "$before" "$after"
}

drill_names() { # drill_names <checks file>: inside the drill's own exit (QC-a3-rc-25)
  local list=$1 dropped n bad=0
  dropped="$(dirname "$list")/dropped.txt"
  if [ ! -r "$list" ] || [ ! -s "$list" ]; then echo "FAIL  drill.names (couldn't look: $list)"; DRILL_FAILED=1; return; fi
  while IFS= read -r n; do
    [ -z "$n" ] && continue
    grep -qxF -- "$n" "$W/ran" && continue
    if [ -r "$dropped" ] && grep -q "^$n " "$dropped"; then note "dropped $n ($(grep "^$n " "$dropped" | cut -d' ' -f2-))"; continue; fi
    note "missing $n"; bad=1
  done < "$list"
  while IFS= read -r n; do grep -qxF -- "$n" "$list" || { note "unlisted $n"; bad=1; }; done < "$W/ran"
  if [ $bad = 0 ]; then echo "ok    drill.names"; else echo "FAIL  drill.names"; DRILL_FAILED=1; fi
}

# ---- Trials (consult 2 T2): what a trial makes carries its token; its cleanup removes what carries it, nothing else ----
trial_token_ok() { [[ "$1" =~ ^[a-z0-9]{4,32}$ ]] || { echo "not a trial token: $1" >&2; return 2; }; }
trial_listing() { # trial_listing <root> <token> <dir>...
  # QC-j1-r5-27: a folder find can't read is "couldn't look" (2), never an empty listing.
  local root=${1%/} tok=$2 d out all=
  trial_token_ok "$tok" || return 2
  shift 2
  for d in "$@"; do
    [ -d "$root/${d#/}" ] || continue
    out=$(find "$root/${d#/}" -mindepth 1 -maxdepth 1 -name "*$tok*") || { echo "couldn't look: $root/${d#/}" >&2; return 2; }
    all+=$out$'\n'
    # QC-j1-r3-15: a unit's enablement links sit one level down (multi-user.target.wants/<unit>).
    out=$(find "$root/${d#/}" -mindepth 2 -maxdepth 2 \( -path '*.wants/*' -o -path '*.requires/*' \) -name "*$tok*") || { echo "couldn't look: $root/${d#/}" >&2; return 2; }
    all+=$out$'\n'
  done
  printf '%s' "$all" | sed '/^$/d' | sort -u
}
trial_cleanup() { # trial_cleanup <root> <token> <journal> <dir>...
  # Consult 3 T5 (list, act, list), QC-j1-r4-24 = o9: the token's units are part of the listing; a unit that won't
  # stop, disable or unmask, or a unit listing that fails, keeps every file and the journal (nothing is removed from
  # under a unit that may still run), and the cleanup fails, so it runs again. The journal goes last, and only when the
  # second look finds nothing.
  local root=${1%/} tok=$2 journal=$3 sc=${TRIAL_SYSTEMCTL:-systemctl} u failed= list left units
  trial_token_ok "$tok" || return 2
  shift 3
  [ -f "$journal" ] || { echo "no journal for $tok: nothing removed" >&2; return 1; }
  if [ "$sc" != : ]; then
    units=$($sc list-units --all --plain --no-legend "*$tok*") || { echo "couldn't list the units of $tok: nothing removed, the journal kept" >&2; return 2; }
    for u in $(printf '%s\n' "$units" | awk '{print $1}'); do
      $sc stop "$u" >/dev/null 2>&1 || failed="$failed stop:$u"
      $sc disable "$u" >/dev/null 2>&1 || failed="$failed disable:$u"
      $sc unmask "$u" >/dev/null 2>&1 || failed="$failed unmask:$u"
    done
    if [ -n "$failed" ]; then echo "systemctl failed:$failed: nothing removed, the journal kept (run again)" >&2; return 1; fi
  fi
  list=$(trial_listing "$root/" "$tok" "$@") || { echo "couldn't list what carries $tok: nothing removed, the journal kept" >&2; return 2; }
  [ -z "$list" ] || printf '%s\n' "$list" >> "$journal"
  # QC-j1-r3-15: the journal is read whole first and removed last, even where it sits in a watched folder, so a
  # cleanup stopped part way can run again.
  list=$(sort -u "$journal") || { echo "couldn't read the journal $journal: nothing removed" >&2; return 2; } # QC-j1-r10-23
  local stuck=
  while IFS= read -r p; do
    [ -n "$p" ] && [ "$p" != "$journal" ] || continue
    # QC-j1-r9-22: each journal path checked gone (one no listing finds, the Road trial's /tmp copy, included).
    case "$p" in "$root"/*"$tok"*) rm -rf -- "$p" 2> /dev/null; { [ ! -e "$p" ] && [ ! -L "$p" ]; } || stuck="$stuck $p" ;; esac
  done <<< "$list"
  if [ "$sc" != : ]; then $sc daemon-reload || { echo "systemctl daemon-reload failed: the journal kept (run again)" >&2; return 1; }; fi
  left=$(trial_listing "$root/" "$tok" "$@") || { echo "couldn't list what carries $tok again: the journal kept" >&2; return 2; }
  left=$(printf '%s\n' "$left" | grep -vxF -- "$journal")$stuck
  if [ "$sc" != : ]; then
    units=$($sc list-units --all --plain --no-legend "*$tok*") || { echo "couldn't list the units of $tok again: the journal kept" >&2; return 2; }
    [ -z "$units" ] || left="$left $(printf '%s\n' "$units" | awk '{print $1}' | tr '\n' ' ')"
  fi
  if [ -n "$(printf '%s' "$left" | tr -d '[:space:]')" ]; then printf 'left (the journal kept, run again): %s\n' "$left" >&2; return 1; fi
  # QC-j1-r6-23: "removed" only once the journal itself is gone.
  rm -f -- "$journal" && [ ! -e "$journal" ] || { echo "the journal $journal couldn't be removed: run again" >&2; return 1; }
  echo "trial $tok removed"
}
# ---- What the engine holds for a token (consult 3 T5): containers, pods, volumes and networks whose name carries it ----
engine_listing() { # engine_listing <token>: "<kind> <name>" lines; 2 if any listing failed (never "none")
  local tok=$1 out
  trial_token_ok "$tok" || return 2
  out=$($P ps -a --filter "name=$tok" --format '{{.Names}}') || return 2
  printf '%s\n' "$out" | awk -v t="$tok" 'index($0, t) { print "container " $0 }'
  out=$($P pod ps --filter "name=$tok" --format '{{.Name}}') || return 2
  printf '%s\n' "$out" | awk -v t="$tok" 'index($0, t) { print "pod " $0 }'
  out=$($P volume ls -q --filter "name=$tok") || return 2
  printf '%s\n' "$out" | awk -v t="$tok" 'index($0, t) { print "volume " $0 }'
  out=$($P network ls --filter "name=$tok" --format '{{.Name}}') || return 2
  printf '%s\n' "$out" | awk -v t="$tok" 'index($0, t) { print "network " $0 }'
  return 0
}
engine_cleanup() { # engine_cleanup <token> <name>...: list, remove what is listed, list again; 0 only when the second look is empty
  # QC-j1-r5-1 = o8: only the listed entries whose whole name is one of <name>... (the trial's own names) are acted on;
  # anything else carrying the token is left untouched and reported, so "nothing carries" is never said over it.
  # QC-j1-r5-41: a pod goes with -f (its infra container runs until the pod is removed). No scratch file (QC-j1-r5-22).
  local tok=$1 kind n left list
  shift
  [ $# -gt 0 ] || { echo "engine_cleanup: no names given for $tok: nothing removed" >&2; return 2; }
  list=$(engine_listing "$tok") || { echo "couldn't list what carries $tok: nothing removed" >&2; return 2; }
  own() { local x; for x in "${@:2}"; do [ "$1" = "$x" ] && return 0; done; return 1; }
  while read -r kind n; do
    [ -n "$n" ] && own "$n" "$@" || continue
    case "$kind" in
      container) $P stop -t 30 "$n" > /dev/null 2>&1; $P rm "$n" > /dev/null 2>&1 ;;
      pod) $P pod rm -f "$n" > /dev/null 2>&1 ;;
    esac
  done <<< "$list"
  while read -r kind n; do
    [ -n "$n" ] && own "$n" "$@" || continue
    case "$kind" in
      volume) $P volume rm "$n" > /dev/null 2>&1 ;;
      network) $P network rm "$n" > /dev/null 2>&1 ;;
    esac
  done <<< "$list"
  left=$(engine_listing "$tok") || { echo "couldn't list what carries $tok again" >&2; return 2; }
  if [ -n "$left" ]; then printf 'left: %s\n' "$left" | tr '\n' ' ' >&2; echo >&2; return 1; fi
  echo "engine: nothing carries $tok"
}
trial_ports_free() { # trial_ports_free <port>...
  local p out
  for p in "$@"; do
    out=$(ss -Hltn "sport = :$p") || { echo "couldn't look: port $p"; return 2; }
    [ -z "$out" ] || { echo "port $p is in use"; return 1; }
  done
  return 0
}
