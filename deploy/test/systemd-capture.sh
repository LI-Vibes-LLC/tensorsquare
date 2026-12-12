#!/usr/bin/env bash
# J-r20 item 2, J-r21 item 1: what systemd itself does with the states and transitions deploy/hold.sh's UNIT_TABLE and
# the harnesses' model (deploy/test/systemd-model.sh, TRANSITIONS) rely on, captured from a real systemd. Never on a
# host with units of its own: it runs inside a throwaway podman container with systemd as PID 1, with throwaway units
# (cap-*) shaped like the release's own (a gateway, a Square and its worker, a Bank with its two sockets, a Bank backup
# job), every hold and lift made by the release's own deploy/hold.sh (copied into the image beside this script).
#   bash deploy/test/systemd-capture.sh container [<fixture out>]   build the image, run the capture; the fixture is
#                                                                   written (or printed) only when the run is complete
#   bash deploy/test/systemd-capture.sh run                         inside the container only (as PID 1's root)
# The fixture: "# ..." header lines (the image, the systemd in it and on the host, the default start timeout); "row
# <state> type=<T> active=<A> sub=<S> pid=<0|1> isactive=<exit>" (consult 5 section 6: one per UNIT_TABLE state); "q<id>
# <answers>" (J-r20's check-first questions, J-r21's q8-q12); "setup-failed <step>" for a setup step that failed; and
# last "end <count of row and q lines> <sha256 of this script> <sha256 of hold.sh>" (q13). A run cut short has no end
# line, and the wrapper then writes no fixture (exit 2). capture_check (systemd-model.sh) requires every row and q id
# exactly once (its EXPECT list), no setup-failed line, end's count, and the tree's own digests.
set -uo pipefail
IMG=localhost/ts-systemd-capture:ubuntu-24.04
BASE=docker.io/library/ubuntu:24.04
P=${CAPTURE_PODMAN:-podman --cgroup-manager=cgroupfs --events-backend=file}

if [ "${1:-}" = container ]; then
  out=${2:-}
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  ctx=$(mktemp -d); trap 'rm -rf "$ctx"' EXIT
  cp "$here/systemd-capture.sh" "$here/../hold.sh" "$ctx/" || { echo "capture: couldn't copy the script and hold.sh" >&2; exit 2; }
  printf 'FROM %s\nRUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv python3 && rm -rf /var/lib/apt/lists/*\nCOPY systemd-capture.sh hold.sh /cap/\nSTOPSIGNAL SIGRTMIN+3\nCMD ["/sbin/init"]\n' "$BASE" > "$ctx/Containerfile"
  # shellcheck disable=SC2086
  $P build -q -t "$IMG" -f "$ctx/Containerfile" "$ctx" > /dev/null || { echo "capture: the image didn't build" >&2; exit 2; }
  name=ts-capture-$$
  # shellcheck disable=SC2086
  $P run -d --name "$name" --systemd=always --cgroupns=private "$IMG" > /dev/null || { echo "capture: the container didn't start" >&2; exit 2; }
  trap '$P rm -f "$name" > /dev/null 2>&1; rm -rf "$ctx"' EXIT
  st=
  for _ in $(seq 1 60); do st=$($P exec "$name" systemctl is-system-running 2> /dev/null); case "$st" in running|degraded) break ;; esac; sleep 1; done
  case "$st" in running|degraded) ;; *) echo "capture: systemd in the container didn't come up ($st)" >&2; exit 2 ;; esac
  {
    echo "# systemd-capture: image $BASE ($($P image inspect --format '{{.Id}}' "$IMG" | cut -c1-12)), run by $($P --version)"
    echo "# systemd in the container: $($P exec "$name" systemctl --version | head -1)"
    echo "# systemd on the host (read only): $(systemctl --version | head -1)"
  } > "$ctx/fixture"
  # shellcheck disable=SC2086
  $P exec "$name" bash /cap/systemd-capture.sh run >> "$ctx/fixture" 2> "$ctx/err"; rc=$?
  # q13 (QC-j1-r21-15): a fixture only from a run that exited 0 and wrote its end line; never a partial one.
  if [ "$rc" != 0 ] || ! tail -n 1 "$ctx/fixture" | grep -qE '^end [0-9]+ [0-9a-f]{64} [0-9a-f]{64}$'; then
    tail -n 20 "$ctx/err" >&2
    echo "capture: the run didn't finish (exit $rc; its last line: $(tail -n 1 "$ctx/fixture")): no fixture written" >&2; exit 2
  fi
  if [ -n "$out" ]; then cp "$ctx/fixture" "$out" || exit 2; else cat "$ctx/fixture"; fi
  exit 0
fi
[ "${1:-}" = run ] || { echo "usage: systemd-capture.sh container [<fixture out>] | run" >&2; exit 64; }
[ "$$" != 1 ] && [ -d /run/systemd/system ] && [ -e /cap/systemd-capture.sh ] && [ -e /cap/hold.sh ] || { echo "capture: run only inside its container" >&2; exit 2; }

# The release's own hold: hold_units, unhold_units and unit_state as it has them (its own folders, the container's).
# shellcheck disable=SC1091
. /cap/hold.sh
OWN="promote cap"
N=0
out() { N=$((N + 1)); printf '%s\n' "$*"; }   # a row or q line (end's count)
chk() { "$@" > /dev/null 2>&1 || echo "setup-failed $*"; }   # a step that must work (the comparator fails its line)
U=/etc/systemd/system
echo "# timeouts DefaultTimeoutStartUSec=$(systemctl show -p DefaultTimeoutStartUSec --value)"

# ---- the units ----------------------------------------------------------------------------------------------------
# serve.py <name>: notes its start in /run/cap-order, then answers "ok" to each connection on any socket it was given.
cat > /cap/serve.py <<'PY'
import os, select, socket, sys, time
open('/run/cap-order', 'a').write('%.3f %s\n' % (time.time(), sys.argv[1]))
ls = [socket.socket(fileno=3 + i) for i in range(int(os.environ.get('LISTEN_FDS', '1')))]
while True:
    for s in select.select(ls, [], [])[0]:
        c, _ = s.accept()
        c.sendall(b'ok\n')
        c.close()
PY
# work.py <name>: notes its start, then runs (the worker: no socket).
cat > /cap/work.py <<'PY'
import sys, time
open('/run/cap-order', 'a').write('%.3f %s\n' % (time.time(), sys.argv[1]))
while True:
    time.sleep(60)
PY
printf '#!/bin/sh\necho "$(date +%%s.%%N) cap-bk" >> /run/cap-order\n' > /cap/bk.sh
sock() { printf '[Socket]\nListenStream=127.0.0.1:%s\n%b' "$2" "${3:+Service=$3\n}" > "$U/$1"; }   # <unit> <port> [service]
svc() { # <unit> <[Unit] lines> <[Service] lines> [script]: long-running, shaped like the release's services
  printf '[Unit]\n%b[Service]\nType=simple\nRestart=on-failure\nRestartSec=3\n%bExecStart=/usr/bin/python3 /cap/%s %s\n' "$2" "$3" "${4:-serve.py}" "${1%.service}" > "$U/$1"
}
# q1-q7's pair (as J-r20 had it: no restart), the gateway (q8), the same on a 20 s start timeout (q9) and its twelve
# dummies, the Square and its worker, the Bank with its two sockets (install.sh's drop-in), the Bank backup and its
# timer, a boot-like target.
sock cap.socket 7731; printf '[Service]\nExecStart=/usr/bin/python3 /cap/serve.py cap\n' > "$U/cap.service"
printf '[Service]\nType=oneshot\nExecStart=/bin/true\n' > "$U/cap-job.service"
printf '[Timer]\nOnActiveSec=1\nAccuracySec=100ms\n' > "$U/cap-job.timer"
sock cap-gw.socket 7732; svc cap-gw.service 'Requires=cap-gw.socket\nAfter=cap-gw.socket\n' ''
sock cap-gw20.socket 7733; svc cap-gw20.service 'Requires=cap-gw20.socket\nAfter=cap-gw20.socket\n' 'TimeoutStartSec=20s\n'
Z=; for i in 01 02 03 04 05 06 07 08 09 10 11 12; do printf '[Service]\nType=oneshot\nExecStart=/bin/true\n' > "$U/cap-gw20-z$i.service"; Z+=" cap-gw20-z$i.service"; done
sock cap-sq.socket 7734; svc cap-sq.service 'Requires=cap-sq.socket\nAfter=cap-sq.socket\n' ''
svc cap-wk.service 'After=cap-sq.service\n' '' work.py
sock cap-bank-mcp.socket 7735 cap-bank.service; sock cap-bank-admin.socket 7736 cap-bank.service
svc cap-bank.service 'After=cap-sq.service\nRequires=cap-bank-mcp.socket cap-bank-admin.socket\nAfter=cap-bank-mcp.socket cap-bank-admin.socket\n' 'Sockets=cap-bank-mcp.socket cap-bank-admin.socket\n'
printf '[Unit]\nAfter=cap-bank.service\n[Service]\nType=oneshot\nExecStart=/bin/sh /cap/bk.sh\n' > "$U/cap-bk.service"
printf '[Timer]\nOnActiveSec=1\nAccuracySec=100ms\n' > "$U/cap-bk.timer"
printf '[Unit]\nWants=cap-sq.service cap-wk.service cap-bank.service cap-bk.service cap-sq.socket cap-bank-mcp.socket cap-bank-admin.socket\n' > "$U/cap-boot.target"
# The rows' units: a plain long-running service, one that fails, one that crash-loops, a job at work, a job that fails,
# a calendar timer and its service (QC-j1-r21-14: a timer with no service is refused).
printf '[Service]\nExecStart=/bin/sleep infinity\n' > "$U/cap-run.service"
printf '[Service]\nExecStart=/bin/false\n' > "$U/cap-fail.service"
printf '[Service]\nExecStart=/bin/false\nRestart=always\nRestartSec=60\n' > "$U/cap-loop.service"
printf '[Service]\nType=oneshot\nExecStart=/bin/sleep 30\n' > "$U/cap-work.service"
printf '[Service]\nType=oneshot\nExecStart=/bin/false\n' > "$U/cap-jobfail.service"
printf '[Service]\nType=oneshot\nExecStart=/bin/true\n' > "$U/cap-cal.service"
printf '[Timer]\nOnCalendar=yearly\n' > "$U/cap-cal.timer"
chk systemctl daemon-reload

row() { # <state name> <unit>
  local o t= a= s= p= rc k v
  o=$(systemctl show -p Type -p ActiveState -p SubState -p MainPID "$2")
  while IFS='=' read -r k v; do case "$k" in Type) t=$v ;; ActiveState) a=$v ;; SubState) s=$v ;; MainPID) p=$v ;; esac; done <<< "$o"
  systemctl is-active --quiet "$2"; rc=$?
  out "row $1 type=${t:--} active=$a sub=$s pid=$([ "${p:-0}" = 0 ] && echo 0 || echo 1) isactive=$rc"
}
st() { systemctl show -p ActiveState -p SubState --value "$1" | tr '\n' '/' | sed 's#/$##'; }
word() { local w rc=0; w=$(unit_state "$1" "$OWN") || rc=$?; if [ "$rc" = 0 ]; then echo "${w%% *}"; else echo "rc=$rc"; fi; }
nres() { systemctl show -p NRestarts --value "$1"; }
timedout() { journalctl -q -u "$1" --since "@$2" 2> /dev/null | grep -qi 'timed out' && echo yes || echo no; }   # <unit> <since>
client() { # <id> <port>: connects and sends nothing (queued); /run/cap-served-<id> when it is answered "ok"; held open
  # until /run/cap-client-<id> goes (or 600 s)
  rm -f "/run/cap-served-$1"
  python3 -c 'import os, select, socket, sys, time
c = socket.create_connection(("127.0.0.1", int(sys.argv[2]))); f = "/run/cap-client-" + sys.argv[1]; open(f, "w").close()
end = time.time() + 600
while os.path.exists(f) and time.time() < end:
    if select.select([c], [], [], 0.1)[0]:
        if c.recv(16).startswith(b"ok"): open("/run/cap-served-" + sys.argv[1], "w").write("%.3f" % time.time())
        break
c.close()' "$1" "$2" &
  for _ in $(seq 1 50); do [ -e "/run/cap-client-$1" ] && return 0; sleep 0.1; done
}
served() { [ -e "/run/cap-served-$1" ] && echo yes || echo no; }
reset_units() { # <units...>: clients let go, the units stopped and reset, no hold of this run's owners left
  rm -f /run/cap-client-*
  systemctl stop "$@" > /dev/null 2>&1; systemctl reset-failed "$@" > /dev/null 2>&1
  unhold_units "$OWN" "$@" > /dev/null 2>&1; unhold_units "restore cap" "$@" > /dev/null 2>&1
}

# ---- the rows (consult 5 section 6) -------------------------------------------------------------------------------
chk systemctl start cap-run.service; sleep 1; row running cap-run.service
row idle cap.service
systemctl start cap-fail.service > /dev/null 2>&1; sleep 1; row failed cap-fail.service
chk systemctl start cap-loop.service; sleep 1; row restarting cap-loop.service
chk systemctl start --no-block cap-work.service; sleep 1; row job-work cap-work.service
systemctl start cap-jobfail.service > /dev/null 2>&1; sleep 1; row job-failed cap-jobfail.service
chk systemctl start cap-cal.timer; sleep 1; row timer cap-cal.timer
chk systemctl start cap.socket; sleep 0.5; row socket cap.socket
row not-found cap-nothere.service
systemctl stop cap-run.service cap-loop.service cap-work.service > /dev/null 2>&1; systemctl reset-failed > /dev/null 2>&1

# ---- q1-q7: a held start and its socket (J-r20's questions; the hold is now hold.sh's) -------------------------------
chk hold_units persistent "$OWN" cap.service
client 1 7731; sleep 1
out "q1-held-start-with-a-connection $(st cap.service)"; row wait cap.service
systemctl stop cap.service; sleep 0.5
out "q2-stop-of-the-waiting-start $(st cap.service)"
rm -f /run/cap-client-1; sleep 0.5
systemctl stop cap.service; sleep 0.5
out "q3-stop-after-the-client-closed $(st cap.service)"
systemctl stop cap.service cap.socket; sleep 0.5
chk systemctl start cap.socket; sleep 1
out "q4-socket-stop-then-start-the-backlog $(st cap.service)"
systemctl stop cap.service cap.socket; systemctl reset-failed cap.service cap.socket > /dev/null 2>&1; chk systemctl start cap.socket
client 2 7731; sleep 0.5
for _ in 1 2 3 4 5 6; do systemctl stop cap.service; sleep 0.3; done; sleep 0.5
out "q5-six-stops-in-ten-seconds service=$(st cap.service) result=$(systemctl show -p Result --value cap.service) socket=$(st cap.socket)"
rm -f /run/cap-client-2
systemctl stop cap.service cap.socket > /dev/null 2>&1; systemctl reset-failed cap.service cap.socket > /dev/null 2>&1; chk systemctl start cap.socket
client 3 7731; sleep 0.5
out "q7a-waiting-before-the-lift $(st cap.service)"
chk unhold_units "$OWN" cap.service
for _ in $(seq 1 30); do [ -e /run/cap-served-3 ] && break; sleep 0.5; done
out "q7-the-lift-serves-the-queue $([ -e /run/cap-served-3 ] && echo served || echo not-served)"
out "q7b-after-the-lift $(st cap.service)"
chk hold_units persistent "$OWN" cap-job.service
chk systemctl start cap-job.timer; sleep 2
out "q6-a-held-job-its-timer-elapsed $(st cap-job.service)"
systemctl stop cap-job.service; sleep 2
out "q6b-the-job-after-its-stop $(st cap-job.service) timer=$(st cap-job.timer)"
reset_units cap.service cap.socket cap-job.service cap-job.timer

# ---- q8: the lift after a long wait, in the worst order (the drop-in gone and a reload, the flag still there) -------
chk systemctl start cap-gw.socket
chk hold_units persistent "$OWN" cap-gw.service
t0=$(date +%s); client 8 7732
sleep 100
rm -f "$HOLD_DROPINS_ETC/cap-gw.service.d/$HOLD_CONF"; chk systemctl daemon-reload; sleep 2
out "q8-dropin-gone-flag-kept state=$(st cap-gw.service) result=$(systemctl show -p Result --value cap-gw.service) nrestarts=$(nres cap-gw.service) timedout=$(timedout cap-gw.service "$t0")"
rm -f "$HOLD_PERSIST/cap-gw.service"; sleep 10
out "q8b-after-the-flag state=$(st cap-gw.service) nrestarts=$(nres cap-gw.service) served=$(served 8)"
reset_units cap-gw.service cap-gw.socket

# ---- q9: the lift exactly as release does it (thirteen units, then its second reload), five long waits, a control ---
q9() { # <id> <wait s>
  local id=$1 w=$2 t0 tl sp seq lat=-
  systemctl stop cap-gw20.service > /dev/null 2>&1; systemctl reset-failed cap-gw20.service > /dev/null 2>&1
  chk systemctl start cap-gw20.socket
  # shellcheck disable=SC2086
  chk hold_units persistent "$OWN" cap-gw20.service $Z
  t0=$(date +%s); client "9$id" 7733
  sleep "$w"
  tl=$(date +%s.%N)
  ( prev=; e=$(( $(date +%s%N) + 10000000000 ))
    while [ "$(date +%s%N)" -lt "$e" ]; do
      cur=$(st cap-gw20.service); [ "$cur" = "$prev" ] || { echo "$cur:$(word cap-gw20.service)"; prev=$cur; }; sleep 0.1
    done ) > /run/cap-seq &
  sp=$!
  # shellcheck disable=SC2086
  unhold_units "$OWN" cap-gw20.service $Z > /dev/null 2>&1; systemctl daemon-reload
  wait "$sp"
  seq=$(paste -sd, /run/cap-seq)
  [ ! -e "/run/cap-served-9$id" ] || lat=$(python3 -c 'import sys; print("%.1f" % (float(open(sys.argv[1]).read()) - float(sys.argv[2])))' "/run/cap-served-9$id" "$tl")
  out "q9-$id waited=$w seq=$seq result=$(systemctl show -p Result --value cap-gw20.service) nrestarts=$(nres cap-gw20.service) timedout=$(timedout cap-gw20.service "$t0") served=$(served "9$id") latency=$lat"
  rm -f "/run/cap-client-9$id"
}
for k in 1 2 3 4 5; do q9 "$k" 25; done
q9 control 5
# shellcheck disable=SC2086
reset_units cap-gw20.service cap-gw20.socket $Z

# ---- q10: a boot-like start with ordering (four held units of one owner) --------------------------------------------
B4="cap-sq.service cap-wk.service cap-bank.service cap-bk.service"
boot_like() { # <client id>
  # shellcheck disable=SC2086
  chk hold_units persistent "$OWN" $B4
  : > /run/cap-order
  chk systemctl start --no-block cap-boot.target
  sleep 1; client "10$1" 7734; sleep 2
}
jobs_line() { systemctl list-jobs --no-legend 2> /dev/null | awk '{print $2 ":" $3 ":" $4}' | paste -sd' ' -; }
boot_like a
for u in $B4; do
  out "q10a-${u%.service} state=$(st "$u") word=$(word "$u") job=$(systemctl list-jobs --no-legend 2> /dev/null | awk -v u="$u" '$2 == u {print $3 ":" $4; f = 1; exit} END {if (!f) print "none"}')"
done
for u in $B4; do [ "$(word "$u")" != wait-mine ] || [ "$(systemctl show -p Type --value "$u")" != oneshot ] || systemctl stop "$u" > /dev/null 2>&1; done
out "q10b-jobs $(jobs_line)"
systemctl stop cap-bk.service > /dev/null 2>&1
out "q10c-stop-idle-job jobs=$(jobs_line)"
# shellcheck disable=SC2086
reset_units $B4 cap-boot.target cap-sq.socket cap-bank-mcp.socket cap-bank-admin.socket; sleep 1
boot_like d
# shellcheck disable=SC2086
unhold_units "$OWN" $B4 > /dev/null 2>&1; systemctl daemon-reload; sleep 10
out "q10d-after-the-lift bk_ran=$(grep -q ' cap-bk$' /run/cap-order && echo yes || echo no) order=$(awk '{print $2}' /run/cap-order | paste -sd, -)"
# shellcheck disable=SC2086
reset_units $B4 cap-boot.target cap-sq.socket cap-bank-mcp.socket cap-bank-admin.socket

# ---- q11: Requires= both ways --------------------------------------------------------------------------------------
chk systemctl start cap-sq.socket cap-sq.service; sleep 1
systemctl stop cap-sq.socket; sleep 1
out "q11a-socket-stop service=$(st cap-sq.service)"
systemctl stop cap-sq.service cap-sq.socket > /dev/null 2>&1; chk systemctl start cap-sq.service; sleep 1
out "q11b-service-start socket=$(st cap-sq.socket)"
reset_units cap-sq.service cap-sq.socket

# ---- q12: the Bank's two sockets, and release's left-Square branch --------------------------------------------------
out "q12a-triggers mcp=$(systemctl show -p Triggers --value cap-bank-mcp.socket | tr ' ' ',') admin=$(systemctl show -p Triggers --value cap-bank-admin.socket | tr ' ' ',') by=$(systemctl show -p TriggeredBy --value cap-bank.service | tr ' ' ',')"
chk hold_units persistent "restore cap" cap-sq.service
chk hold_units persistent "$OWN" cap-bank.service
chk systemctl start cap-bank-mcp.socket cap-bank-admin.socket
client 12 7735; sleep 1
out "q12b-waiting word=$(word cap-bank.service)"
systemctl stop cap-bank.service > /dev/null 2>&1; sleep 1
out "q12c-after-stop word=$(word cap-bank.service)"
systemctl stop cap-bank-admin.socket cap-bank.service > /dev/null 2>&1; sleep 1
out "q12d-after-socket-stop word=$(word cap-bank.service) mcp=$(st cap-bank-mcp.socket)"
unhold_units "$OWN" cap-bank.service > /dev/null 2>&1; systemctl daemon-reload; sleep 5
out "q12e-after-the-lift bank=$(st cap-bank.service)"
reset_units cap-bank.service cap-bank-mcp.socket cap-bank-admin.socket cap-sq.service

# ---- q13: the end line (a complete capture, or none) ----------------------------------------------------------------
echo "end $N $(sha256sum < /cap/systemd-capture.sh | cut -d' ' -f1) $(sha256sum < /cap/hold.sh | cut -d' ' -f1)"
exit 0
