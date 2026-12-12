#!/usr/bin/env bash
# AC-S18 (provisioning isolation): Square <a> can't read Square <b>'s directories, secrets or sockets. Run as root:
#   check-isolation.sh <a> <b> [<unit>...]   (TS_UNIT_PREFIX as given to install.sh, for a trial)
# 1. From <a>'s square process against <b>: its files, keys, config, processes and ports.
# 2. Within <a> (broad QC1-1; CHECK_WITHIN=0 skips it): its Bank runs as a user of its own (tsb-<a>), apart from its
#    square and worker (tsq-<a>), and neither side reaches the other's files, processes, open descriptors
#    (/proc/<pid>/fd), mounts and credentials (/proc/<pid>/root) or environment. Controls show the probes can succeed.
# 3. Each <unit> named, a running unit of <a> (a recovery backup's, say; broad QC1-3): from it,
#    nothing of <b>, of the host's config or keys, or of <a>'s other user; and from every process of <a> and <b>, none
#    of the host's config through its /proc/<pid>/root.
# Each probe runs exactly as the process it names could: inside its mount namespace (where its sandbox applies), as
# its user, groups and no capabilities. Read-only; prints PASS/FAIL per probe and exits 1 if any fails.
set -uo pipefail
# QC-j1-r12-o10: no NODE_* setting from the caller reaches node here (NODE_OPTIONS would load other code).
for v in $(env | sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
a="${1:-}"
b="${2:-}"
[[ "$a" =~ ^[a-z][a-z0-9-]{1,30}$ && "$b" =~ ^[a-z][a-z0-9-]{1,30}$ && "$a" != "$b" ]] || { echo "usage: check-isolation.sh <a> <b> [<unit>...]" >&2; exit 64; }
shift 2
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
prefix="${TS_UNIT_PREFIX:-tensorsquare}"
# A Square's unit of a kind ("", -worker, -bank): under the prefix if it runs so (a trial), else the usual name.
unit_of() { if [ "$(systemctl show -p ActiveState --value "$prefix${2:-}@$1.service")" = active ]; then echo "$prefix${2:-}@$1.service"; else echo "tensorsquare${2:-}@$1.service"; fi; }
uid_of() { awk '/^Uid:/ { print $2 }' "/proc/$1/status" 2>/dev/null; }
# A unit's main process once it runs as its own user (a process systemd has just started is root for a moment).
running_pid() {
  local p
  for _ in $(seq 1 40); do
    p=$(systemctl show -p MainPID --value "$1" 2>/dev/null)
    [[ "$p" =~ ^[1-9][0-9]*$ ]] && [ -n "$(uid_of "$p")" ] && [ "$(uid_of "$p")" != 0 ] && { echo "$p"; return 0; }
    sleep 0.25
  done
  return 1
}
pid_of() { running_pid "$(unit_of "$1" "${2:-}")" || true; }
pa=$(pid_of "$a")
[[ "$pa" =~ ^[1-9][0-9]*$ ]] || { echo "$a isn't running" >&2; exit 1; }
uid=$(uid_of "$pa")
gid=$(awk '/^Gid:/ { print $2 }' "/proc/$pa/status")
groups=$(awk '/^Groups:/ { $1 = ""; gsub(/^ +| +$/, ""); gsub(/ +/, ","); print }' "/proc/$pa/status")
# A command exactly as process <pid> could run it.
as_pid() {
  local p=$1 u g gs
  shift
  u=$(uid_of "$p")
  g=$(awk '/^Gid:/ { print $2 }' "/proc/$p/status" 2>/dev/null)
  gs=$(awk '/^Groups:/ { $1 = ""; gsub(/^ +| +$/, ""); gsub(/ +/, ","); print }' "/proc/$p/status" 2>/dev/null)
  [ -n "$u" ] && [ "$u" != 0 ] && [ -n "$g" ] || return 1
  nsenter --target "$p" --mount -- setpriv --reuid="$u" --regid="$g" --groups="${gs:-$g}" --inh-caps=-all --bounding-set=-all -- "$@"
}
as_a() { as_pid "$pa" "$@"; }
# The same, from inside its unit's cgroup too, where systemd's per-unit restrictions (socket binding) apply.
cg=$(systemctl show -p ControlGroup --value "$(unit_of "$a")")
as_a_cg() { bash -c 'echo $$ >"/sys/fs/cgroup$0/cgroup.procs" && exec "$@"' "$cg" nsenter --target "$pa" --mount -- setpriv --reuid="$uid" --regid="$gid" --groups="${groups:-$gid}" --inh-caps=-all --bounding-set=-all -- "$@"; }
fail=0
# probe_as <pid> <what> <"denied" or "allowed"> <command>...; probe <what> <want> <command>... (as <a>'s square).
probe_as() {
  local p=$1 what=$2 want=$3 got
  shift 3
  if as_pid "$p" "$@" >/dev/null 2>&1; then got=allowed; else got=denied; fi
  if [ "$got" = "$want" ]; then echo "PASS  $what ($got)"; else echo "FAIL  $what ($got, want $want)"; fail=1; fi
}
probe() { probe_as "$pa" "$@"; }
echo "$a runs as uid $uid (groups $groups); probing $b."
[ "$uid" != 0 ] && [ "$uid" != "$(id -u tensorsquare)" ] && echo "PASS  $a has a user of its own" || { echo "FAIL  $a runs as uid $uid"; fail=1; }
pb=$(pid_of "$b")
if [[ "$pb" =~ ^[1-9][0-9]*$ ]]; then
  ub=$(awk '/^Uid:/ { print $2 }' "/proc/$pb/status")
  [ "$ub" != "$uid" ] && echo "PASS  $b has another user ($ub)" || { echo "FAIL  $a and $b share uid $uid"; fail=1; }
  probe "$b's process isn't visible" denied test -e "/proc/$pb/status"
  probe "$b's environment" denied cat "/proc/$pb/environ"
  probe "$b's open files" denied ls "/proc/$pb/fd"
fi
probe "its own data (sanity)" allowed test -r "/var/lib/tensorsquare/$a/square.db"
probe "$b's data directory" denied ls "/var/lib/tensorsquare/$b/"
probe "$b's database" denied cat "/var/lib/private/tensorsquare/$b/square.db"
probe "$b's secrets" denied cat "/var/lib/private/tensorsquare/$b/secrets/seal.key"
probe "$b's Bank" denied ls "/var/lib/private/tensorsquare-bank/$b/"
probe "its own Bank's data" denied ls "/var/lib/tensorsquare-bank/$a/"
probe "$b's vault key" denied cat "/srv/tensorsquare/keys/$b/vault.key"
probe "its own vault key file" denied cat "/srv/tensorsquare/keys/$a/vault.key"
probe "$b's config" denied cat "/srv/tensorsquare/config/$b.env"
probe "the host's TensorSquare config" denied ls /srv/tensorsquare/config/
probe "the old shared data root" denied ls /srv/tensorsquare/data/
probe "TensorBank standalone" denied ls /srv/tensorbank/
probe "writing the code" denied touch /srv/tensorsquare/src/.isolation-probe
probe "reading the code (needed)" allowed test -r /srv/tensorsquare/src/apps/square-server/dist/main.js

# 2. Within <a> (broad QC1-1): its Bank against its square and worker, both ways.
sa=$pa
wa=$(pid_of "$a" -worker)
ba=$(pid_of "$a" -bank)
if [ "${CHECK_WITHIN:-1}" = 1 ]; then
  if ! [[ "$ba" =~ ^[1-9][0-9]*$ ]]; then
    echo "FAIL  $a's Bank isn't running: nothing to check it against"; fail=1
  else
    buid=$(uid_of "$ba")
    echo "$a's Bank runs as uid $buid; probing it against its square (pid $sa) and worker (pid ${wa:-none}), both ways."
    [ "$buid" != 0 ] && [ "$buid" != "$uid" ] && [ "$buid" != "$(id -u tensorsquare)" ] && echo "PASS  $a's Bank has a user of its own, not its Square's" || { echo "FAIL  $a's Bank runs as uid $buid (its square as $uid)"; fail=1; }
    # Controls: what one user may reach of its own (else each "denied" below would prove nothing).
    probe_as "$ba" "control: the Bank reads its own data" allowed test -r "/var/lib/tensorsquare-bank/$a/data/tensorbank.db"
    probe_as "$ba" "control: the Bank reads its own open files through /proc" allowed ls "/proc/$ba/fd"
    probe_as "$ba" "control: the Bank reads its own mounts through /proc/<pid>/root" allowed test -d "/proc/$ba/root/var/lib/tensorsquare-bank/$a/data"
    [[ "$wa" =~ ^[1-9][0-9]*$ ]] && probe_as "$wa" "control: the worker reaches its square's open files (one user, by design)" allowed ls "/proc/$sa/fd"
    for t in "square:$sa" "worker:$wa"; do
      name=${t%%:*}
      tp=${t#*:}
      [[ "$tp" =~ ^[1-9][0-9]*$ ]] || { echo "FAIL  $a's $name isn't running"; fail=1; continue; }
      probe_as "$ba" "$a's $name isn't visible to its Bank" denied test -e "/proc/$tp/status"
      probe_as "$ba" "$a's $name's open files (its databases), from its Bank" denied ls "/proc/$tp/fd"
      probe_as "$ba" "$a's $name's credentials (vault key) through /proc/<pid>/root, from its Bank" denied ls "/proc/$tp/root/run/credentials/"
      probe_as "$ba" "$a's $name's data through /proc/<pid>/root, from its Bank" denied head -c1 "/proc/$tp/root/var/lib/tensorsquare/$a/square.db"
      probe_as "$ba" "$a's $name's environment, from its Bank" denied cat "/proc/$tp/environ"
      probe_as "$tp" "its Bank isn't visible to $a's $name" denied test -e "/proc/$ba/status"
      probe_as "$tp" "its Bank's open files, from $a's $name" denied ls "/proc/$ba/fd"
      probe_as "$tp" "its Bank's credentials through /proc/<pid>/root, from $a's $name" denied ls "/proc/$ba/root/run/credentials/"
      probe_as "$tp" "its Bank's data through /proc/<pid>/root, from $a's $name" denied head -c1 "/proc/$ba/root/var/lib/tensorsquare-bank/$a/data/tensorbank.db"
      probe_as "$tp" "its Bank's environment, from $a's $name" denied cat "/proc/$ba/environ"
      probe_as "$tp" "its Bank's data directory, from $a's $name" denied ls "/var/lib/private/tensorsquare-bank/$a/"
    done
    probe_as "$ba" "$a's square data, from its Bank" denied ls "/var/lib/tensorsquare/$a/"
    probe_as "$ba" "$a's square database, from its Bank" denied head -c1 "/var/lib/private/tensorsquare/$a/square.db"
    probe_as "$ba" "$a's config, from its Bank" denied cat "/srv/tensorsquare/config/$a.env"
    probe_as "$ba" "$b's config, from $a's Bank" denied cat "/srv/tensorsquare/config/$b.env"
    probe_as "$ba" "$b's Bank, from $a's Bank" denied ls "/var/lib/private/tensorsquare-bank/$b/"
    probe_as "$ba" "the host's keys, from $a's Bank" denied ls /srv/tensorsquare/keys/
  fi
fi

# 3. Each unit named (a running unit of <a>: a recovery backup's, broad QC1-3).
pbb=$(pid_of "$b" -bank)
for unit in "$@"; do
  p=$(running_pid "$unit") || { echo "FAIL  $unit isn't running"; fail=1; continue; }
  pu=$(uid_of "$p")
  role=
  [ "$pu" = "$uid" ] && role=square
  [[ "$ba" =~ ^[1-9][0-9]*$ ]] && [ "$pu" = "$(uid_of "$ba")" ] && role=bank
  echo "$unit runs as uid $pu (${role:-neither $a's square user nor its Bank's}); probing it."
  [ -n "$role" ] || { echo "FAIL  $unit runs as neither $a's square user nor its Bank's"; fail=1; continue; }
  probe_as "$p" "$b's config, from $unit" denied cat "/srv/tensorsquare/config/$b.env"
  probe_as "$p" "$b's Bank config, from $unit" denied cat "/srv/tensorsquare/config/bank/$b.env"
  probe_as "$p" "the host's TensorSquare config, from $unit" denied ls /srv/tensorsquare/config/
  probe_as "$p" "the host's keys, from $unit" denied ls /srv/tensorsquare/keys/
  probe_as "$p" "$b's data, from $unit" denied ls "/var/lib/private/tensorsquare/$b/"
  probe_as "$p" "$b's Bank, from $unit" denied ls "/var/lib/private/tensorsquare-bank/$b/"
  probe_as "$p" "TensorBank standalone, from $unit" denied ls /srv/tensorbank/
  if [ "$role" = bank ]; then
    probe_as "$p" "control: $unit reads its Bank's data" allowed test -r "/var/lib/tensorsquare-bank/$a/data/tensorbank.db"
    probe_as "$p" "$a's square data, from $unit" denied head -c1 "/var/lib/private/tensorsquare/$a/square.db"
    other=$sa
  else
    probe_as "$p" "control: $unit reads its Square's data" allowed test -r "/var/lib/tensorsquare/$a/square.db"
    probe_as "$p" "$a's Bank's data, from $unit" denied ls "/var/lib/private/tensorsquare-bank/$a/"
    other=$ba
  fi
  # Through its /proc/<pid>/root: no process of <a> or <b> finds the host's config there; the other user of <a> not
  # even it. A same-user process does reach its root (the control), so the config's absence is its mask.
  same=$sa; [ "$role" = bank ] && same=$ba
  [[ "$same" =~ ^[1-9][0-9]*$ ]] && probe_as "$same" "control: $a's $role user reaches $unit's root through /proc" allowed test -d "/proc/$p/root/srv/tensorsquare/src"
  for q in "$a's square:$sa" "$a's worker:$wa" "$a's Bank:$ba" "$b's square:$pb" "$b's Bank:$pbb"; do
    qp=${q##*:}
    [[ "$qp" =~ ^[1-9][0-9]*$ ]] || continue
    probe_as "$qp" "$b's config through $unit's /proc/<pid>/root, from ${q%:*}" denied head -c1 "/proc/$p/root/srv/tensorsquare/config/$b.env"
    probe_as "$qp" "$a's config through $unit's /proc/<pid>/root, from ${q%:*}" denied head -c1 "/proc/$p/root/srv/tensorsquare/config/$a.env"
  done
  if [[ "$other" =~ ^[1-9][0-9]*$ ]]; then
    probe_as "$other" "$unit isn't visible to $a's other user" denied test -e "/proc/$p/status"
    probe_as "$other" "$unit's open files, from $a's other user" denied ls "/proc/$p/fd"
    probe_as "$other" "$unit's credentials through /proc/<pid>/root, from $a's other user" denied ls "/proc/$p/root/run/credentials/"
  fi
done
# Sockets: the Square's and its Bank's are TCP on loopback, reachable by anything on the host, so each takes only its
# own Square's credentials (the Bank: tokens the Square signed with its own key). An unauthenticated call is refused.
bport=$(grep -m1 '^TS_PORT=' "/srv/tensorsquare/config/$b.env" | cut -d= -f2-)
if [[ "$bport" =~ ^[0-9]+$ ]]; then
  code=$(as_a curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$bport/api/v1/today" 2>/dev/null || echo 000)
  [ "$code" = 401 ] && echo "PASS  $b's API refuses $a without $b's session (401)" || { echo "FAIL  $b's API answered $a with $code"; fail=1; }
  code=$(as_a curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$((bport + 2))/api/agents" 2>/dev/null || echo 000)
  case "$code" in 401 | 403) echo "PASS  $b's Bank refuses $a without $b's key ($code)" ;; *) echo "FAIL  $b's Bank answered $a with $code"; fail=1 ;; esac
fi
# Ports (QC35-1): each of <b>'s ports is a socket systemd holds, so <a> can't take one even while <b>'s process is
# down. With CHECK_TAKEOVER=1 (trials only: it stops <b>'s square for a moment) that is tried for real.
NODE=/srv/tensorsquare/toolchain/node/bin/node
bunit=$(unit_of "$b")
bp="${bunit%@*}"
for bsock in "$bp@$b.socket" "$bp-bank-mcp@$b.socket" "$bp-bank-admin@$b.socket"; do
  [ "$(systemctl show -p ActiveState --value "$bsock")" = active ] && echo "PASS  $b's port is held by systemd ($bsock)" || { echo "FAIL  $b's port isn't a socket systemd holds ($bsock)"; fail=1; }
done
if [ "${CHECK_TAKEOVER:-}" = 1 ] && [[ "${bport:-}" =~ ^[0-9]+$ ]]; then
  # The probe itself works: it binds a free port.
  free=$("$NODE" -e "const s = require('net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })")
  as_a_cg "$NODE" -e "require('net').createServer().listen($free, '127.0.0.1', () => process.exit(0)).on('error', () => process.exit(1))" >/dev/null 2>&1 || { echo "FAIL  the bind probe doesn't work"; fail=1; }
  bind_js="require('net').createServer().listen($bport, '127.0.0.1', () => process.exit(0)).on('error', () => process.exit(1))"
  systemctl stop "$bunit"
  if as_a_cg "$NODE" -e "$bind_js" >/dev/null 2>&1; then echo "FAIL  $a took $b's port while $b was down"; fail=1; else echo "PASS  $a can't take $b's port while $b is down"; fi
  systemctl start "$bunit"
  # Up again (answering on its port) before anything else looks at it.
  for _ in $(seq 1 40); do curl -fs "http://127.0.0.1:$bport/healthz" >/dev/null 2>&1 && break; sleep 0.25; done
fi

# No unit loads a credential from where a Square can write (QC64-1: a Square could point such a path at another's).
if grep -h '^LoadCredential=' /etc/systemd/system/"$prefix"*@.service 2>/dev/null | grep -q ':/var/lib'; then
  echo "FAIL  a unit loads a credential from a Square's own state"; fail=1
else
  echo "PASS  every credential comes from root's keys"
fi

[ $fail = 0 ] && echo "AC-S18: $a is isolated from $b." || echo "AC-S18: FAILED for $a against $b."
exit $fail
