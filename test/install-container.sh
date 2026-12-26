#!/usr/bin/env bash
# Tries install.sh for real in throwaway Ubuntu containers (rootless Podman), one with a service manager and one
# without. Rootless Podman cannot run systemd itself unless the host delegates cgroups to this account (systemd stops
# with "Failed to create /init.scope control group: Permission denied"), so the first container uses a stand-in
# systemctl that really starts and stops each unit's ExecStart, and real systemd checks the unit files (systemd-analyze).
# Nothing on the host changes: no ports are published, and the containers and images are removed at the end.
#   bash test/install-container.sh <app.tgz> [<work folder>]
# UBUNTU=26.04 tries that one in place of 24.04. Both are run before a release, and they can run side by side, each in a work folder of its own.
# app.tgz: this folder packed as app/... (tar -czf app.tgz --exclude=.git app). Needs internet (Node and apt).
set -uo pipefail
TGZ="$(readlink -f "$1")"
W="$(readlink -f "${2:-$PWD}")"
P="podman --cgroup-manager=cgroupfs --events-backend=file"
UBUNTU="${UBUNTU:-24.04}"
SD="next-a-sd-$UBUNTU" PLAIN="next-a-plain-$UBUNTU"
pass=0 fail=0
ok() { printf 'PASS  %s\n' "$*"; pass=$((pass + 1)); }
bad() { printf 'FAIL  %s\n' "$*"; fail=$((fail + 1)); }
check() { local what="$1"; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }

cd "$W"
if [ "${KEEP_IMAGES:-}" != 1 ] || ! $P image exists "localhost/next-a-ubuntu-sd:$UBUNTU"; then
cat > Containerfile.sd <<EOF
FROM docker.io/library/ubuntu:$UBUNTU
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd curl ca-certificates iproute2 && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash owner && mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/owner
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
EOF
cat > Containerfile.plain <<EOF
FROM docker.io/library/ubuntu:$UBUNTU
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash owner
EOF
$P build -q -t "localhost/next-a-ubuntu-sd:$UBUNTU" -f Containerfile.sd . > /dev/null
$P build -q -t "localhost/next-a-ubuntu-plain:$UBUNTU" -f Containerfile.plain . > /dev/null
fi
# One by one, and looked at after: a container left by an earlier run would be tried with its old files.
clear_away() { for c in "$SD" "$PLAIN"; do $P rm -f "$c" > /dev/null 2>&1; ! $P container exists "$c" || { echo "FAIL  the container $c of an earlier run could not be removed"; exit 1; }; done; }
clear_away

# --- With a service manager --------------------------------------------------------------------------------------------------
$P run -d --name "$SD" "localhost/next-a-ubuntu-sd:$UBUNTU" sleep infinity > /dev/null
U() { $P exec -u owner -w /home/owner -e PATH=/home/owner/.local/bin:/usr/local/bin:/usr/bin:/bin "$SD" bash -c "$1"; }
R() { $P exec "$SD" bash -c "$1"; }
mkdir -p fakes
cat > fakes/systemctl <<'EOF2'
#!/bin/bash
# Stand-in for `systemctl --user`: runs a unit's ExecStart in the background, with its environment and folder.
D=/home/owner/.fake-systemd; mkdir -p "$D"
[ "${1:-}" = --user ] || exit 1; shift
uf() { echo "$HOME/.config/systemd/user/$1"; }
alive() { [ -f "$D/$1.pid" ] && kill -0 "$(cat "$D/$1.pid")" 2>/dev/null; }
field() { sed -n "s/^$2=-\{0,1\}//p" "$(uf "$1")"; }
# One service the way systemd runs it: what comes before, the app, what comes after, and all of it again when it failed and the unit says so.
run_unit() {
  local u="$1" main="" rc p e l
  set -a; e="$(field "$u" EnvironmentFile)"; [ -n "$e" ] && . "$e"
  while IFS= read -r l; do export "${l#Environment=}"; done < <(grep '^Environment=' "$(uf "$u")"); set +a; umask 077
  trap 'trap "" TERM; [ -z "$main" ] || { kill "$main" 2>/dev/null; wait "$main"; }; exit 0' TERM
  while :; do
    p="$(field "$u" ExecStartPre)"; [ -z "$p" ] || eval "$p" || true
    cd "$(field "$u" WorkingDirectory)" 2>/dev/null
    $(field "$u" ExecStart) & main=$!
    p="$(field "$u" ExecStartPost)"; rc=0
    [ -z "$p" ] || ( export MAINPID=$main; eval "$p" ) || rc=1
    if [ "$rc" = 0 ]; then echo started > "$D/$u.result"; wait "$main"; rc=$?
    else echo failed > "$D/$u.result"; kill "$main" 2>/dev/null; wait "$main"; fi
    [ "$rc" != 0 ] && grep -qx Restart=on-failure "$(uf "$u")" || exit "$rc"
    sleep 1
  done
}
up() {
  local i; [ -f "$(uf "$1")" ] || return 5; alive "$1" && return 0
  # A release holding FAIL_START stands for a version whose service cannot even be started.
  [ "$1" = tensorsquare.service ] && [ -e "$HOME/.tensorsquare/app/FAIL_START" ] && return 1
  rm -f "$D/$1.result"
  run_unit "$1" >> "$D/$1.log" 2>&1 < /dev/null &
  echo $! > "$D/$1.pid"
  for ((i = 0; i < 400; i++)); do [ -f "$D/$1.result" ] && break; alive "$1" || return 1; sleep 0.25; done
  grep -qsx started "$D/$1.result"
}
down() { if alive "$1"; then kill "$(cat "$D/$1.pid")"; for _ in 1 2 3 4 5 6 7 8 9 10; do alive "$1" || break; sleep 0.3; done; fi; rm -f "$D/$1.pid"; }
c="$1"; shift; q=; [ "${1:-}" = --quiet ] && { q=1; shift; }; [ "${1:-}" = --now ] && shift
case "$c" in
  show-environment) echo "HOME=$HOME" ;;
  daemon-reload) ;;
  cat) [ -f "$(uf "$1")" ] && cat "$(uf "$1")" ;;
  enable) for u; do touch "$D/$u.enabled"; done ;;
  disable) for u; do rm -f "$D/$u.enabled" "$D/$u.active"; down "$u"; done ;;
  start) for u; do case "$u" in *.timer) touch "$D/$u.active" ;; *.service) [ "$u" = tensorsquare-backup.service ] && (exec $(sed -n 's/^ExecStart=//p' "$(uf "$u")")) || up "$u" ;; esac; done ;;
  stop) for u; do down "$u"; done ;;
  restart) for u; do down "$u"; up "$u"; done ;;
  is-active) if alive "$1" || [ -f "$D/$1.active" ]; then [ -n "$q" ] || echo active; else [ -n "$q" ] || echo inactive; exit 3; fi ;;
  is-enabled) [ -f "$D/$1.enabled" ] ;;
  *) exit 1 ;;
esac
EOF2
R 'mkdir -p /home/owner/.local/bin'
$P cp fakes/systemctl "$SD:/home/owner/.local/bin/systemctl"
R 'chown -R owner: /home/owner/.local && chmod 755 /home/owner/.local/bin/systemctl'

# Stand-in for sync, which the installer uses for every step it writes down: it can stand still at one of them, as if the
# power went right then (cut, below), or say that the disk is full.
cat > fakes/sync <<'EOF2'
#!/bin/bash
H=/home/owner; j=$H/.tensorsquare/upgrade.journal
/usr/bin/sync "$@" || exit 1
if [ -f $H/.no-room ] && [ "$1" = $j.tmp ] && grep -qxf $H/.no-room $j.tmp; then echo "sync: error syncing '$1': No space left on device" >&2; exit 1; fi
if [ -f $H/.freeze ] && [ "$1" != $j.tmp ]; then
  read -r step left < $H/.freeze
  if grep -qsx "$step" $j; then
    if [ "$left" = 1 ]; then touch $H/.frozen; sleep 600; else echo "$step $((left - 1))" > $H/.freeze; fi
  fi
fi
exit 0
EOF2
$P cp fakes/sync "$SD:/home/owner/.local/bin/sync"
R 'chown owner: /home/owner/.local/bin/sync && chmod 755 /home/owner/.local/bin/sync'

$P cp "$TGZ" "$SD:/home/owner/app.tgz"
R 'chown owner: /home/owner/app.tgz'
U 'tar -xzf app.tgz && mv app src'

# Someone else's T3 Code and Tailscale, which must be left exactly as they are.
mkdir -p fakes
cat > fakes/t3 <<'EOF2'
#!/bin/sh
echo "t3 $*" >> /home/owner/t3.calls
EOF2
cat > fakes/tailscale <<'EOF2'
#!/bin/sh
echo "$*" >> /home/owner/tailscale.calls
case "$*" in
  "status --json") echo '{"BackendState":"Running","Self":{"DNSName":"box.example-tailnet.ts.net."}}' ;;
  "serve status --json") cat /home/owner/serve.json 2>/dev/null || echo '{"TCP":{"443":{}}}' ;;
  *) exit 1 ;;
esac
EOF2
U 'mkdir -p .local/bin .t3 && echo "T3CODE_PORT=3773" > .t3/service.env'
$P cp fakes/t3 "$SD:/home/owner/.local/bin/t3"
$P cp fakes/tailscale "$SD:/home/owner/.local/bin/tailscale"
R 'chown -R owner: /home/owner/.local && chmod 755 /home/owner/.local/bin/t3 /home/owner/.local/bin/tailscale'
U 'sha256sum .t3/service.env .local/bin/t3 .local/bin/tailscale > before.sha'

# The plan comes first, and nothing is changed for it.
U 'bash src/install.sh --plan > plan0.log 2>&1'; rc=$?
check "the plan exits 0 and writes nothing" bash -c "[ $rc = 0 ] && ! $P exec $SD test -e /home/owner/.tensorsquare && ! $P exec $SD test -e /home/owner/.config/systemd"
check "it names the line for the phone as it will be run (443 taken, so 8444), and who does what" U "grep -qx '      sudo tailscale serve --bg --https=8444 http://127.0.0.1:7777' plan0.log && grep -qx 'Your agent' plan0.log && grep -qx 'You' plan0.log && grep -qx 'Say “go”, or what should be different.' plan0.log && tail -1 plan0.log | grep -q '^(For your agent, after the go: tensorsquare setup skip '"
check "as root, or where it cannot run, there is no plan" R 'cd /home/owner && ! bash src/install.sh --plan > /dev/null 2>&1'
U 'cat plan0.log' | sed 's/^/    | /'

# A broken download is refused, then the next run finishes it: the partial file is garbage, so the resumed file fails.
U 'mkdir -p .tensorsquare/downloads && head -c 300000 /dev/urandom > .tensorsquare/downloads/node-v24.24.0-linux-x64.tar.gz.part'
U 'bash src/install.sh > run0.log 2>&1'; rc=$?
check "a download that does not match the official checksum is refused" bash -c "[ $rc != 0 ] && $P exec $SD grep -q 'does not match its official checksum' /home/owner/run0.log"
check "and the bad file is deleted, not used" U '! [ -e .tensorsquare/downloads/node-v24.24.0-linux-x64.tar.gz.part ] && ! [ -e .tensorsquare/node ]'

start=$(date +%s)
U 'bash src/install.sh > run1.log 2>&1'; rc=$?
took=$(( $(date +%s) - start ))
check "install (second run picks up) exits 0, in ${took}s" test "$rc" = 0
U 'cat run1.log' | sed 's/^/    | /'
check "the service runs and answers on /healthz" U 'systemctl --user is-active --quiet tensorsquare.service && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok'
check "it listens on 127.0.0.1 only" R "ss -Htln | awk '{print \$4}' | grep -q '^127.0.0.1:7777$' && ! ss -Htln | awk '{print \$4}' | grep -Eq '^(0.0.0.0|\\*|\\[::\\]):7777$'"
check "the end of the install shows a pairing code" U "grep -Eq 'Pairing code: +[A-Z2-9]{5}-[A-Z2-9]{5}' run1.log"
check "the link beside it opens now, and not only after the Tailscale line was run" U "grep -Eq 'In one click: +http://127.0.0.1:7777/#pair=' run1.log"
check "and the exact Tailscale command (443 taken, so 8444)" U "grep -q 'sudo tailscale serve --bg --https=8444 http://127.0.0.1:7777' run1.log"
U 'bash src/install.sh --plan > plan1.log 2>&1; tensorsquare setup plan > plan2.log 2>&1'
check "installed, the plan is what is left, and its line is the one that was said before" U "cmp -s <(grep -v '^$\|^==\|Ubuntu' plan1.log) <(grep -v '^$\|^==\|Ubuntu' plan2.log) && grep -qx '      sudo tailscale serve --bg --https=8444 http://127.0.0.1:7777' plan2.log && ! grep -q 'Installs TensorSquare' plan2.log"
U 'cat plan2.log' | sed 's/^/    | /'
check "the plan leaves nothing behind, not even what Node worked out" U 'c() { find .tensorsquare/ -type f | sort | sha256sum; }; b="$(c)"; tensorsquare setup plan > /dev/null; [ "$b" = "$(c)" ]'
check "its last line puts away what stays off, and says what is next" U 'l="$(sed -n "s/^(For your agent, after the go: \\(.*\\))$/\\1/p" plan2.log)"; [[ "$l" == "tensorsquare setup skip "* ]] && $l > go.log 2>&1 && grep -q "^  left " go.log && ! tensorsquare setup plan | grep -q "Stays off" && tensorsquare setup again > /dev/null'
check "with nothing running nothing is put away, and that is said" U 'tensorsquare stop > /dev/null && ! tensorsquare setup skip nights > skip.log 2>&1 && grep -q "is not running" skip.log && tensorsquare setup plan | grep -q "Start it first" && tensorsquare start > /dev/null && ! tensorsquare setup | grep -q "^  left "'
check "doctor --share names no folder, machine or address, also when the settings are broken" U 'tensorsquare doctor --share > share.log 2>&1; grep -q "TensorSquare 0" share.log && grep -q "it answers at http://127.0.0.1:7777" share.log && ! grep -q "/home/owner\|$(uname -n)\|ts.net" share.log && cp .tensorsquare/config.env c.env && echo "TS_PUBLIC_ORIGIN=\"https://orchid.private.example\"" >> .tensorsquare/config.env; ! tensorsquare doctor --share > share2.log 2>&1; cp c.env .tensorsquare/config.env; grep -q "(line [0-9]*)" share2.log && ! grep -q "orchid\|/home/owner" share2.log'
check "T3 Code and Tailscale files unchanged" U 'sha256sum -c --quiet before.sha'
check "T3 Code never run; Tailscale only asked for status" U '! [ -e t3.calls ] && ! grep -qv "status --json" tailscale.calls'
check "folders and key are yours alone" U '[ "$(stat -c %a .tensorsquare)" = 700 ] && [ "$(stat -c %a .tensorsquare/data)" = 700 ] && [ "$(stat -c %a .tensorsquare/data/keys/backup.key)" = 600 ] && [ "$(stat -c %a .tensorsquare/data/run/control.sock)" = 600 ]'
check "the Node in use is the pinned one" U '[ "$(.tensorsquare/node/bin/node --version)" = v24.24.0 ]'

# The owner ran the command it printed. From then on it must keep that address and ask for nothing.
U "echo '{\"TCP\":{\"443\":{},\"8444\":{}},\"Web\":{\"box.example-tailnet.ts.net:8444\":{\"Handlers\":{\"/\":{\"Proxy\":\"http://127.0.0.1:7777\"}}}}}' > serve.json"
U 'bash src/install.sh > run2.log 2>&1'; rc=$?
check "the second run keeps the Tailscale address that is already set up" U "grep -q 'already reach it through Tailscale at https://box.example-tailnet.ts.net:8444' run2.log && ! grep -q 'sudo tailscale serve --bg' run2.log && [ \"\$(grep -c '^TS_PUBLIC_ORIGIN=' .tensorsquare/config.env)\" = 1 ] && grep -qx 'TS_PUBLIC_ORIGIN=https://box.example-tailnet.ts.net:8444' .tensorsquare/config.env"
check "and from then on the link has that address" U "grep -Eq 'In one click: +https://box.example-tailnet.ts.net:8444/#pair=' run2.log"
U 'tail -9 run2.log; grep "^TS_PUBLIC" .tensorsquare/config.env' | sed 's/^/    | /'
check "running it again changes nothing and exits 0" bash -c "[ $rc = 0 ] && $P exec $SD grep -q 'Already here and checked' /home/owner/run2.log && $P exec $SD grep -q 'is the one in use' /home/owner/run2.log"
# Working copies with owner data inside are never cleared, whatever their name (F28).
U 'mkdir -p .tensorsquare/releases/.copy.notes1 .tensorsquare/runtime/.unpack.saved1/keys && echo mine > .tensorsquare/releases/.copy.notes1/square.db && echo key > .tensorsquare/runtime/.unpack.saved1/keys/backup.key'
U 'bash src/install.sh > owned.log 2>&1'; rc=$?
check "a rerun leaves working copies that hold owner data, and says where they are" bash -c "[ $rc = 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && [ -f .tensorsquare/releases/.copy.notes1/square.db ] && [ -f .tensorsquare/runtime/.unpack.saved1/keys/backup.key ] && grep -q \"releases/.copy.notes1 holds data\" owned.log && grep -q \"runtime/.unpack.saved1 holds data\" owned.log'"
U 'rm -rf .tensorsquare/releases/.copy.notes1 .tensorsquare/runtime/.unpack.saved1'
# A data folder changed by hand to one the installer refuses: the command, the cli and the service entry refuse it too (F27).
U 'cp .tensorsquare/config.env config.keep2 && sed -i "s|^TS_DATA=.*|TS_DATA=/home/owner/.tensorsquare/releases/x|" .tensorsquare/config.env'
check "the command refuses a data folder inside the releases, before backup, restore and start" U 'for c in backup "restore /x.tsbk --yes" "verify /x.tsbk" "start --here"; do out="$(tensorsquare $c 2>&1)"; [ $? = 1 ] && grep -q "cannot be used: it is inside TensorSquare" <<< "$out" || exit 1; done; ! [ -e .tensorsquare/releases/x ]'
check "doctor names it" U 'tensorsquare doctor > dr.log 2>&1; grep -q "data folder .* cannot be used" dr.log'
check "the service entry and the cli refuse it as well" U 't=/home/owner/.tensorsquare; n="$t/node/bin/node --disable-warning=ExperimentalWarning"; ! TS_DATA=$t/releases/x TS_PORT=7799 timeout 20 $n $t/app/src/main.ts 2> main.err && grep -q "cannot be used" main.err && ! TS_DATA=$t/releases/x TS_HOME=$t $n $t/app/bin/cli.ts backup 2> cli.err && grep -q "cannot be used" cli.err && ! [ -e $t/releases/x ]'
U 'cp config.keep2 .tensorsquare/config.env'
check "tensorsquare pair gives a code" U 'tensorsquare pair | grep -Eq "^Pairing code: [A-Z2-9]{5}-[A-Z2-9]{5}$"'
check "the first backup is there right after installing, and the check-up finds nothing wrong" U 'ls .tensorsquare/data/backups/*.tsbk >/dev/null && tensorsquare doctor | grep -q "All good"'
check "tensorsquare backup makes a checked backup" U 'tensorsquare backup | grep -q "Backed up and checked"'
check "tensorsquare status" U 'tensorsquare status'
check "status names the bot door port" U 'tensorsquare status | grep -Eq "^  Bot door: +port 7778 "'
U 'tensorsquare status' | sed 's/^/    | /'
U 'tensorsquare doctor' | sed 's/^/    | /'
B="$(U 'ls -1 .tensorsquare/data/backups/*.tsbk | tail -1')"
check "restore a backup while running: stops, restores, starts again" U "tensorsquare restore $B --yes | tail -3 && systemctl --user is-active --quiet tensorsquare.service && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok"
# Checking a backup copied elsewhere writes nothing beside it and leaves an unrelated file of the same name alone (F24).
check "verify writes nothing beside the backup it checks" U 'mkdir -p ext && cp "$(ls .tensorsquare/data/backups/*.tsbk | tail -1)" ext/copy.tsbk && echo mine > ext/.check-1.db && before="$(ls -A ext)" && tensorsquare verify ext/copy.tsbk | grep -q "is whole" && [ "$(ls -A ext)" = "$before" ] && [ "$(cat ext/.check-1.db)" = mine ] && ! ls -A .tensorsquare/data/.restore 2>/dev/null | grep -q check-'
check "an earlier TensorBank: looked at, brought over after a backup, and taken back" U '.tensorsquare/node/bin/node --disable-warning=ExperimentalWarning src/test/old-bank.mjs old.db && n="$(ls .tensorsquare/data/backups/*.tsbk | wc -l)" && tensorsquare bring-over old.db > look.txt && grep -q "Nothing was changed" look.txt && grep -q "Example shop  ->  Example shop (new)" look.txt && tensorsquare bring-over old.db --go > go.txt && grep -q "Brought over: 1 new" go.txt && [ "$(ls .tensorsquare/data/backups/*.tsbk | wc -l)" -gt "$n" ] && tensorsquare bring-over old.db --go | grep -q "1 were here already" && tensorsquare bring-over --undo | grep -q "Taken back: 1 things, and 1 projects" && ! tensorsquare bring-over look.txt 2> no.txt && grep -q "not the database of a TensorBank" no.txt'
check "the daily backup timer is on" U 'systemctl --user is-enabled --quiet tensorsquare-backup.timer && systemctl --user is-active --quiet tensorsquare-backup.timer'
check "real systemd accepts the unit files" U 'cd .config/systemd/user && out=$(/usr/bin/systemd-analyze --system verify ./tensorsquare.service ./tensorsquare-backup.service ./tensorsquare-backup.timer ./tensorsquare-update.service 2>&1); echo "$out"; [ -z "$out" ]'
check "the daily backup job runs as written in its unit" U 'n=$(ls .tensorsquare/data/backups/*.tsbk | wc -l); systemctl --user start tensorsquare-backup.service && [ "$(ls .tensorsquare/data/backups/*.tsbk | wc -l)" -gt "$n" ]'

# Upgrade to a good version, then to one that never answers: it must go back by itself.
U 'cp -r src src-good && sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"0.2.0-test.2\"/" src-good/package.json'
U 'tensorsquare upgrade /home/owner/src-good > up1.log 2>&1'; rc=$?
check "upgrade to a good version" bash -c "[ $rc = 0 ] && $P exec -u owner $SD bash -c 'readlink /home/owner/.tensorsquare/app | grep -q 0.2.0-test.2 && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok'"
U 'cp -r src-good src-bad && sed -i "s/0.2.0-test.2/0.2.0-test.3/" src-bad/package.json && sed -i "1i if (process.argv[1]?.endsWith(\"main.ts\")) throw new Error(\"made-up start failure\");" src-bad/src/main.ts'
U 'tensorsquare upgrade /home/owner/src-bad > up2.log 2>&1'; rc=$?
U 'tail -6 up2.log' | sed 's/^/    | /'
check "a version that does not answer is undone by itself" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'readlink /home/owner/.tensorsquare/app | grep -q 0.2.0-test.2 && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok'"
check "the version before is kept, the failed copy and older ones go" U '[ "$(ls .tensorsquare/releases | wc -l)" = 2 ] && ! ls .tensorsquare/releases | grep -q test.3'
# A version whose service does not even start (systemctl fails at once) goes back too, instead of stopping half way.
U 'cp -r src-good src-nostart && sed -i "s/0.2.0-test.2/0.2.0-test.4/" src-nostart/package.json && touch src-nostart/FAIL_START'
U 'tensorsquare upgrade /home/owner/src-nostart > up3.log 2>&1'; rc=$?
U 'tail -4 up3.log' | sed 's/^/    | /'
check "a version whose service fails to start is undone by itself, and it says that nothing was done to the data" bash -c "[ $rc != 0 ] && $P exec $SD grep -q '^Stopped: .*was undone.*Nothing was done to your data' /home/owner/up3.log && $P exec -u owner $SD bash -c 'readlink /home/owner/.tensorsquare/app | grep -q 0.2.0-test.2 && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok && ! ls /home/owner/.tensorsquare/releases | grep -q test.4'"
# Running the installer again for the version in use keeps the one before it (on record in previous.release).
U 'bash src-good/install.sh > again.log 2>&1'; rc=$?
check "running the installer again for the version in use keeps the previous release and its runtime" bash -c "[ $rc = 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner/.tensorsquare && [ \"\$(ls releases | wc -l)\" = 2 ] && p=\$(sed -n \"s/^app=//p\" previous.release) && [ -d \"\$p\" ] && [ \"\$p\" != \"\$(readlink app)\" ] && [ -d \"\$(sed -n \"s/^node=//p\" previous.release)\" ]'"
# A change of version that is cut off, as when the power goes: everything of the owner's dies in one moment, and what is
# left is what was on the disk. Then the machine comes back and the service starts. (H6)
version() { U "sed -i 's/0.2.0-test.2\"/0.2.0-test.$2\"/' $1/package.json"; }
cut() { # <folder> <step> <n>: at the nth thing written to the disk while the switch is at that step
  U "rm -f .frozen; echo 'step=$2 $3' > .freeze; nohup tensorsquare ${CUT_AT:-upgrade /home/owner/$1} > cut.log 2>&1 & for _ in \$(seq 1 240); do [ -e /home/owner/.frozen ] && break; sleep 0.25; done; [ -e /home/owner/.frozen ]" || { echo "    | (never came to $2 $3)"; U 'tail -3 cut.log'; }
  $P exec -u owner "$SD" bash -c 'kill -9 -1' > /dev/null 2>&1
  U 'rm -f .freeze .frozen .fake-systemd/*.pid'
}
boot() { U 'systemctl --user start tensorsquare.service'; for _ in $(seq 1 90); do U '! [ -e .tensorsquare/upgrade.journal ] && curl -fsS http://127.0.0.1:7777/healthz 2>/dev/null | grep -qx ok' && return 0; sleep 1; done; U 'cat .tensorsquare/upgrade.journal; tail -5 .fake-systemd/tensorsquare.service.log'; return 1; }
in_place() { U "readlink .tensorsquare/app | grep -q '0.2.0-test.$1-' && [ -d .tensorsquare/\$(readlink .tensorsquare/app) ] && ! [ -e .tensorsquare/upgrade.journal ] && ! [ -e .tensorsquare/data/backups/.pinned ] && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok"; }
U 'cp -r src-good src-p'; version src-p 20
for at in "stopping 1" "linking 1" "linking 2"; do
  cut src-p $at; boot
  check "the power goes at \"$at\" of an upgrade: the version before is back by itself" in_place 2
done
check "and that version is not installed by itself again" U 'grep -q "\"0.2.0-test.20\"" .tensorsquare/updates/left.json'
cut src-p starting 1; boot
check "the power goes while the new version starts: it is started again, answers, and stays" in_place 20
check "with the one before kept to go back to" U 'grep -q "^app=releases/0.2.0-test.2-" .tensorsquare/previous.release'
U 'cp -r src-p src-pb && sed -i "s/0.2.0-test.20/0.2.0-test.21/" src-pb/package.json && sed -i "1i if (process.argv[1]?.endsWith(\"main.ts\")) throw new Error(\"made-up start failure\");" src-pb/src/main.ts'
cut src-pb starting 1; boot
check "and when that one does not start, the version before is back by itself" in_place 20
U 'tail -4 .fake-systemd/tensorsquare.service.log' | sed 's/^/    | /'
# By hand, with no service manager to do it.
cut src-pb linking 2
check "status and doctor say that a change was cut off" U 'tensorsquare status | grep -q "test.21 was cut off"; tensorsquare doctor | grep -q "test.21 was cut off"'
U 'tensorsquare start > start.log 2>&1'; rc=$?
check "tensorsquare start finishes or undoes it" bash -c "[ $rc = 0 ] && $P exec $SD grep -q 'cut off' /home/owner/start.log"
check "with the version before in place" in_place 20
# A version that changes how the data is kept and then fails. The clock ran ahead once, so the newest file by its date is an old backup. (H5)
cat > fakes/sql.mjs <<'EOF2'
import { DatabaseSync } from 'node:sqlite';
const d = new DatabaseSync(`${process.env.HOME}/.tensorsquare/data/square.db`);
d.exec('PRAGMA busy_timeout=5000');
console.log(JSON.stringify(d.prepare(process.argv[2]).all()));
EOF2
$P cp fakes/sql.mjs "$SD:/home/owner/sql.mjs"
R 'chown owner: /home/owner/sql.mjs'
sql() { U ".tensorsquare/node/bin/node --disable-warning=ExperimentalWarning sql.mjs \"$1\""; }
same() { [ "$1" = "$2" ] || { echo "    | $1"; return 1; }; }
U 'cp "$(ls .tensorsquare/data/backups/*.tsbk | head -1)" .tensorsquare/data/backups/square-20300101T000000000Z.tsbk'
sql "INSERT INTO settings(key, value) VALUES('mark:trial', '1')" > /dev/null
U 'cp -r src-p src-mig && sed -i "s/0.2.0-test.20/0.2.0-test.22/" src-mig/package.json && sed -i "s/\.\.\.squareMigrations\];/...squareMigrations, [\"zz-trial\", \"CREATE TABLE zz_trial(x INTEGER) STRICT\", { run: \"DROP TABLE zz_trial\" }]];/; s/^  const control = /  throw new Error(\"made-up failure after the data was changed\");\n  const control = /" src-mig/src/main.ts && grep -q zz_trial src-mig/src/main.ts'
U 'tensorsquare upgrade /home/owner/src-mig > mig.log 2>&1'; rc=$?
U 'grep -v "^==" mig.log | tail -9' | sed 's/^/    | /'
check "a version that changed the data and failed is undone, with the backup made for it and not the newest by date" bash -c "[ $rc != 0 ] && $P exec $SD grep -q '^Stopped: .*was undone.*Your data was put back from the backup made just before, .*What works by itself is off now' /home/owner/mig.log && ! $P exec $SD grep -q 20300101 /home/owner/mig.log"
check "the version before answers" in_place 20
check "with the last thing written before the upgrade, and nothing of the new version" same "$(sql "SELECT value FROM settings WHERE key = 'mark:trial'")$(sql "SELECT count(*) AS n FROM migrations WHERE id = 'zz-trial'")" '[{"value":"1"}][{"n":0}]'
cut src-mig starting 1; boot
check "the same when the power went in the middle" in_place 20
check "and nothing is lost then either" same "$(sql "SELECT value FROM settings WHERE key = 'mark:trial'")" '[{"value":"1"}]'
U 'rm -f .tensorsquare/data/backups/square-20300101T000000000Z.tsbk'
# A full disk, at each thing that has to be written down.
U 'cp .fake-systemd/tensorsquare.service.pid pid.before; echo step=stopping > .no-room; tensorsquare upgrade /home/owner/src-pb > full.log 2>&1'; rc=$?
check "a disk that is full before the switch: nothing is changed, and the app was never stopped" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && grep -q \"is the disk full\" full.log && cmp -s pid.before .fake-systemd/tensorsquare.service.pid'"
check "it still answers" in_place 20
for s in linking starting; do
  U "echo step=$s > .no-room; tensorsquare upgrade /home/owner/src-pb > full.log 2>&1"; rc=$?
  check "a disk that is full at \"$s\": undone, and it says why" bash -c "[ $rc != 0 ] && $P exec $SD grep -q 'is the disk full' /home/owner/full.log"
  check "and the version before answers" in_place 20
done
U 'rm -f .no-room'
# Something kills the installer itself, and nothing else.
U "rm -f .frozen; echo 'step=linking 2' > .freeze; nohup tensorsquare upgrade /home/owner/src-pb > killed.log 2>&1 & for _ in \$(seq 1 240); do [ -e /home/owner/.frozen ] && break; sleep 0.25; done; rm -f /home/owner/.freeze"
by_name() { U "for p in /proc/[0-9]*; do tr '\\0' ' ' < \$p/cmdline 2>/dev/null | grep -q '$1' && echo \${p#/proc/}; done; true"; }
U "kill $(by_name 'src-pb/[i]nstall.sh' | tr '\n' ' '); kill $(by_name '^sleep [6]00' | tr '\n' ' ')"
for _ in $(seq 1 60); do [ -z "$(by_name 'src-pb/[i]nstall.sh')" ] && break; sleep 1; done
U 'tail -7 killed.log' | sed 's/^/    | /'
check "an installer that is told to stop half way goes back first" in_place 20
# Two at once: one of them does it, the other says so. (H18)
U 'cp -r src-p src-a && cp -r src-p src-b && sed -i "s/0.2.0-test.20/0.2.0-test.23/" src-a/package.json && sed -i "s/0.2.0-test.20/0.2.0-test.24/" src-b/package.json; (tensorsquare upgrade /home/owner/src-a > a.log 2>&1; echo $? > a.rc) & (tensorsquare upgrade /home/owner/src-b > b.log 2>&1; echo $? > b.rc) & wait'
check "two upgrades at once: one is done, the other says so and does nothing" U '[ "$(cat a.rc b.rc | sort | tr -d "\n")" = 01 ] && cat a.log b.log | grep -q "running already" && v="$([ "$(cat a.rc)" = 0 ] && echo 23 || echo 24)" && readlink .tensorsquare/app | grep -q "test.$v-" && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok'
U '(sleep 40; echo yes) | tensorsquare go-back > late.log 2>&1 & tensorsquare upgrade /home/owner/src-good > mid.log 2>&1; wait'
check "an answer that comes after the version was changed is not acted on" U 'grep -q "changed to another version just now" late.log'
check "and what was changed meanwhile stays" in_place 2

# New versions, signed. A copy that trusts a made-up key takes the place of the real one first.
cat > fakes/release.mjs <<'EOF2'
// release.mjs <folder with the version> <key.pem> <folder for the two files>: packs and signs it, as scripts/release.mjs does.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs';
const [src, pem, out] = process.argv.slice(2), { version } = JSON.parse(fs.readFileSync(`${src}/package.json`, 'utf8')), name = `tensorsquare-${version}`;
fs.mkdirSync(out, { recursive: true });
execFileSync('tar', ['-czf', `${out}/${name}.tar.gz`, '--transform', `s,^\\.,${name},`, '-C', src, '.']);
const pack = fs.readFileSync(`${out}/${name}.tar.gz`);
const signed = JSON.stringify({ app: 'tensorsquare', version, at: Date.now(), file: `${name}.tar.gz`, url: `https://example.invalid/${name}.tar.gz`, sha256: createHash('sha256').update(pack).digest('hex'), bytes: pack.length, notes: ['A made-up change.'] });
fs.writeFileSync(`${out}/tensorsquare-update.json`, JSON.stringify({ signed, signature: sign(null, Buffer.from('tensorsquare-update-v1\n' + signed), createPrivateKey(fs.readFileSync(pem))).toString('base64') }));
EOF2
$P cp fakes/release.mjs "$SD:/home/owner/release.mjs"
R 'chown owner: /home/owner/release.mjs'
N=.tensorsquare/node/bin/node
U "$N -e \"const c=require('crypto'),f=require('fs');for(const n of ['k1','k2']){const k=c.generateKeyPairSync('ed25519');f.writeFileSync(n+'.pem',k.privateKey.export({type:'pkcs8',format:'pem'}));f.writeFileSync(n+'.pub',k.publicKey.export({type:'spki',format:'der'}).toString('base64'))}\""
# version <n> <key>: what is in the updates folder from then on
ready() { U "rm -rf src-n && cp -r src-good src-n && sed -i 's/0.2.0-test.2/0.2.0-test.$1/' src-n/package.json && printf \"export const KEYS: readonly string[] = ['%s'];\n\" \"\$(cat k1.pub)\" > src-n/src/update-keys.ts && ${3:-true} && $N release.mjs src-n $2.pem .tensorsquare/updates"; }
U "cp -r src-good src-key && sed -i 's/0.2.0-test.2/0.2.0-test.5/' src-key/package.json && printf \"export const KEYS: readonly string[] = ['%s'];\n\" \"\$(cat k1.pub)\" > src-key/src/update-keys.ts && tensorsquare upgrade /home/owner/src-key > key.log 2>&1"
is_version() { U "readlink .tensorsquare/app | grep -q '0.2.0-test.$1-' && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok"; }
check "a copy that trusts the test key is in place" is_version 5
# Signed, and not all there: it is not used, and nothing is fetched in its place. (H7)
ready 62 k1 "rm src-n/src/control.ts"
U 'tensorsquare update --yes > part.log 2>&1; rm -f .tensorsquare/updates/*62*'
U 'tail -2 part.log' | sed 's/^/    | /'
check "a signed package that is not whole is refused, without a download in its place" U 'grep -q "is not whole (src/control.ts)" part.log && ! grep -q "Looking for the newest version at" part.log && grep -q "Version 0.2.0-test.5 is in place and answers" part.log'
check "still the version before" is_version 5
ready 6 k2
U 'tensorsquare update --yes > un1.log 2>&1'
U 'cat un1.log' | sed 's/^/    | /'
check "a version signed with another key is not used" bash -c "$P exec $SD grep -q 'not signed by TensorSquare' /home/owner/un1.log"
check "and nothing changed" is_version 5
ready 6 k1
check "status names the version that is ready" U 'tensorsquare status | grep -q "version 0.2.0-test.6 is ready"'
# Nobody pressed, and it is not a moment for it (here: the owner did not even choose the night). The request goes, and nothing is held against the version. (H14)
U 'echo "{\"step\":\"asked\",\"from\":\"0.2.0-test.5\",\"to\":\"0.2.0-test.6\",\"at\":$(date +%s)000,\"by\":\"night\"}" > .tensorsquare/updates/state.json; tensorsquare update --wanted > quiet.log 2>&1; tail -1 quiet.log' | sed 's/^/    | /'
check "an update nobody pressed for waits when it is not the moment" U 'grep -q "asked again in a quieter moment" quiet.log && ! [ -e .tensorsquare/updates/state.json ] && ! grep -qs "test.6\"" .tensorsquare/updates/left.json'
check "and changes nothing" is_version 5
# As the owner does it: a paired browser presses Update in the app. The update runs in a service of its own while the app is replaced.
U 'O=http://127.0.0.1:7777; J="-H content-type:application/json -H origin:$O"; curl -fsS -c jar $J -d "{\"code\":\"$(tensorsquare pair --code-only)\"}" $O/api/pair && curl -fsS -b jar $O/api/updates && echo && curl -fsS -b jar $J -d "{\"version\":\"0.2.0-test.6\"}" $O/api/updates/install' | sed 's/^/    | /'
for _ in $(seq 1 60); do U 'grep -q "\"step\":\"\(done\|failed\)\"" .tensorsquare/updates/state.json' && break; sleep 1; done
U 'tail -5 .fake-systemd/tensorsquare-update.service.log; cat .tensorsquare/updates/state.json; echo' | sed 's/^/    | /'
check "one press in the app installs a signed version" is_version 6
check "the browser is still signed in, and the app says it was updated" U 'curl -fsS -b jar http://127.0.0.1:7777/api/updates | grep -q "\"last\":{\"ok\":true,\"from\":\"0.2.0-test.5\",\"to\":\"0.2.0-test.6\""'
check "the files of the installed version stay for whoever goes back, and nothing is left in downloads" U 'ls .tensorsquare/updates/tensorsquare-0.2.0-test.6.tar.gz .tensorsquare/updates/tensorsquare-update.json >/dev/null && ! ls -d .tensorsquare/downloads/upgrade.* 2>/dev/null'
ready 7 k1 "sed -i '1i if (process.argv[1]?.endsWith(\"main.ts\")) throw new Error(\"made-up start failure\");' src-n/src/main.ts"
U 'tensorsquare update --yes > un2.log 2>&1'; rc=$?
U 'tail -3 un2.log' | sed 's/^/    | /'
check "a signed version that does not start is undone, and it says why" bash -c "[ $rc != 0 ] && $P exec -u owner $SD grep -q 'was undone' /home/owner/un2.log"
check "the version before is running again" is_version 6
check "the app says it was undone and does not call it new again by itself" U 'curl -fsS -b jar http://127.0.0.1:7777/api/updates | grep -q "\"failed\":true"'
check "an update waits for another install to end" U '(exec 9> .tensorsquare/.install.lock; flock -n 9; sleep 6) & sleep 1; ! bash src-good/install.sh > lock.log 2>&1 && grep -q "another install, update or restore" lock.log'
sleep 6
U 'tensorsquare go-back --yes > back.log 2>&1'
U 'tail -3 back.log' | sed 's/^/    | /'
check "go-back returns to the version before the last update" is_version 5
U 'rm -f .tensorsquare/updates/*.tar.gz .tensorsquare/updates/tensorsquare-update.json; .tensorsquare/node/bin/node -e "const {DatabaseSync}=require(\"node:sqlite\");const d=new DatabaseSync(process.env.HOME+\"/.tensorsquare/data/square.db\");d.exec(\"PRAGMA busy_timeout=5000; INSERT INTO migrations VALUES(\x27square-999\x27,1)\")"'
check "go-back changes nothing when the older version cannot read the data" U '! tensorsquare go-back --yes > back2.log 2>&1 && grep -q "cannot take over" back2.log'
check "still the same version" is_version 5
U '.tensorsquare/node/bin/node -e "const {DatabaseSync}=require(\"node:sqlite\");const d=new DatabaseSync(process.env.HOME+\"/.tensorsquare/data/square.db\");d.exec(\"PRAGMA busy_timeout=5000; DELETE FROM migrations WHERE id=\x27square-999\x27\")"'
# Going back to a version that keeps the data in another form. The newer one has one step more, and something is written with it.
cat > fakes/step.mjs <<'EOF2'
// step.mjs <folder> <version> <back|none>: makes it that version, with one more step for the data, which can be undone or not
import fs from 'node:fs';
const [dir, version, back] = process.argv.slice(2), p = JSON.parse(fs.readFileSync(`${dir}/package.json`, 'utf8')), f = `${dir}/src/main.ts`, way = `, { run: 'DROP TABLE zz_ways', goes: (db: any) => [{ say: \`\${db.prepare('SELECT count(*) AS n FROM zz_ways').get().n} made-up things.\`, which: 'zz' }] }`;
fs.writeFileSync(`${dir}/package.json`, JSON.stringify({ ...p, version }));
const was = fs.readFileSync(f, 'utf8'), now = was.replace('...squareMigrations];', () => `...squareMigrations, ['zz-ways', 'CREATE TABLE zz_ways(x INTEGER) STRICT'${back === 'back' ? way : ''}]] as any[];`);
if (now === was) process.exit(1);
fs.writeFileSync(f, now);
EOF2
$P cp fakes/step.mjs "$SD:/home/owner/step.mjs"
R 'chown owner: /home/owner/step.mjs'
U "cp -r src-key src-w && cp -r src-key src-w0 && $N step.mjs src-w 0.2.0-test.30 back && $N step.mjs src-w0 0.2.0-test.31 none"
U 'cp .fake-systemd/tensorsquare.service.pid pid.before; tensorsquare upgrade /home/owner/src-w0 > none.log 2>&1'; rc=$?
check "a version whose steps could not be undone is not let near the data: tried on a copy, refused, and the app was never stopped" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && grep -q \"tried on a copy.*zz-ways cannot be undone.*Nothing was changed\" none.log && cmp -s pid.before .fake-systemd/tensorsquare.service.pid && ! ls -d .tensorsquare/data/.trial-* .tensorsquare/releases/0.2.0-test.31-* 2>/dev/null'"
U 'tail -2 none.log' | sed 's/^/    | /'
U 'tensorsquare upgrade /home/owner/src-w > w.log 2>&1; grep "copy of your data" w.log' | sed 's/^/    | /'
check "one whose steps can be undone is tried on a copy and installed" bash -c "$P exec $SD grep -q 'it works, there and back' /home/owner/w.log"
check "and runs" is_version 30
sql "INSERT INTO zz_ways VALUES(7)" > /dev/null
sql "UPDATE settings SET value = '2' WHERE key = 'mark:trial'" > /dev/null
newer() { is_version 30 && U '! [ -e .tensorsquare/upgrade.journal ] && ! [ -e .tensorsquare/data/backups/.pinned ]' && same "$(sql 'SELECT x FROM zz_ways')$(sql "SELECT value FROM settings WHERE key = 'mark:trial'")" '[{"x":7}][{"value":"2"}]'; }
older() { is_version 5 && U '! [ -e .tensorsquare/upgrade.journal ]' && same "$(sql "SELECT count(*) AS n FROM sqlite_master WHERE name = 'zz_ways'")$(sql "SELECT count(*) AS n FROM migrations WHERE id = 'zz-ways'")$(sql "SELECT value FROM settings WHERE key = 'mark:trial'")" '[{"n":0}][{"n":0}][{"value":"2"}]'; }
CUT_AT="go-back 0.2.0-test.5 --yes"
for at in "stopping 1" "undoing 1" "linking 1" "linking 2"; do
  cut - $at; boot
  check "the power goes at \"$at\" of going back: the newer version is back by itself, with everything in it" newer
done
CUT_AT=
U 'echo step=undoing > .no-room; tensorsquare go-back 0.2.0-test.5 --yes > full.log 2>&1'; rc=$?
U 'rm -f .no-room'
check "a disk that is full in the middle of going back: undone, and it says why, and that nothing was done to the data" bash -c "[ $rc != 0 ] && $P exec $SD grep -q '^Stopped: .*is the disk full.*Nothing was done to your data' /home/owner/full.log"
U 'grep ^Stopped full.log' | sed 's/^/    | /'
check "and the newer version answers with everything in it" newer
U 'touch "$(ls -d .tensorsquare/releases/0.2.0-test.5-*)/FAIL_START"; tensorsquare go-back 0.2.0-test.5 --yes > nostart.log 2>&1'; rc=$?
U 'rm -f .tensorsquare/releases/0.2.0-test.5-*/FAIL_START; tail -3 nostart.log' | sed 's/^/    | /'
check "an older version that does not start any more: the newer one stays, and that one is kept all the same" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && grep -q \"^Stopped: version 0.2.0-test.5 did not start, .*Your data was put back from the backup made just before, .*tsbk\\. What works by itself is off now\" nostart.log && ls -d .tensorsquare/releases/0.2.0-test.5-* > /dev/null'"
check "with everything in it" newer
CUT_AT="go-back 0.2.0-test.5 --yes" cut - starting 1; boot
check "the power goes while the older version starts: it is started again, answers, and stays, without what it has no place for" older
check "the backup from before is kept until the next change, and no night brings the newer one back" U '[ -s .tensorsquare/data/backups/.pinned ] && [ -f ".tensorsquare/data/backups/$(head -1 .tensorsquare/data/backups/.pinned)" ] && grep -q "test.30" .tensorsquare/updates/left.json'
U 'tensorsquare upgrade /home/owner/src-w > w2.log 2>&1'
check "forward again" is_version 30
check "and the backup is let go" U '! [ -e .tensorsquare/data/backups/.pinned ]'
sql "INSERT INTO zz_ways VALUES(8)" > /dev/null
U 'tensorsquare versions | grep -v "^  "' | sed 's/^/    | /'
U 'O=http://127.0.0.1:7777; curl -fsS -b jar $O/api/updates | grep -o "\"versions\":.*" | head -c 600; echo; curl -fsS -b jar "$O/api/wayback?to=0.2.0-test.5" > wb.json; cat wb.json; echo; s="$(sed "s/.*\"seen\":\"\([^\"]*\)\".*/\1/" wb.json)"; curl -fsS -b jar -H content-type:application/json -H "origin: $O" -d "{\"version\":\"0.2.0-test.5\",\"seen\":\"$s\"}" $O/api/updates/back' | sed 's/^/    | /'
check "the app says what goes before anybody presses" U 'grep -q "\"goes\":\[\"1 made-up things\.\"" wb.json'
for _ in $(seq 1 60); do U 'grep -q "\"step\":\"\(done\|failed\)\"" .tensorsquare/updates/state.json' && break; sleep 1; done
check "one press in the app goes back" older
check "the browser is still signed in, and the app says how it ended" U 'curl -fsS -b jar http://127.0.0.1:7777/api/updates | grep -q "\"last\":{\"ok\":null,\"from\":\"0.2.0-test.5\",\"to\":\"0.2.0-test.30\".*\"back\":true"'
check "no more than three others are kept, and nothing is left of the trials" U '[ "$(ls .tensorsquare/releases | wc -l)" -le 4 ] && ! ls -d .tensorsquare/data/.trial-* 2>/dev/null'
# The rest goes on with the version it knows.
U 'sed -i "s/0.2.0-test.2/0.2.0-test.8/" src-good/package.json && tensorsquare upgrade /home/owner/src-good > on.log 2>&1'

# A data folder where the installer or uninstaller cleans up, or a path a reader could split, is refused before anything
# is written. Links are followed first: a link elsewhere that leads into TensorSquare's own folder counts as inside it.
U 'TS_HOME=/home/owner/ts2 TS_DATA=/home/owner/ts2/downloads/d bash src/install.sh > dl.log 2>&1'; rc=$?
check "a data folder inside downloads is refused, and nothing is written" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && grep -q \"cannot be used: it is inside TensorSquare\" dl.log && ! [ -e ts2 ]'"
U 'mkdir -p ts5/releases && ln -s /home/owner/ts5/releases /home/owner/sneaky && TS_HOME=/home/owner/ts5 TS_DATA=/home/owner/sneaky/d bash src/install.sh > sneaky.log 2>&1'; rc=$?
check "a data folder that leads into the releases through a link is refused" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && grep -q \"cannot be used: it is inside TensorSquare\" sneaky.log && ! [ -e ts5/config.env ] && ! [ -e ts5/releases/d ]'"
U 'rm -rf ts5 sneaky'
U 'TS_HOME=/home/owner/ts3 TS_DATA="/home/owner/my data" bash src/install.sh > space.log 2>&1'; rc=$?
check "a data path with a space is refused before anything is saved" bash -c "[ $rc != 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && grep -q \"only letters, numbers\" space.log && ! [ -e ts3 ] && ! [ -e \"my data\" ]'"
U 'cp .tensorsquare/config.env config.keep && echo "TS_NOTE=it is mine" >> .tensorsquare/config.env'
U 'bash src/install.sh > badconf.log 2>&1'; rc=$?
check "a config.env line with a space is reported with its fix, by the installer and the command" bash -c "[ $rc != 0 ] && $P exec -u owner -e PATH=/home/owner/.local/bin:/usr/local/bin:/usr/bin:/bin $SD bash -c 'cd /home/owner && grep -q \"line [0-9]*: TS_NOTE=it is mine\" badconf.log && grep -q \"Fix that line\" badconf.log && ! tensorsquare status > st.log 2>&1 && grep -q \"TS_NOTE=it is mine\" st.log'"
U 'cp config.keep .tensorsquare/config.env'
U 'sha256sum .config/systemd/user/tensorsquare* > units.sha'
U 'TS_HOME=/home/owner/ts4 bash src/install.sh > second.log 2>&1'; rc=$?
check "a second copy for the same user is refused, naming the first, and nothing of the first changes" bash -c "[ $rc != 0 ] && $P exec -u owner -e PATH=/home/owner/.local/bin:/usr/local/bin:/usr/bin:/bin $SD bash -c 'cd /home/owner && grep -q \"belong to the TensorSquare in /home/owner/.tensorsquare\" second.log && ! [ -e ts4 ] && sha256sum -c --quiet units.sha && systemctl --user is-active --quiet tensorsquare.service'"
check "every service file names its installation" U '[ "$(grep -lx "# Installation: /home/owner/.tensorsquare" .config/systemd/user/tensorsquare* | wc -l)" = 4 ]'

U 'tensorsquare uninstall > un1.log 2>&1'; rc=$?
check "uninstall keeps the data and removes the rest" bash -c "[ $rc = 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && [ -f .tensorsquare/data/square.db ] && ! [ -e .tensorsquare/app ] && ! [ -e .local/bin/tensorsquare ] && ! [ -e .config/systemd/user/tensorsquare.service ] && sha256sum -c --quiet before.sha'"
U 'bash src/install.sh > run3.log 2>&1'; rc=$?
check "installing again picks up the same data" bash -c "[ $rc = 0 ] && $P exec $SD grep -q 'Keeping your settings' /home/owner/run3.log && $P exec -u owner $SD bash -c 'ls /home/owner/.tensorsquare/data/backups/*.tsbk >/dev/null'"
# What a backup and a restore leave when they are killed half way goes with the data.
U 'w=.tensorsquare/data/.restore; mkdir -p $w/check-1-abcdef && echo x > $w/check-1-abcdef/check.db && echo x > $w/staging && echo x > $w/journal.json.1.tmp && echo x > .tensorsquare/data/erased.list.1.tmp'
U 'tensorsquare uninstall --delete-data --yes > un2.log 2>&1'; rc=$?
check "uninstall --delete-data leaves nothing" bash -c "[ $rc = 0 ] && $P exec -u owner $SD bash -c 'cd /home/owner && ! [ -e .tensorsquare ] && sha256sum -c --quiet before.sha'"

# Someone else's tensorsquare.service, already running: never started, stopped or reported on as ours.
U 'mkdir -p .config/systemd/user && printf "[Service]\nExecStart=/bin/sleep 1000\n" > .config/systemd/user/tensorsquare.service && systemctl --user start tensorsquare.service'
U 'bash src/install.sh > other.log 2>&1'; rc=$?
check "an install beside a unit that is not ours leaves it alone" bash -c "[ $rc = 0 ] && $P exec $SD grep -q 'was not made by this installer' /home/owner/other.log && $P exec -u owner -e PATH=/home/owner/.local/bin:/usr/bin:/bin $SD bash -c 'cd /home/owner && ! grep -q TensorSquare .config/systemd/user/tensorsquare.service && systemctl --user is-active --quiet tensorsquare.service'"
check "status and stop do not count it as TensorSquare" U 'tensorsquare status | grep -q "none of ours" && tensorsquare stop | grep -qx "It is not running." && systemctl --user is-active --quiet tensorsquare.service'
U 'nohup tensorsquare start --here > here.log 2>&1 &'
sleep 4
check "stop reaches a copy started by hand, checks it is gone, and leaves the other unit running" U 'tensorsquare stop | grep -qx "Stopped." && ! curl -fsS http://127.0.0.1:7777/healthz && systemctl --user is-active --quiet tensorsquare.service'
U 'tensorsquare uninstall --delete-data --yes > un3.log 2>&1'; rc=$?
check "uninstall removes only the marked units and keeps the other one" bash -c "[ $rc = 0 ] && $P exec -u owner -e PATH=/home/owner/.local/bin:/usr/bin:/bin $SD bash -c 'cd /home/owner && [ -f .config/systemd/user/tensorsquare.service ] && ! [ -e .config/systemd/user/tensorsquare-backup.timer ] && systemctl --user is-active --quiet tensorsquare.service'"
U 'systemctl --user stop tensorsquare.service; rm -f .config/systemd/user/tensorsquare.service'

# --- Without systemd ------------------------------------------------------------------------------------------------
$P run -d --name "$PLAIN" "localhost/next-a-ubuntu-plain:$UBUNTU" sleep infinity > /dev/null
V() { $P exec -u owner -w /home/owner -e PATH=/home/owner/.local/bin:/usr/local/bin:/usr/bin:/bin "$PLAIN" bash -c "$1"; }
$P cp "$TGZ" "$PLAIN:/home/owner/app.tgz"
$P exec "$PLAIN" chown owner: /home/owner/app.tgz
V 'tar -xzf app.tgz && mv app src'
# Tailscale with every port the installer would suggest already served by something else.
$P cp fakes/tailscale "$PLAIN:/home/owner/tailscale"
$P exec "$PLAIN" bash -c 'mkdir -p /home/owner/.local/bin && mv /home/owner/tailscale /home/owner/.local/bin/tailscale && chmod 755 /home/owner/.local/bin/tailscale && echo "{\"TCP\":{\"443\":{},\"8444\":{},\"8445\":{},\"8446\":{}}}" > /home/owner/serve.json && chown -R owner: /home/owner'
V 'bash src/install.sh --plan > plan0.log 2>&1'; rc=$?
check "without systemd and without a free port the plan says so, and has no line with sudo" bash -c "[ $rc = 0 ] && $P exec $PLAIN grep -q 'has no background service' /home/owner/plan0.log && $P exec $PLAIN grep -q '8445 and 8446 all serve something else' /home/owner/plan0.log && ! $P exec $PLAIN grep -q 'sudo' /home/owner/plan0.log && ! $P exec $PLAIN test -e /home/owner/.tensorsquare"
# A data folder of its own, given on the first install: every later step must use it.
V 'TS_DATA=/home/owner/mydata bash src/install.sh > run1.log 2>&1'; rc=$?
check "install without systemd exits 0 and says how to start by hand" bash -c "[ $rc = 0 ] && $P exec $PLAIN grep -q 'This machine has no systemd' /home/owner/run1.log && $P exec $PLAIN grep -q 'start --background' /home/owner/run1.log"
check "no free Tailscale port: no command, no address, no undo line" V 'grep -q "no command is suggested" run1.log && ! grep -q "tailscale serve --bg" run1.log && ! grep -q "serve --https=.* off" run1.log && ! grep -q "^TS_PUBLIC_ORIGIN" .tensorsquare/config.env'
check "the data folder given is the one written down and used" V 'grep -qx "TS_DATA=/home/owner/mydata" .tensorsquare/config.env && [ -f mydata/keys/backup.key ] && ! [ -e .tensorsquare/data ]'
V 'tail -12 run1.log' | sed 's/^/    | /'
V 'nohup tensorsquare start --here > ts.log 2>&1 &'
sleep 4
check "started by hand, it answers and gives a pairing code" V 'curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok && tensorsquare pair --code-only | grep -Eq "^[A-Z2-9]{5}-[A-Z2-9]{5}$"'
check "status, backup and the running check use that data folder" V 'tensorsquare status | grep -q "Data: *\/home\/owner\/mydata" && tensorsquare backup | grep -q mydata/backups && [ -f mydata/square.db ] && [ -f mydata/backups/erased.list ]'
check "start refuses while it already runs by hand" V 'out="$(timeout 20 tensorsquare start 2>&1)"; [ $? = 1 ] && grep -q "already running" <<< "$out"'
V 'cp -r src src-held && sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"0.2.0-test.6\"/" src-held/package.json'
V 'tensorsquare upgrade /home/owner/src-held > held.log 2>&1'; rc=$?
check "an upgrade is refused while a copy started by hand holds the data folder, and nothing changes" bash -c "[ $rc != 0 ] && $P exec -u owner $PLAIN bash -c 'cd /home/owner && grep -q \"running by hand with this data folder\" held.log && ! readlink .tensorsquare/app | grep -q test.6 && ! [ -e .tensorsquare/upgrade.journal ] && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok'"
V 'rm -rf src-held && b="$(ls mydata/backups/*.tsbk | tail -1)" && tensorsquare restore "$b" --yes > handrestore.log 2>&1'; rc=$?
check "a restore stops a copy started by hand, says it stays stopped, and how to start it" bash -c "[ $rc = 0 ] && $P exec -u owner $PLAIN bash -c 'cd /home/owner && grep -q \"stays stopped\" handrestore.log && grep -q \"tensorsquare start --background\" handrestore.log && ! curl -fsS http://127.0.0.1:7777/healthz'"
V 'timeout 50 tensorsquare start --background > ts1b.log 2>&1'; rc=$?
check "started in the background without a service: the command ends, and it goes on answering" bash -c "[ $rc = 0 ] && $P exec -u owner $PLAIN bash -c 'cd /home/owner && grep -q \"without a background service\" ts1b.log && sleep 1 && curl -fsS http://127.0.0.1:7777/healthz | grep -qx ok'"
check "tensorsquare stop reaches a copy started by hand" V 'tensorsquare stop | grep -qx "Stopped." && ! curl -fsS http://127.0.0.1:7777/healthz'
# An upgrade with that data folder backs up the live database there before switching.
V 'cp -r src src-up && sed -i "s/\"version\": \"[^\"]*\"/\"version\": \"0.2.0-test.5\"/" src-up/package.json && n=$(ls mydata/backups/*.tsbk | wc -l) && echo "$n" > n.before'
V 'tensorsquare upgrade /home/owner/src-up > up.log 2>&1'; rc=$?
check "an upgrade with its own data folder backs that folder up first" bash -c "[ $rc = 0 ] && $P exec -u owner $PLAIN bash -c 'cd /home/owner && [ \$(ls mydata/backups/*.tsbk | wc -l) -gt \$(cat n.before) ] && readlink .tensorsquare/app | grep -q test.5 && ! [ -e .tensorsquare/data ]'"
# A clean recovery says so on screen.
check "a restore with no erased list anywhere says what that means" V 'mkdir -p nm alone && cp "$(ls mydata/backups/*.tsbk | tail -1)" alone/ && TS_DATA=/home/owner/nm TS_BACKUP_KEY=/home/owner/mydata/keys/backup.key .tensorsquare/node/bin/node --disable-warning=ExperimentalWarning .tensorsquare/app/bin/cli.ts restore alone/*.tsbk | grep -q "No whole history of this backup was found"'
# A restore that was cut off: nothing may start until it is finished.
check "start refuses while a restore is cut off" V 'mkdir -p mydata/.restore && echo "{\"v\":2,\"from\":\"/x.tsbk\"}" > mydata/.restore/journal.json && ! tensorsquare start --here > cut.log 2>&1 && grep -q "restore was cut off" cut.log && rm mydata/.restore/journal.json'
check "the demo starts with made-up data" V '(timeout 100 tensorsquare demo > demo.log 2>&1 &) ; for i in $(seq 160); do curl -fsS -o /dev/null http://127.0.0.1:7790/ 2>/dev/null && break; sleep .5; done; curl -fsS -o /dev/null http://127.0.0.1:7790/ && grep -q "example data" demo.log; rc=$?; [ $rc = 0 ] || { echo "after $i looks:"; tail -20 demo.log; ps axo pid,etimes,args | tail -8; }; pkill -f "[s]rc/demo.ts"; exit $rc'
V 'cd src && ~/.tensorsquare/node/bin/node --test --test-reporter=spec test/*.test.ts > ../tests.log 2>&1'; rc=$?
check "the app's own tests pass on Linux, none skipped" bash -c "[ $rc = 0 ] && $P exec $PLAIN grep -q 'skipped 0' /home/owner/tests.log"
V 'grep -E "✖|ℹ (pass|fail|skipped)" tests.log' | sed 's/^/    | /'
V 'nohup tensorsquare start --here > ts2.log 2>&1 &'
sleep 4
# Files of the owner's own inside TensorSquare's folders, and unit files of ours with no service manager to tell.
V 'echo mine > mydata/my-notes.txt && echo todo > mydata/backups/todo.txt && echo key > mydata/keys/my-ssh-key && mkdir -p mydata/files/mine && echo x > mydata/files/mine/x'
# Two name this installation; the timer was made before units named theirs, so it goes with the service beside it.
V 'mkdir -p .config/systemd/user && for u in tensorsquare.service tensorsquare-backup.service; do printf "# Made by the TensorSquare installer.\n# Installation: /home/owner/.tensorsquare\n" > .config/systemd/user/$u; done && echo "# Made by the TensorSquare installer." > .config/systemd/user/tensorsquare-backup.timer'
V 'tensorsquare uninstall --delete-data --yes > un.log 2>&1'; rc=$?
V 'cat un.log' | sed 's/^/    | /'
check "uninstalling stops a copy started by hand, deletes only what it made and lists what it left" bash -c "[ $rc = 0 ] && $P exec -u owner $PLAIN bash -c '! curl -fsS http://127.0.0.1:7777/healthz && cd /home/owner && [ \"\$(find mydata .tensorsquare -type f 2>/dev/null | sort | tr \"\\n\" \" \")\" = \"mydata/backups/todo.txt mydata/files/mine/x mydata/keys/my-ssh-key mydata/my-notes.txt \" ] && grep -q \"Left in place\" un.log && grep -q mydata/keys/my-ssh-key un.log'"
check "with no service manager, our unit files go anyway and it says what it could not tell" V '! ls .config/systemd/user/tensorsquare* 2>/dev/null && grep -q "could not be reached" un.log'

clear_away
[ "${KEEP_IMAGES:-}" = 1 ] || $P rmi -f "localhost/next-a-ubuntu-sd:$UBUNTU" "localhost/next-a-ubuntu-plain:$UBUNTU" > /dev/null
echo
echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
