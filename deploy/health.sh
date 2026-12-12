# Sourced by the deploy scripts: a bounded check that services are really up, not just that a command finished.
#   healthy <seconds> <unit>... -- <port>...
# Within <seconds>, every port's /healthz answers (each try at most 5 s) and every unit is active; then, 5 s later, all
# still answer (tried up to 3 times, 2 s apart: one slow answer under load isn't a failure) and no unit has restarted or
# changed its main process (a crash loop behind a listening socket fails).
# Prints what failed to stderr and returns 1; 2 when a unit's state, restarts or main PID couldn't be read (said; never
# taken as unhealthy: J-r20 item 7, J-r21 item 5); never waits longer than <seconds> + 9 s + 4 tries of the ports
# (each try at most 5 s a port).
_health_probe() { # 0 all answer and every unit is active; 1 not (yet); 2 a unit's state couldn't be read
  local p u rc
  for p in "${_h_ports[@]}"; do curl --noproxy '*' -fsS --max-time 5 -o /dev/null "http://127.0.0.1:$p/healthz" 2>/dev/null || return 1; done
  # (J-r21 item 5, QC-j1-r21-o3 = 7: is-active's own exits: 3 not active, 4 no such unit; any other is a read that failed)
  for u in "${_h_units[@]}"; do
    systemctl is-active --quiet "$u"; rc=$?
    case "$rc" in 0) ;; 3|4) return 1 ;; *) echo "couldn't read $u's state (systemctl is-active exited $rc)" >&2; return 2 ;; esac
  done
}
_health_report() {
  local p u
  for u in "${_h_units[@]}"; do echo "  $u: $(systemctl is-active "$u" 2>/dev/null || true), restarts $(systemctl show -p NRestarts --value "$u" 2>/dev/null)" >&2; done
  for p in "${_h_ports[@]}"; do echo "  port $p: $(curl --noproxy '*' -s --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$p/healthz" 2>/dev/null || echo none)" >&2; done
}
_h_ident() { # <unit>: QC-j1-r19-15: its restarts and main PID, read in a checked assignment, the PID named (not 0)
  local out k v n= p=
  out=$(systemctl show -p NRestarts -p MainPID "$1") || { echo "couldn't read $1's restarts and main PID" >&2; return 2; }   # (J-r20 item 7: 2, a read; 1, unhealthy)
  while IFS='=' read -r k v; do case "$k" in NRestarts) n=$v ;; MainPID) p=$v ;; esac; done <<< "$out"
  [[ "$n" =~ ^[0-9]+$ ]] && [[ "$p" =~ ^[1-9][0-9]*$ ]] || { echo "$1 has no main process to check (restarts '$n', main PID '$p')" >&2; return 1; }
  printf '%s %s\n' "$n" "$p"
}
healthy() {
  local wait=$1; shift
  _h_units=(); _h_ports=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do _h_units+=("$1"); shift; done
  [ "${1:-}" = -- ] && shift
  _h_ports=("$@")
  local deadline=$(( $(date +%s) + wait )) u before=() i=0 rc
  while :; do
    _health_probe; rc=$?
    [ "$rc" != 0 ] || break
    [ "$rc" != 2 ] || return 2   # (J-r21 item 5: a read that failed, passed through from the loop)
    if [ "$(date +%s)" -ge "$deadline" ]; then echo "not healthy within ${wait} s:" >&2; _health_report; return 1; fi
    sleep 1
  done
  local id
  for u in "${_h_units[@]}"; do id=$(_h_ident "$u") || return $?; before+=("$id"); done
  sleep 5
  # (one slow answer under load, such as an event-loop block in the Bank, is not a stop: three tries, 2 s apart, before
  # "stopped answering"; a unit that restarted meanwhile still fails below)
  local t
  for t in 1 2 3; do
    _health_probe; rc=$?
    [ "$rc" != 2 ] || return 2
    [ "$rc" != 0 ] || break
    [ "$t" = 3 ] || sleep 2
  done
  if [ "$rc" != 0 ]; then echo "came up, then stopped answering:" >&2; _health_report; return 1; fi
  for u in "${_h_units[@]}"; do
    id=$(_h_ident "$u") || return $?
    [ "$id" = "${before[$i]}" ] || { echo "$u restarted while being checked" >&2; _health_report; return 1; }
    i=$((i + 1))
  done
}
