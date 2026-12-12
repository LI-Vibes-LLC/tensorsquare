# Sourced by the deploy harnesses (promote-harness.sh, restore-harness.sh): systemd as a model with state. Its states are
# deploy/hold.sh's own UNIT_TABLE (J consult 5, M7: the stand-in answers only with a row of that table); its
# transitions are the TRANSITIONS table below (J-r20 item 2): every start, stop, lift and timer firing the model makes
# is a row of it, and transitions_check compares both tables with a capture from a real systemd
# (deploy/test/systemd-capture.sh; the fixture deploy/test/systemd-capture.fixture).
#   systemd_model <world folder> <hold.sh>   writes <world>/bin/systemctl, <world>/unit-table, <world>/transitions
# The world keeps: units and sockets (what is loaded: services; sockets and timers), oneshot (the jobs), masked, and one
# state per unit in ust/<unit>: running, idle, wait (a start waiting in a hold), failed, autorestart (a crash loop),
# work (a job at work), retry (a start the lift timed out: Restart=on-failure starts it again two calls later) or
# waitpid (a waiting start with a live main PID: no row has that, refused). Each state answers
# with its word's first row (wait: wait-mine's; failed on a job: job-failed's; autorestart: restarting's; work:
# job-work's); a unit in job-running answers work to the one combined state read (a show of ActiveState), then idle.
# hold/run and hold/persist hold the flags, dropins/etc and dropins/run the drop-ins; long-wait the units whose waiting
# start is older than their own start timeout (J-r21 item 2); lift-timeout each start the lift timed out. queued/<service> counts the
# connections queued on its socket (a lasting backlog: only a start that runs serves it; a socket stop drops it).
# triggers: "<socket> <service>..." lines, what a socket starts (J-r21 item 4: the Bank's two sockets, as install.sh's
# drop-in has them); a socket with none starts the service of its own name. queued-on/<service>: the one socket its
# queued connections wait on (none: any socket that starts it).
# fire-after-stop: "<stopped unit> <job>" lines, a timer that elapses once right after that stop. crash-on: releases
# whose services crash-loop when started (or when the lift lets their start run); crash-units, when there, limits that
# to the services it lists (J-r21 item 4). Every call is counted through <world>/bin/.tick and logged in
# <world>/systemctl.log; a start the model makes on its own is logged with its cause in brackets. jobs: units with a start
# queued behind a held one (order: After=), one a line: list-jobs answers them; a stop cancels one (cancel); the lift
# runs each whose unit isn't held. From the owner's capture (deploy/test/systemd-capture.fixture): a socket isn't
# started while its service is busy (q4, start socket busy: refused); a held job's stop leaves it failed (q6b); the
# lift's reload times a long wait out once its drop-in is gone, flag or no flag (q8). Requires= (q11) and the socket's
# trigger limit (q5) are rows the scripts never exercise (no socket is stopped without its service, and nothing is
# stopped six times), kept for the comparison.
TRANSITIONS_TABLE=$(cat <<'T'
event   kind     cond       to           queue
start   service  held       wait         keep
start   service  crash      autorestart  keep
start   service  free       running      consume
start   job      held       wait         -
start   job      lock-busy  failed       -
start   job      free       idle         -
start   socket   busy       refused      -
start   socket   -          running      -
start   timer    -          running      -
stop    service  failed     failed       keep
stop    service  queued     restart      keep
stop    service  -          idle         keep
stop    job      failed     failed       -
stop    job      waiting    failed       -
stop    job      -          idle         -
stop    socket   -          idle         drop
stop    timer    -          idle         -
lift    service  crash      autorestart  keep
lift    service  waiting    running      consume
lift    job      waiting    idle         -
timeout service  long       retry        keep
restart service  -          running      consume
elapse  job      -          restart      -
order   any      after-held queued       -
cancel  any      queued     idle         -
requires service socket     both         -
limit   socket   triggers   failed       drop
T
)
systemd_model() {
  local M=$1 HS=$2
  mkdir -p "$M/bin" "$M/ust" "$M/queued"
  awk '/^UNIT_TABLE=\$\(cat <</ { f = 1; next } /^T$/ { f = 0 } f' "$HS" > "$M/unit-table"
  [ -s "$M/unit-table" ] || { echo "systemd_model: no UNIT_TABLE in $HS" >&2; return 1; }
  [ -s "$M/transitions" ] || printf '%s\n' "$TRANSITIONS_TABLE" > "$M/transitions"
  for f in units sockets oneshot masked; do [ -e "$M/$f" ] || : > "$M/$f"; done
  cat > "$M/bin/systemctl" <<SH
#!/bin/bash
M="$M"
for a; do last=\$a; done
case "\$1" in list-units|list-jobs|show|is-active|is-enabled) "\$M/bin/.tick" read "systemctl \$1 \$last" || exit 1 ;; *) "\$M/bin/.tick" write "systemctl \$1" || exit 1 ;; esac
echo "systemctl \$*" >> "\$M/systemctl.log"
has() { local t=; [ -f "\$M/\$2" ] || return 1; IFS= read -rd '' t < "\$M/\$2"; [[ \$'\n'"\$t" == *\$'\n'"\$1"\$'\n'* ]]; }
loaded() { has "\$1" units || has "\$1" sockets; }
held() { [ -e "\$M/hold/run/\$1" ] || [ -e "\$M/hold/persist/\$1" ]; }
ust() { local s=idle; if has "\$1" job-running; then s=work; elif [ -f "\$M/ust/\$1" ]; then read -r s < "\$M/ust/\$1"; fi; echo "\$s"; }
set_ust() { echo "\$2" > "\$M/ust/\$1"; }
kind() { case "\$1" in *.socket) echo socket ;; *.timer) echo timer ;; *) if has "\$1" oneshot; then echo job; else echo service; fi ;; esac; }
trig() { local l; if [ -f "\$M/triggers" ] && l=\$(grep -m1 "^\$1 " "\$M/triggers"); then echo "\${l#* }"; else echo "\${1%.socket}.service"; fi; }
qn() { local q=0; [ ! -f "\$M/queued/\$1" ] || read -r q < "\$M/queued/\$1"; echo "\${q:-0}"; }
tr_row() { # <event> <kind> <cond>: "<to> <queue>" from the first TRANSITIONS row that matches ("-": any condition)
  awk -v e="\$1" -v k="\$2" -v c="\$3" 'NR > 1 && \$1 == e && \$2 == k && (\$3 == c || \$3 == "-") { print \$4, \$5; exit }' "\$M/transitions"
}
apply_q() { case "\$2" in consume|drop) [ ! -f "\$M/queued/\$1" ] || echo 0 > "\$M/queued/\$1" ;; esac; }
crashes() { grep -qx "\$(basename "\$(/bin/readlink -f "\$M/base/src" 2> /dev/null)")" "\$M/crash-on" 2> /dev/null && { [ ! -f "\$M/crash-units" ] || has "\$1" crash-units; }; }
start1() { # <unit> [cause]: one start, as its TRANSITIONS row says; 1 when a job's start fails
  local u=\$1 k c h l to q
  loaded "\$u" || return 0
  k=\$(kind "\$u"); c=free
  if held "\$u"; then c=held
  elif [ "\$k" = socket ]; then [ "\$(ust "\$u")" = running ] || { local s9; for s9 in \$(trig "\$u"); do case "\$(ust "\$s9")" in wait|running|work|retry|retry1|waitpid) c=busy ;; esac; done; }
  elif [ "\$k" = job ]; then case "\$u" in tensorsquare-offsite@*) h=\${u#*@}; h=\${h%.service}; l="\$M/base/offsite/\$h/.run.lock"; [ -e "\$l" ] && ! /usr/bin/flock -n "\$l" true && c=lock-busy ;; esac
  elif [ "\$k" = service ] && crashes "\$u"; then c=crash; fi
  read -r to q <<< "\$(tr_row start "\$k" "\$c")"
  [ -n "\$to" ] || return 0
  [ "\$to" != refused ] || { echo "(\$u: refused: its service is busy)" >> "\$M/systemctl.log"; return 1; }
  [ "\$to" != wait ] || echo "\$u" >> "\$M/held-starts"
  set_ust "\$u" "\$to"; apply_q "\$u" "\$q"
  [ "\$k:\$to" != job:idle ] || echo "\$u" >> "\$M/job-ran"
  [ "\$to" != failed ] || [ "\$k" != job ] || { echo "\$u" >> "\$M/job-start-failed"; return 1; }
  return 0
}
stop1() { # <unit>: one stop, as its TRANSITIONS row says (a restart is the start its socket or timer makes at once)
  local u=\$1 k c to q s ct
  k=\$(kind "\$u"); c=-
  # (a stop cancels a start queued behind a held one: the capture's q10c)
  if [ -f "\$M/jobs" ] && grep -qxF "\$u" "\$M/jobs"; then read -r ct _ <<< "\$(tr_row cancel any queued)"
    if [ -n "\$ct" ]; then { grep -vxF "\$u" "\$M/jobs" || true; } > "\$M/jobs.t"; /bin/mv "\$M/jobs.t" "\$M/jobs"; echo "(\$u: its queued start cancelled)" >> "\$M/systemctl.log"; fi
  fi
  [ "\$(ust "\$u")" != failed ] || c=failed
  [ "\$c" != - ] || [ "\$k" != job ] || [ "\$(ust "\$u")" != wait ] || c=waiting
  [ "\$c" != - ] || [ "\$k" != service ] || [ "\$(qn "\$u")" = 0 ] || c=queued
  read -r to q <<< "\$(tr_row stop "\$k" "\$c")"
  [ -n "\$to" ] || return 0
  # (a socket's stop drops the queue waiting on it: of each service it starts whose connections wait on this socket)
  if [ "\$k" = socket ]; then local qo; for s in \$(trig "\$u"); do qo=; [ ! -f "\$M/queued-on/\$s" ] || read -r qo < "\$M/queued-on/\$s"; [ -z "\$qo" ] || [ "\$qo" = "\$u" ] || continue; apply_q "\$s" "\$q"; done; fi
  if [ "\$to" = restart ]; then set_ust "\$u" idle; echo "systemctl start \$u (a queued connection)" >> "\$M/systemctl.log"; start1 "\$u" || true
  else set_ust "\$u" "\$to"; apply_q "\$u" "\$q"; fi
  # A timer that elapses right after this stop (fire-after-stop), once.
  if [ -f "\$M/fire-after-stop" ] && grep -q "^\$u " "\$M/fire-after-stop"; then
    local t r; for t in \$(awk -v u="\$u" '\$1 == u {print \$2}' "\$M/fire-after-stop"); do
      read -r r _ <<< "\$(tr_row elapse "\$(kind "\$t")" -)"; [ "\$r" = restart ] || continue
      echo "systemctl start \$t (a timer fired)" >> "\$M/systemctl.log"; start1 "\$t" || true; done
    { grep -v "^\$u " "\$M/fire-after-stop" || true; } > "\$M/fire-after-stop.t"; /bin/mv "\$M/fire-after-stop.t" "\$M/fire-after-stop"
  fi
}
dropin() { [ -e "\$M/dropins/etc/\$1.d/zz-tensorsquare-hold.conf" ] || [ -e "\$M/dropins/run/\$1.d/zz-tensorsquare-hold.conf" ]; }
lift1() { # <unit>: its waiting start runs (TRANSITIONS lift: a service of a release that crashes crash-loops), logged
  local to q c=waiting; [ "\$(kind "\$1")" != service ] || ! crashes "\$1" || c=crash
  read -r to q <<< "\$(tr_row lift "\$(kind "\$1")" "\$c")"; [ -n "\$to" ] || return 0
  echo "systemctl start \$1 (its waiting start ran at the lift)" >> "\$M/systemctl.log"
  set_ust "\$1" "\$to"; apply_q "\$1" "\$q"; [ "\$(kind "\$1"):\$to" != job:idle ] || echo "\$1" >> "\$M/job-ran"
}
restart1() { # <unit>: Restart=on-failure's start after a start the lift timed out (TRANSITIONS restart)
  local to q; read -r to q <<< "\$(tr_row restart "\$(kind "\$1")" -)"; [ -n "\$to" ] || return 0
  echo "systemctl start \$1 (restarted after its start timed out)" >> "\$M/systemctl.log"; set_ust "\$1" "\$to"; apply_q "\$1" "\$q"
}
row() { # <unit>: the table row its state answers with
  local w; w=\$(ust "\$1")
  case "\$w" in wait|waitpid) w=wait-mine ;; autorestart|retry|retry1) w=restarting ;; work) w=job-work ;; failed) ! has "\$1" oneshot || w=job-failed ;; esac
  local r; while IFS= read -r r; do [ "\${r%% *}" != "\$w" ] || { printf '%s\n' "\$r"; return; }; done < "\$M/unit-table"
}
# J-r21 item 2 (o1): the hold's ExecStartPre polls its flags every 0.5 s, so a start waiting with its drop-in still there
# and no flag left has run by the next call, before any reload (one whose drop-in went first is the reload's, below); a
# start the lift timed out reads restarting for one more call, then Restart=on-failure has started it again.
for _f in "\$M/ust/"*; do
  [ -e "\$_f" ] || continue; _u=\${_f##*/}; read -r _s < "\$_f"
  case "\$_s" in
    retry1) restart1 "\$_u" ;;
    retry) set_ust "\$_u" retry1 ;;
    wait) if ! held "\$_u" && dropin "\$_u"; then lift1 "\$_u"; fi ;;
  esac
done
case "\$1" in
  list-units) case "\$*" in *.socket*|*.timer*) cat "\$M/sockets" ;; *) cat "\$M/units" ;; esac ;;
  show)
    # (J-r22 item 1's row: another owner's hold_units started while a lift polls this unit: the drop-in still there, no
    # flag; the model waits up to 2 s for it, so a lift with no lock lets it land between its read and its removal)
    if [ -f "\$M/plant-at-poll" ] && read -r _pu _po < "\$M/plant-at-poll" && [ "\$last" = "\$_pu" ] && dropin "\$_pu" && ! held "\$_pu"; then
      rm -f "\$M/plant-at-poll"
      ( for _fd in /proc/\$BASHPID/fd/*; do _n=\${_fd##*/}; [ "\$_n" -gt 2 ] 2> /dev/null && [ "\$_n" -lt 255 ] && eval "exec \$_n>&-"; done
        . "\$M/deploy/hold.sh"; NOTICK=1 PATH="\$M/bin:\$PATH" hold_units persistent "\$_po" "\$_pu" > "\$M/plant.out" 2>&1; echo \$? > "\$M/plant.done" ) < /dev/null > /dev/null 2>&1 &
      for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -e "\$M/plant.done" ] && break; sleep 0.1; done
    fi
    case "\$*" in
      *Triggers*) case "\$last" in *.socket) trig "\$last" ;; esac ;;
      *DropInPaths*) for d in "\$M/dropins/etc" "\$M/dropins/run"; do [ ! -e "\$d/\$last.d/zz-tensorsquare-hold.conf" ] || printf '%s ' "\$d/\$last.d/zz-tensorsquare-hold.conf"; done; echo ;;
      *WorkingDirectory*|*Listen*) echo ;;
      *NRestarts*) echo 0; echo 123 ;;
      *)
        # Type, ActiveState, SubState, MainPID and LoadState from the unit's row, in systemd's own order (not the order
        # asked); a timer or socket has no Type or MainPID line; --value prints the one value asked.
        read -r w ty ac su pi ia fl <<< "\$(row "\$last")"
        ld=not-found; loaded "\$last" && ld=loaded; has "\$last" masked && ld=masked; has "\$last" badload && ld=bad-setting
        loaded "\$last" || { ac=inactive; su=dead; pi=0; }
        [ "\$su" != '*' ] || su=running
        t=; case "\$last" in *.service) if has "\$last" oneshot; then t=oneshot; else t=simple; fi ;; esac
        [ "\$pi" = 0 ] || pi=4242
        [ "\$(ust "\$last")" != waitpid ] || pi=4242
        out=
        case "\$*" in *Type*) [ -z "\$t" ] || out+="Type=\$t"\$'\n' ;; esac
        case "\$*" in *MainPID*) [ -z "\$t" ] || out+="MainPID=\$pi"\$'\n' ;; esac
        case "\$*" in *LoadState*) out+="LoadState=\$ld"\$'\n' ;; esac
        case "\$*" in *ActiveState*) out+="ActiveState=\$ac"\$'\n' ;; esac
        case "\$*" in *SubState*) out+="SubState=\$su"\$'\n' ;; esac
        case "\$*" in *ActiveState*) has "\$last" job-running && { grep -vxF "\$last" "\$M/job-running" > "\$M/job-running.t" || true; /bin/mv "\$M/job-running.t" "\$M/job-running"; } ;; esac
        case "\$*" in *--value*) printf '%s' "\$out" | sed 's/^[A-Za-z]*=//' ;; *) printf '%s' "\$out" ;; esac ;;
    esac ;;
  is-active) loaded "\$last" || { echo inactive; exit 4; }
    read -r w ty ac su pi ia fl <<< "\$(row "\$last")"; echo "\$ac"; exit "\$ia" ;;
  is-enabled) if has "\$last" masked; then echo masked; else echo enabled; fi ;;
  reset-failed) shift; for u; do case "\$u" in -*) ;; *) [ "\$(ust "\$u")" != failed ] || set_ust "\$u" idle ;; esac; done ;;
  daemon-reload) # the lift: a start waiting in a hold runs once no flag of its unit is left (logged as the start it is);
    # J-r21 item 2 (o1): one whose drop-in (its TimeoutStartSec=infinity) went before it ran, and that has waited past
    # its own start timeout (long-wait), times out at this reload instead (TRANSITIONS timeout; restart: Restart=)
    # (the capture's q8: the timeout comes with the reload, flag or no flag, so it is tested before the flag)
    for f in "\$M/ust/"*; do [ -e "\$f" ] || continue; u=\$(basename "\$f"); [ "\$(cat "\$f")" = wait ] || continue
      if ! dropin "\$u" && has "\$u" long-wait; then read -r to q <<< "\$(tr_row timeout "\$(kind "\$u")" long)"
        if [ -n "\$to" ]; then echo "(\$u: its start timed out at the lift)" >> "\$M/systemctl.log"; echo "\$u" >> "\$M/lift-timeout"; set_ust "\$u" "\$to"; apply_q "\$u" "\$q"; continue; fi
      fi
      held "\$u" && continue
      lift1 "\$u"; done
    # (the capture's q10a, q10d: a start queued behind a held one runs once nothing it waits on is held: at the lift)
    if [ -s "\$M/jobs" ]; then
      for u in \$(cat "\$M/jobs"); do held "\$u" && continue
        echo "systemctl start \$u (a queued start ran at the lift)" >> "\$M/systemctl.log"
        [ "\$(kind "\$u")" != job ] || echo "\$u" >> "\$M/job-ran"
        { grep -vxF "\$u" "\$M/jobs" || true; } > "\$M/jobs.t"; /bin/mv "\$M/jobs.t" "\$M/jobs"
      done
    fi ;;
  # (start-at-list-jobs: units a caller starts at that read, once: a start between the scan and the lift)
  list-jobs) if [ -f "\$M/start-at-list-jobs" ]; then for su in \$(cat "\$M/start-at-list-jobs"); do start1 "\$su" "a caller's first start"; done; rm -f "\$M/start-at-list-jobs"; fi
    n=0; [ ! -f "\$M/jobs" ] || while IFS= read -r ju; do [ -n "\$ju" ] || continue; n=\$((n + 1)); echo "\$n \$ju start waiting"; done < "\$M/jobs" ;;
  stop) shift; for u; do case "\$u" in -*) ;; *) stop1 "\$u" ;; esac; done
    [ ! -e "\$M/bump-on-stop" ] || /usr/bin/python3 -I -c 'import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.execute("INSERT OR IGNORE INTO schema_migrations VALUES (73, \"x\")"); d.commit()' "\$M/sq/qh/square.db" ;;
  start) shift; rc=0
    for u; do
      case "\$u" in -*) continue ;; esac
      ! held "\$u" || ! loaded "\$u" || sleep 2
      start1 "\$u" || rc=1
    done; exit \$rc ;;
esac
exit 0
SH
  chmod +x "$M/bin/systemctl"
}
# transitions_check <fixture> <transitions file> <unit-table file>: every captured row is a UNIT_TABLE row of its word,
# and every captured answer is what the TRANSITIONS rows say; prints one line per mismatch (none: they agree).
transitions_check() {
  local fx=$1 tf=$2 ut=$3 l n a w ty ac su pi ia ok r sf4= q9n=
  trow() { awk -v e="$1" -v k="$2" -v c="$3" 'NR > 1 && $1 == e && $2 == k && ($3 == c || $3 == "-") { print $4, $5; exit }' "$tf"; }
  trhas() { grep -qE "^$1 " "$tf"; }   # a TRANSITIONS row of that event (none yet: timeout, order, requires, triggers)
  while IFS= read -r l; do
    case "$l" in
      row\ *)
        read -r _ n a <<< "$l"
        declare -A kv=(); for r in $a; do kv[${r%%=*}]=${r#*=}; done
        case "$n" in timer|socket) w=running ;; wait) w=wait-mine ;; not-found) [ "${kv[active]}" = inactive ] || echo "row not-found: active ${kv[active]}"; continue ;; *) w=$n ;; esac
        ok=
        while read -r r ty ac su pi ia _; do
          [ "$r" = "$w" ] || continue
          case "$ty" in oneshot) [ "${kv[type]}" = oneshot ] || continue ;; simple) [ "${kv[type]}" != oneshot ] || continue ;; esac
          [ "$ac" = "${kv[active]}" ] && { [ "$su" = '*' ] || [ "$su" = "${kv[sub]}" ]; } && [ "$pi" = "${kv[pid]}" ] && [ "$ia" = "${kv[isactive]}" ] && ok=1
        done < "$ut"
        [ -n "$ok" ] || echo "row $n: no UNIT_TABLE row of $w answers ${a}" ;;
      q1-*) [ "${l#* }" = activating/start-pre ] && [ "$(trow start service held)" = "wait keep" ] || echo "q1: captured ${l#* }; TRANSITIONS: start service held -> $(trow start service held)" ;;
      q2-*|q3-*) case "${l#* }" in
          activating/start-pre) [ "$(trow stop service queued)" = "restart keep" ] || echo "${l%% *}: captured a restart; TRANSITIONS: stop service queued -> $(trow stop service queued)" ;;
          inactive/dead) [ "$(trow stop service queued | cut -d' ' -f1)" = idle ] || echo "${l%% *}: captured no restart; TRANSITIONS: stop service queued -> $(trow stop service queued)" ;;
          *) echo "${l%% *}: captured ${l#* }, which no TRANSITIONS row gives" ;;
        esac ;;
      # (q4's setup: a socket isn't started while its service waits, systemd's socket_start refusing: deterministic, so
      # that refusal is q4's measured answer)
      "setup-failed systemctl start cap.socket") sf4=1 ;;
      q4-*) if [ -n "${sf4:-}" ]; then [ "$(trow start socket busy | cut -d' ' -f1)" = refused ] || echo "q4: captured the socket's start refused while its service waits; TRANSITIONS: start socket busy -> $(trow start socket busy)"
            else case "${l#* }" in
              inactive/dead) [ "$(trow stop socket - | cut -d' ' -f2)" = drop ] || echo "q4: captured the backlog dropped; TRANSITIONS: stop socket -> $(trow stop socket -)" ;;
              *) [ "$(trow stop socket - | cut -d' ' -f2)" != drop ] || echo "q4: captured ${l#* } after a socket stop and start; TRANSITIONS drops the backlog" ;;
            esac; fi ;;
      q5-*) case "$l" in
          *service=failed/*) trhas limit || echo "q5: captured ${l#* } after six stops; TRANSITIONS has no limit" ;;
          *) ! trhas limit || echo "q5: captured ${l#* }: no limit; TRANSITIONS has one" ;;
        esac ;;
      q6-*) [ "${l#* }" = activating/start-pre ] && [ "$(trow elapse job - | cut -d' ' -f1)" = restart ] && [ "$(trow start job held | cut -d' ' -f1)" = wait ] || echo "q6: captured ${l#* }; TRANSITIONS: elapse job -> $(trow elapse job -), start job held -> $(trow start job held)" ;;
      q6b-*) case "$l" in
          *" inactive/dead "*|*" inactive/dead") [ "$(trow stop job waiting | cut -d' ' -f1)" = idle ] || echo "q6b: captured idle after a held job's stop; TRANSITIONS: stop job waiting -> $(trow stop job waiting)" ;;
          *" failed/failed "*|*" failed/failed") [ "$(trow stop job waiting | cut -d' ' -f1)" = failed ] || echo "q6b: captured failed after a held job's stop; TRANSITIONS: stop job waiting -> $(trow stop job waiting)" ;;
          *) echo "q6b: captured ${l#* }, which no TRANSITIONS row gives" ;;
        esac ;;
      q7-*) [ "${l#* }" = served ] && [ "$(trow lift service waiting)" = "running consume" ] || echo "q7: captured ${l#* }; TRANSITIONS: lift service waiting -> $(trow lift service waiting)" ;;
      q7b-*) [ "${l#* }" = active/running ] || echo "q7b: captured ${l#* } after the lift; the model runs it" ;;
      q10b-*)
        for r in cap-wk cap-bank cap-bk; do
          case " ${l#* } " in *" $r.service:start:waiting "*) trhas order || echo "q10b: captured $r's start queued; TRANSITIONS has no order" ;; *) ! trhas order || echo "q10b: captured no queued start of $r; TRANSITIONS queues it (After=)" ;; esac
        done ;;
      q10c-*) case " ${l#*jobs=} " in
          *" cap-bk.service:"*) ! trhas cancel || echo "q10c: captured the queued start kept after its stop; TRANSITIONS cancels it" ;;
          *) trhas cancel || echo "q10c: captured the queued start cancelled by its stop; TRANSITIONS has no cancel" ;;
        esac ;;
      # (q8 against the model's timeout; q9 strict; q10a with the job queue; q12c-e against the model's
      # own replay of the Bank's two sockets, its queue kept on the other)
      q8-*|q8b-*|q9-*|q10a-*|q10d-*|q11?-*|q12?-*)
        declare -A qv=(); for r in ${l#* }; do qv[${r%%=*}]=${r#*=}; done
        case "$l" in
          q8-*) case "${qv[timedout]:-}" in
              yes) { trhas timeout && case "${qv[state]:-}" in activating/auto-restart|failed/*) true ;; *) false ;; esac; } || echo "q8: captured timedout=yes state=${qv[state]:-}; TRANSITIONS: timeout service long -> $(trow timeout service long)" ;;
              *) ! trhas timeout || echo "q8: captured no timeout (state=${qv[state]:-}); TRANSITIONS times a long wait out once its drop-in is gone" ;;
            esac ;;
          q8b-*) [ "${qv[state]:-}" = active/running ] && [ "${qv[served]:-}" = yes ] && [ "$(trow lift service waiting)" = "running consume" ] || echo "q8b: captured state=${qv[state]:-} served=${qv[served]:-}; TRANSITIONS: lift service waiting -> $(trow lift service waiting)" ;;
          q9-*) case ",${qv[seq]:-}," in *:rc=*) echo "${l%% *}: hold.sh's unit_state had no word for a state the lift passed through (${qv[seq]:-})" ;; esac
                [ "${qv[timedout]:-}" = no ] || echo "${l%% *}: captured timedout=${qv[timedout]:-}: the lift timed a waiting start out"
                [ "${qv[result]:-}" = success ] || echo "${l%% *}: captured result=${qv[result]:-}"
                [ "${qv[served]:-}" = yes ] || echo "${l%% *}: captured the queued client not served"
                if [ -z "${q9n:-}" ]; then q9n=${qv[nrestarts]:-}; elif [ "${qv[nrestarts]:-}" != "$q9n" ]; then echo "${l%% *}: nrestarts rose ($q9n, then ${qv[nrestarts]:-})"; fi ;;
          q10a-*) case "${qv[word]:-}" in
              wait-mine) ;;
              idle) case "${qv[job]:-}" in start:waiting) trhas order || echo "${l%% *}: captured an idle unit with its start queued; TRANSITIONS has no job queue (After=)" ;; *) echo "${l%% *}: captured idle with job=${qv[job]:-}" ;; esac ;;
              *) echo "${l%% *}: captured ${qv[state]:-} word=${qv[word]:-} job=${qv[job]:-}, which no TRANSITIONS row gives" ;;
            esac ;;
          q10d-*) [ "${qv[bk_ran]:-}" = yes ] || echo "q10d: captured the Bank backup's start lost across the lift (order=${qv[order]:-})" ;;
          q11a-*) case "${qv[service]:-}" in inactive/*) trhas requires || echo "q11a: captured the service stopped with its socket; TRANSITIONS has no Requires=" ;; *) ! trhas requires || echo "q11a: captured ${qv[service]:-}; TRANSITIONS stops it (Requires=)" ;; esac ;;
          q11b-*) case "${qv[socket]:-}" in active/*) trhas requires || echo "q11b: captured the socket started with its service; TRANSITIONS has no Requires=" ;; *) ! trhas requires || echo "q11b: captured ${qv[socket]:-}; TRANSITIONS starts it (Requires=)" ;; esac ;;
          q12a-*) case "${qv[mcp]:-},${qv[admin]:-}" in *cap-bank.service*,*cap-bank.service*) ;; *) echo "q12a: the Bank's two sockets don't both trigger it (${l#* })" ;; esac ;;
          q12b-*) [ "${qv[word]:-}" = wait-mine ] || echo "q12b: captured word=${qv[word]:-} for the Bank's held start" ;;
          q12c-*) [ "${qv[word]:-}" = wait-mine ] && [ "$(trow stop service queued)" = "restart keep" ] || echo "q12c: captured word=${qv[word]:-} after the stop of the Bank's waiting start; TRANSITIONS: stop service queued -> $(trow stop service queued)" ;;
          q12d-*) case "${qv[mcp]:-}" in active/*) [ "${qv[word]:-}" = wait-mine ] || echo "q12d: captured word=${qv[word]:-}; the model's other socket keeps its queue, which starts the Bank again into the hold" ;; *) echo "q12d: captured mcp=${qv[mcp]:-}; the model's Triggers keep the Bank's other socket listening" ;; esac ;;
          q12e-*) case "${qv[bank]:-}" in active/*) ;; *) echo "q12e: captured bank=${qv[bank]:-}; the model starts it at the lift through its other socket's queue" ;; esac ;;
        esac
        unset qv ;;
    esac
  done < "$fx"
}
# capture_check <fixture> <systemd-capture.sh> <captured hold.sh> (J-r21 item 1, q13): the fixture is one complete
# capture by this tree's script and the hold.sh it ran with (kept verbatim beside it, deploy/test/systemd-capture.hold.sh):
# every CAPTURE_EXPECT line exactly once, nothing unknown, no setup-failed line, not-found's is-active 4, and the end line
# last, with the count and both digests. One line per fault (none: complete).
CAPTURE_EXPECT="row:running row:idle row:failed row:restarting row:job-work row:job-failed row:timer row:socket
row:not-found row:wait q1-held-start-with-a-connection q2-stop-of-the-waiting-start q3-stop-after-the-client-closed
q4-socket-stop-then-start-the-backlog q5-six-stops-in-ten-seconds q6-a-held-job-its-timer-elapsed
q6b-the-job-after-its-stop q7a-waiting-before-the-lift q7-the-lift-serves-the-queue q7b-after-the-lift
q8-dropin-gone-flag-kept q8b-after-the-flag q9-1 q9-2 q9-3 q9-4 q9-5 q9-control q10a-cap-sq q10a-cap-wk q10a-cap-bank
q10a-cap-bk q10b-jobs q10c-stop-idle-job q10d-after-the-lift q11a-socket-stop q11b-service-start q12a-triggers
q12b-waiting q12c-after-stop q12d-after-socket-stop q12e-after-the-lift"
capture_check() {
  local fx=$1 cs=$2 hs=$3 l k n=0 e= c= d1= d2= x pf4=
  local -A known=() seen=()
  for k in $CAPTURE_EXPECT; do known[$k]=1; done
  while IFS= read -r l || [ -n "$l" ]; do
    case "$l" in '#'*|'') continue ;; end\ *) [ -z "$e" ] || echo "a second end line"; e=$l; continue ;; esac
    [ -z "$e" ] || echo "a line after the end line: ${l%% *}"
    case "$l" in
      # (q4's setup: a socket isn't started while its service waits, a deterministic refusal (systemd's socket_start): the
      # one setup-failed line taken, as q4's measured answer, when q4's line follows it)
      "setup-failed systemctl start cap.socket") if [ -z "$pf4" ]; then pf4=1; continue; fi; echo "the capture's setup failed: ${l#setup-failed }"; continue ;;
      setup-failed*) echo "the capture's setup failed: ${l#setup-failed }"; continue ;;
      row\ *) k=${l#row }; k="row:${k%% *}" ;;
      *) k=${l%% *} ;;
    esac
    n=$((n + 1))
    if [ "$pf4" = 1 ]; then case "$k" in q4-*) ;; *) echo "the capture's setup failed: systemctl start cap.socket (not followed by q4)" ;; esac; pf4=2; fi
    if [ -z "${known[$k]:-}" ]; then echo "an unknown line: $k"; elif [ -n "${seen[$k]:-}" ]; then echo "a repeated line: $k"; fi
    seen[$k]=1
    case "$l" in "row not-found "*) case "$l " in *" isactive=4 "*) ;; *) echo "row not-found: is-active didn't answer 4 (${l#row not-found })" ;; esac ;; esac
  done < "$fx"
  for k in $CAPTURE_EXPECT; do [ -n "${seen[$k]:-}" ] || echo "missing: $k"; done
  [ -n "$e" ] || { echo "no end line: not a complete capture"; return 0; }
  read -r x c d1 d2 x <<< "$e"
  [ "$c" = "$n" ] || echo "the end line counts $c lines; the fixture has $n"
  [ "$d1" = "$(sha256sum < "$cs" | cut -d' ' -f1)" ] || echo "the end line's script digest isn't this tree's systemd-capture.sh"
  if [ ! -f "$hs" ]; then echo "no captured hold.sh ($hs) beside the fixture"
  elif [ "$d2" != "$(sha256sum < "$hs" | cut -d' ' -f1)" ]; then echo "the end line's hold.sh digest isn't the captured hold.sh's ($hs)"; fi
}
# capture_hold_note <captured hold.sh> <tree hold.sh>: when the tree's hold.sh isn't the one the capture ran with, a NOTE
# (not a fault) naming the answers that depend on hold.sh's lift (its drop-in and _unhold's order): they were measured
# with the captured lift; a changed lift is proved by the walk against the captured systemd rows, not by the capture.
CAPTURE_LIFT_IDS="q7-the-lift-serves-the-queue q7b-after-the-lift q8-dropin-gone-flag-kept q8b-after-the-flag q9-1..5 q9-control q10d-after-the-lift q12e-after-the-lift"
capture_hold_note() {
  [ -f "$1" ] || return 0
  cmp -s "$1" "$2" || echo "NOTE J-r21 item 1: the tree's hold.sh isn't the one the capture ran with ($(basename "$1")); measured with the captured lift: $CAPTURE_LIFT_IDS"
}
# unit_state_lib <hold.sh>: hold.sh's own reading of a hold's owners and of a unit's state (_hold_line, hold_owners,
# UNIT_TABLE, unit_state), as it has them, for a stand-in hold.sh that stubs the rest.
unit_state_lib() {
  awk '/^_hold_line\(\) \{/ || /^hold_owners\(\) \{/ || /^unit_state\(\) \{/ { f = 1 } /^UNIT_TABLE=\$\(cat <</ { t = 1 }
       f || t { print } f && /^\}/ { f = 0 } t && /^\)$/ { t = 0 }' "$1"
}
