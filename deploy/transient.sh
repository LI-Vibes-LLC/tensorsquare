# Sourced by the deploy scripts (deploy/recovery.sh): a transient unit (systemd-run)
# that does a permanent unit's job takes that unit's identity, keys, sandbox and memory limit from its installed
# template, so the two can't drift apart (broad QC1-3: the recovery backups once lacked the config mask the permanent
# units have; broad QC4-3: they ran with no memory limit, the permanent units' being defined in their templates only).
#   unit_props <template file> <handle>   fills the array UNIT_PROPS with systemd-run arguments (-p Key=Value, %i
#                                         expanded): every [Service] line except how the unit starts, what it runs and
#                                         its scheduling (nice, I/O class, CPU share), which the caller gives itself.
#                                         Its memory and task limits are taken over, and a template without a MemoryMax
#                                         is refused: no recovery unit runs unbounded.
#   bank_backup_props <prefix> <handle> <src>    tensorsquare-bank-backup@'s (the Bank's user, keys, sandbox, no
#                                         network, memory), running the Bank code in <src>
#   square_backup_props <prefix> <handle>        tensorsquare@'s (the Square's user, keys, sandbox, memory)
#   recovery_memory_max <prefix>          prints the memory limit of the root unit that makes recovery points
#                                         (tensorsquare-offsite@, deploy/recovery.sh): tensorsquare-bank-backup@'s
#                                         MemoryMax, since its heaviest step, the drill's restore of the Bank's backup,
#                                         is that unit's job. Defined there once, not restated.
# A transient unit expands no specifiers: a line using %d (a credential's path) is left to the caller, which reads it
# from $CREDENTIALS_DIRECTORY; any other specifier, or a continued line, fails rather than being passed on unexpanded.
unit_props() {
  local file=$1 h=$2 line key section=
  UNIT_PROPS=()
  [ -f "$file" ] || { echo "no unit template $file" >&2; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case "$line" in '' | '#'* | ';'*) continue ;; '['*) section=$line; continue ;; esac
    [ "$section" = "[Service]" ] || continue
    key=${line%%=*}
    case "$key" in
      Type | ExecStart* | ExecStop* | ExecReload | ExecCondition | Restart | RestartSec | TimeoutStartSec | TimeoutStopSec | WorkingDirectory | \
        Nice | IOSchedulingClass | IOSchedulingPriority | CPUQuota | CPUWeight) continue ;;
      Environment) case "$line" in *=%d/*) continue ;; esac ;;
    esac
    case "$line" in *\\) echo "$file: a continued line ($key) can't be taken over" >&2; return 1 ;; esac
    line=${line//"%i"/$h}
    case "$line" in *%*) echo "$file: $key uses a specifier a transient unit can't expand" >&2; return 1 ;; esac
    UNIT_PROPS+=(-p "$line")
  done <"$file"
  # Never an empty or partial identity: a unit without its own user would run as root. Never without a memory limit.
  local p have_user=0 have_dyn=0 have_mem=0
  for p in "${UNIT_PROPS[@]}"; do
    case "$p" in User=?*) have_user=1 ;; DynamicUser=yes) have_dyn=1 ;; MemoryMax=?*) have_mem=1 ;; esac
  done
  [ $have_user = 1 ] && [ $have_dyn = 1 ] || { echo "$file: no DynamicUser and User to take over" >&2; return 1; }
  [ $have_mem = 1 ] || { echo "$file: no MemoryMax to take over" >&2; return 1; }
}
bank_backup_props() {
  unit_props "/etc/systemd/system/$1-bank-backup@.service" "$2" || return 1
  UNIT_PROPS+=(-p "WorkingDirectory=$3/bank/apps/server")
}
square_backup_props() {
  unit_props "/etc/systemd/system/$1@.service" "$2"
}
recovery_memory_max() {
  local file="/etc/systemd/system/$1-bank-backup@.service" m
  m=$(sed -nE 's/^[[:space:]]*MemoryMax=([0-9]+[KMGT]?)[[:space:]]*$/\1/p' "$file" 2>/dev/null | tail -1)
  [ -n "$m" ] || { echo "$file: no MemoryMax for the recovery unit to take" >&2; return 1; }
  printf '%s\n' "$m"
}
