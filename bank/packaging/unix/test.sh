#!/usr/bin/env bash
# Tests for the Linux/macOS collector package, run on a Linux machine in a throwaway home folder: syntax,
# install layout and permissions, collector.json merging, systemd units (systemd-analyze verify) and macOS plists
# (plistlib), the backup check against built-in samples, a whole backup pull and the AI worker against a fake ssh, and
# the worker's timeout stopping everything it started. No network, no real SSH, nothing outside the temp folder.
#   packaging/unix/test.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp=$(mktemp -d)
# Anything a test left running in the background goes too.
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$tmp"' EXIT
fails=0
pass() { echo "ok   $*"; }
fail() { echo "FAIL $*"; fails=$((fails + 1)); }
check() { local what="$1"; shift; if "$@"; then pass "$what"; else fail "$what"; fi; }

for f in "$here"/*.sh; do check "syntax $(basename "$f")" bash -n "$f"; done
# Every archive carries the licence and its notice (build.sh copies both; QC-pub-17).
check "build.sh puts LICENSE and NOTICE in each archive" grep -q 'cp "$lic/LICENSE" "$lic/NOTICE" "$dir/"' "$here/build.sh"

# A package folder with a stand-in collector.
pkg="$tmp/pkg/tensorbank-collector"
mkdir -p "$pkg"
cp "$here"/*.sh "$here/README.md" "$pkg/"
printf '#!/bin/sh\necho collector "$@" >>"$HOME/collector-ran"\n' >"$pkg/tb-collector-claudecode"
chmod 755 "$pkg"/*.sh "$pkg/tb-collector-claudecode"

# A fake ssh/scp: answers TensorBank's remote commands from files in $FAKE, logs each command.
fake="$tmp/fake"
mkdir -p "$fake/bin" "$fake/srv"
cat >"$fake/bin/ssh" <<'EOF'
#!/usr/bin/env bash
cmd="${@: -1}"
echo "$cmd" >>"$FAKE/ssh.log"
# A hung server: the command never returns.
if [ -e "$FAKE/hang" ]; then sleep 999; exit 1; fi
# One that ignores TERM too (and so does what it runs): only KILL stops it.
if [ -e "$FAKE/hang-hard" ]; then trap '' TERM; sleep 998; exit 1; fi
case "$cmd" in
  *"backup:list --json"*) cat "$FAKE/list.json" ;;
  *"cat /srv/tensorbank/secrets/backup.key"*) cat "$FAKE/key.b64" ;;
  *"mktemp -d /tmp/tbbk-XXXXXX"*) f=$(sed -n 's#.*/nightly/\([^ ]*\) .*#\1#p' <<<"$cmd"); mkdir -p "$FAKE/stage"; cp "$FAKE/srv/$f" "$FAKE/stage/"; echo /tmp/tbbk-abc123 ;;
  *"rm -rf /tmp/tbbk-abc123"*) rm -rf "$FAKE/stage" ;;
  *"backup:mark-pulled"*) echo "${cmd##* }" >>"$FAKE/marked" ;;
  *"work:pending"*) cat "$FAKE/pending.json" ;;
  *) exit 1 ;;
esac
EOF
cat >"$fake/bin/scp" <<'EOF'
#!/usr/bin/env bash
src="${@: -2:1}"; dst="${@: -1}"
echo "$src" >>"$FAKE/scp.log"
cp "$FAKE/stage/${src##*/}" "$dst"
EOF
chmod 755 "$fake/bin/ssh" "$fake/bin/scp"
export FAKE="$fake"

# A backup in TensorBank's format (apps/server/src/backup.ts), made with a random key: header, IV, ciphertext, HMAC.
key_hex=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
printf '%s' "$key_hex" | perl -ne 'print pack("H*", $_)' | base64 >"$fake/key.b64"
make_backup() {
  local out="$1" records="$2" mac_hex
  mac_hex=$(printf 'tensorbank-backup-mac-v1' | openssl dgst -sha256 -mac HMAC -macopt "hexkey:$key_hex" -binary | od -An -tx1 | tr -d ' \n')
  { printf 'TBBK1\n{"v":1,"records":%s}\n' "$records"; head -c 16 /dev/urandom; head -c 4096 /dev/urandom; } >"$out.body"
  { cat "$out.body"; openssl dgst -sha256 -mac HMAC -macopt "hexkey:$mac_hex" -binary <"$out.body"; } >"$out"
  rm -f "$out.body"
}

home="$tmp/home"
mkdir -p "$home/.ssh"
touch "$home/.ssh/key"
echo "vps ssh-ed25519 AAAA" >"$home/.ssh/known"
run_in() { env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS="${TB_TEST_OS:-linux}" "$@"; }

# --- Backup check (a subshell: its failures counted, then reported to the parent) ---
(
  . "$here/tb-common.sh"
  before=$fails
  make_backup "$tmp/good.tbbk" 42
  check "verify: an intact backup gives its record count" test "$(tb_verify_backup "$tmp/good.tbbk" "$fake/key.b64")" = 42
  cp "$tmp/good.tbbk" "$tmp/bad.tbbk"
  printf 'X' | dd of="$tmp/bad.tbbk" bs=1 seek=100 conv=notrunc 2>/dev/null
  check "verify: one changed byte fails" bash -c '. "$3"; ! tb_verify_backup "$1" "$2" 2>/dev/null' _ "$tmp/bad.tbbk" "$fake/key.b64" "$here/tb-common.sh"
  head -c 2000 "$tmp/good.tbbk" >"$tmp/short.tbbk"
  check "verify: a truncated file fails" bash -c '. "$3"; ! tb_verify_backup "$1" "$2" 2>/dev/null' _ "$tmp/short.tbbk" "$fake/key.b64" "$here/tb-common.sh"
  head -c 32 /dev/urandom | base64 >"$tmp/other.key"
  check "verify: another key fails" bash -c '. "$3"; ! tb_verify_backup "$1" "$2" 2>/dev/null' _ "$tmp/good.tbbk" "$tmp/other.key" "$here/tb-common.sh"
  [ "$fails" -eq "$before" ]
) || fails=$((fails + 1))

# --- The lock: one holder at a time, released when the holder ends ---
lockf="$tmp/test.lock"
( . "$here/tb-common.sh"; tb_lock "$lockf" && sleep 3 ) &
holder=$!
sleep 1
check "lock: a second run is refused while held" bash -c '. "$1"; ! tb_lock "$2"' _ "$here/tb-common.sh" "$lockf"
wait "$holder"
check "lock: free once the holder ends" bash -c '. "$1"; tb_lock "$2"' _ "$here/tb-common.sh" "$lockf"

# --- OpenSSH reads the pinned known_hosts path whole, spaces and all ---
if [ -x /usr/bin/ssh ]; then
  (
    mkdir -p "$tmp/sp/my keys" && echo x >"$tmp/sp/my keys/known hosts" && touch "$tmp/sp/key"
    TB_STATE="$tmp/sp"
    . "$here/tb-common.sh"
    printf 'TB_SSH_TARGET=me@vps.example\nTB_SSH_KEY=%s\nTB_SSH_KNOWN_HOSTS=%s\n' "$tmp/sp/key" "$tmp/sp/my keys/known hosts" >"$TB_SSH_ENV"
    tb_load_ssh
    /usr/bin/ssh -G -p "$TB_SSH_PORT" "${TB_SSH_OPTS[@]}" "$TB_SSH_TARGET" </dev/null 2>/dev/null >"$tmp/sp/all"
    grep -i '^userknownhostsfile ' "$tmp/sp/all" >"$tmp/sp/out"
  )
  check "ssh: a known_hosts path with spaces is one file" grep -qxF "userknownhostsfile $tmp/sp/my keys/known hosts" "$tmp/sp/out"
  # Only the pinned file vouches for the server.
  check "ssh: no system-wide known hosts" grep -qxiF 'globalknownhostsfile none' "$tmp/sp/all"
  check "ssh: no DNS fingerprints" grep -qxiF 'verifyhostkeydns false' "$tmp/sp/all"
fi

# --- Install (Linux layout, units written but not loaded) ---
run_in bash "$pkg/install.sh" --ssh-target me@vps.example --ssh-key "$home/.ssh/key" --ssh-known-hosts "$home/.ssh/known" \
  --admin-url https://tensorbank.tail1234.ts.net --no-activate >"$tmp/install.out" 2>&1 || { cat "$tmp/install.out"; fail "install runs"; }
st="$home/.config/TensorBank"
check "install: collector in ~/.local/share/tensorbank" test -x "$home/.local/share/tensorbank/tb-collector-claudecode"
check "install: folders are 0700" test "$(stat -c %a "$home/.local/share/tensorbank")$(stat -c %a "$st")" = 700700
check "install: ssh.env is 0600" test "$(stat -c %a "$st/ssh.env")" = 600
check "install: ssh.env holds the target and admin URL" grep -q '^TB_ADMIN_URL=https://tensorbank.tail1234.ts.net$' "$st/ssh.env"
check "install: collector.json in SSH mode" perl -MJSON::PP -e 'local $/; open my $f, "<", shift; my $c = decode_json(<$f>); exit !($c->{target} eq "me\@vps.example" && grep { $_ eq "StrictHostKeyChecking=yes" } @{$c->{ssh_args}})' "$home/.local/share/tensorbank/collector.json"
units="$home/.config/systemd/user"
check "install: collector and backup timers written" test -f "$units/tensorbank-collector.timer" -a -f "$units/tensorbank-backup-pull.timer"
check "install: no worker unless asked" test ! -e "$units/tensorbank-worker.timer"
check "units: jobs carry the settings folder" grep -qF "Environment=\"TB_STATE=$st\"" "$units/tensorbank-backup-pull.service"
check "units: the collector keeps its checkpoints there" grep -qF "\"--state-dir\" \"$st\"" "$units/tensorbank-collector.service"
check "install: the pair command uses that folder too" bash -c 'env -i HOME="$1" PATH="$2" TB_TEST_OS=linux bash "$3" --no-activate 2>&1 | grep -qF -- "pair --state-dir"' _ "$home" "$fake/bin:/usr/bin:/bin" "$pkg/install.sh"
if command -v systemd-analyze >/dev/null; then
  # System mode: the unit syntax is the same, and it needs no user session.
  check "units: systemd-analyze verify" systemd-analyze verify "$units"/tensorbank-*.timer "$units"/tensorbank-*.service
fi

# A paired device keeps its mode, server and token through a reinstall.
perl -MJSON::PP -e 'print encode_json({mode => "device", server_url => "http://100.64.1.2:7412", device_token_file => "/x/device-a.token", ssh_exe => "old"})' >"$home/.local/share/tensorbank/collector.json"
run_in bash "$pkg/install.sh" --ssh-target me@vps.example --ssh-key "$home/.ssh/key" --ssh-known-hosts "$home/.ssh/known" --no-activate >/dev/null 2>&1
check "install: a paired device stays paired" perl -MJSON::PP -e 'local $/; open my $f, "<", shift; my $c = decode_json(<$f>); exit !($c->{mode} eq "device" && $c->{server_url} =~ /100\.64/ && $c->{device_token_file} eq "/x/device-a.token" && $c->{target})' "$home/.local/share/tensorbank/collector.json"

# Worker units carry the connection name exactly, whatever it holds (systemd quoting).
printf '#!/bin/sh\nexit 0\n' >"$fake/bin/claude"
chmod 755 "$fake/bin/claude"
run_in bash "$pkg/install.sh" --worker claude --worker-connection "Juno's 100% \$HOME \\ Codex" --worker-minutes 15 --no-activate >/dev/null 2>&1 || fail "install --worker runs"
check "worker unit: stop timeout above the worker's clean-up" grep -qx 'TimeoutStopSec=60' "$units/tensorbank-worker.service"
check "units: a whole-run limit" grep -qx 'TimeoutStartSec=75min' "$units/tensorbank-worker.service"
check "worker unit: name quoted for systemd" grep -qF '"--connection" "Juno'"'"'s 100%% $$HOME \\ Codex"' "$units/tensorbank-worker.service"
# A PATH entry holding $ is kept as it is (systemd doesn't expand $ in Environment=).
mkdir -p "$tmp/agent\$tools"
env -i HOME="$home" PATH="$tmp/agent\$tools:$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$pkg/install.sh" --worker claude --no-activate >/dev/null 2>&1 || fail "install with a \$ in PATH"
check "worker unit: PATH with \$ kept" grep -qF "agent\$tools:" "$units/tensorbank-worker.service"
check "worker unit: ...not doubled" bash -c '! grep -qF "agent\$\$tools" "$1"' _ "$units/tensorbank-worker.service"
# Two installs at once: both finish, and the installed files are whole.
run_in bash "$pkg/install.sh" --no-activate >/dev/null 2>&1 &
run_in bash "$pkg/install.sh" --no-activate >/dev/null 2>&1 &
wait
check "install: two at once leave whole files" cmp -s "$pkg/tb-worker.sh" "$home/.local/share/tensorbank/tb-worker.sh"
check "install: no temporary files left" bash -c '! ls -A "$1" | grep -q "^\."' _ "$home/.local/share/tensorbank"
check "install: bad worker names refused" bash -c '! env -i HOME="$1" PATH="$2" TB_TEST_OS=linux bash "$3" --worker claude --worker-connection "a\"b" --no-activate >/dev/null 2>&1' _ "$home" "$fake/bin:/usr/bin:/bin" "$pkg/install.sh"
for bad in 'me@host;rm -rf x' 'me@' '@host' 'me@[::1' 'me@host name'; do
  check "install: SSH target '$bad' refused" bash -c '! env -i HOME="$1" PATH="$2" TB_TEST_OS=linux bash "$3" --ssh-target "$4" --ssh-key "$1/.ssh/key" --ssh-known-hosts "$1/.ssh/known" --no-activate >/dev/null 2>&1' _ "$home" "$fake/bin:/usr/bin:/bin" "$pkg/install.sh" "$bad"
done
# A device on the tailnet with no SSH settings: the admin URL alone is kept, and the launcher opens it without them.
home3="$tmp/home3"; mkdir -p "$home3"
env -i HOME="$home3" PATH="$fake/bin:/usr/bin:/bin" TB_TEST_OS=linux bash "$pkg/install.sh" --no-collector --admin-url https://tensorbank.tail1234.ts.net --no-activate >/dev/null 2>&1 || true
check "install: the admin URL is kept without SSH settings" grep -q '^TB_ADMIN_URL=https://tensorbank.tail1234.ts.net$' "$home3/.config/TensorBank/ssh.env"
check "admin: opens the tailnet URL without SSH settings" bash -c 'env -i HOME="$1" PATH="$2" TB_TEST_OS=linux bash "$1/.local/share/tensorbank/tb-admin.sh" 2>&1 | grep -q "tensorbank.tail1234.ts.net"' _ "$home3" "$fake/bin:/usr/bin:/bin"
check "install: a non-tailnet admin URL refused" bash -c '! env -i HOME="$1" PATH="$2" TB_TEST_OS=linux bash "$3" --admin-url https://evil.example --no-activate >/dev/null 2>&1' _ "$home" "$fake/bin:/usr/bin:/bin" "$pkg/install.sh"
# A codex worker defaults to the Codex connection.
printf '#!/bin/sh\nexit 0\n' >"$fake/bin/codex"
chmod 755 "$fake/bin/codex"
run_in bash "$pkg/install.sh" --worker codex --no-activate >/dev/null 2>&1 || fail "install --worker codex runs"
check "worker unit: codex polls the Codex connection" grep -qF '"--agent" "codex" "--connection" "Codex"' "$units/tensorbank-worker.service"
# Settings that can't be read stop a reinstall, and stay as they were.
echo '{"mode":"device",' >"$home/.local/share/tensorbank/collector.json"
check "install: unreadable collector.json stops it" bash -c '! env -i HOME="$1" PATH="$2" TB_TEST_OS=linux bash "$3" --ssh-target me@vps.example --ssh-key "$1/.ssh/key" --ssh-known-hosts "$1/.ssh/known" --no-activate >/dev/null 2>&1' _ "$home" "$fake/bin:/usr/bin:/bin" "$pkg/install.sh"
check "install: ...and leaves it as it was" grep -qxF '{"mode":"device",' "$home/.local/share/tensorbank/collector.json"
check "install: ...and frees the collector's lock" bash -c '. "$1"; tb_lock "$2"' _ "$here/tb-common.sh" "$home/.config/TensorBank/collector.lock"
rm -f "$home/.local/share/tensorbank/collector.json" # (the macOS install below starts afresh)
run_in bash "$pkg/install.sh" --uninstall --no-activate >/dev/null 2>&1
check "uninstall: schedules gone, files kept" test ! -e "$units/tensorbank-collector.timer" -a -x "$home/.local/share/tensorbank/tb-collector-claudecode"

# --- macOS layout and plists (TB_TEST_OS=macos) ---
TB_TEST_OS=macos run_in bash "$pkg/install.sh" --ssh-target me@vps.example --ssh-key "$home/.ssh/key" --ssh-known-hosts "$home/.ssh/known" \
  --worker claude --worker-connection 'A & <B> "x"' --no-activate >"$tmp/mac.out" 2>&1 || true
check "macOS: bad name (double quote) refused" grep -q 'no double quote' "$tmp/mac.out"
TB_TEST_OS=macos run_in bash "$pkg/install.sh" --ssh-target me@vps.example --ssh-key "$home/.ssh/key" --ssh-known-hosts "$home/.ssh/known" \
  --worker claude --worker-connection 'A & <B>' --no-activate >/dev/null 2>&1 || fail "macOS install runs"
agents="$home/Library/LaunchAgents"
check "macOS: state under Application Support" test -f "$home/Library/Application Support/TensorBank/ssh.env"
for p in collector backup-pull worker; do
  check "macOS: com.tensorbank.$p.plist parses" python3 -c 'import plistlib,sys; d=plistlib.load(open(sys.argv[1],"rb")); assert d["Label"]==sys.argv[2]' "$agents/com.tensorbank.$p.plist" "com.tensorbank.$p"
done
check "macOS: jobs carry the settings folder" python3 -c 'import plistlib,sys; d=plistlib.load(open(sys.argv[1],"rb")); assert d["EnvironmentVariables"]["TB_STATE"]==sys.argv[2], d.get("EnvironmentVariables")' "$agents/com.tensorbank.backup-pull.plist" "$home/Library/Application Support/TensorBank"
check "macOS: ExitTimeOut above the worker's clean-up" python3 -c 'import plistlib,sys; assert plistlib.load(open(sys.argv[1],"rb"))["ExitTimeOut"] >= 45' "$agents/com.tensorbank.worker.plist"
check "macOS: worker name escaped in the plist" python3 -c 'import plistlib,sys; d=plistlib.load(open(sys.argv[1],"rb")); assert d["ProgramArguments"][-1]=="A & <B>", d["ProgramArguments"]' "$agents/com.tensorbank.worker.plist"

# --- A whole backup pull against the fake server ---
srvfile="tensorbank-20261027T083000Z.tbbk"
make_backup "$fake/srv/$srvfile" 7
size=$(wc -c <"$fake/srv/$srvfile" | tr -d ' ')
printf '[{"file":"%s","bytes":%s,"pulled_at":null,"known_good":false},{"file":"../evil","bytes":1}]' "$srvfile" "$size" >"$fake/list.json"
: >"$fake/marked"
run_in bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk" >"$tmp/pull.out" 2>&1 || { cat "$tmp/pull.out"; fail "pull runs"; }
check "pull: copied and verified" cmp -s "$fake/srv/$srvfile" "$home/bk/$srvfile"
check "pull: marked pulled on the server" grep -qx "$srvfile" "$fake/marked"
check "pull: odd names ignored" test ! -e "$home/evil"
check "pull: key stored 0600, never in the log" test "$(stat -c %a "$home/.config/TensorBank/backup.key")" = 600
check "pull: key not in the log" bash -c '! grep -qF "$(cat "$1")" "$2"' _ "$fake/key.b64" "$home/bk/pull.log"
check "pull: staging removed" test ! -e "$fake/stage"

# A folder others can write to, or a log that is a link: refused before anything is written there.
mkdir -p "$home/shared" && chmod 777 "$home/shared"
check "pull: a folder others can write to is refused" bash -c '! "$@" >/dev/null 2>&1' _ env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/shared"
mkdir -p "$home/bkL" && ln -s "$tmp/elsewhere" "$home/bkL/pull.log"
check "pull: a log that is a link is refused" bash -c '! "$@" >/dev/null 2>&1' _ env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bkL"
check "pull: ...and nothing was written through it" test ! -e "$tmp/elsewhere"
# A hung server: the run is stopped at its deadline with everything it started.
touch "$fake/hang"
start=$(date +%s)
run_in env TB_TEST_DEADLINE=3 bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk" >/dev/null 2>&1 || true
check "pull: a hung server stops at the deadline" test $(($(date +%s) - start)) -lt 30
check "pull: ...nothing left running" bash -c '! pgrep -f "[s]leep 999" >/dev/null'
check "pull: ...and the lock is free" bash -c '. "$1"; tb_lock "$2"' _ "$here/tb-common.sh" "$home/bk/pull.lock"
start=$(date +%s)
run_in env TB_TEST_DEADLINE=3 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent claude >/dev/null 2>&1 || true
check "worker: a hung server stops at the deadline" test $(($(date +%s) - start)) -lt 30
check "worker: ...nothing left running" bash -c '! pgrep -f "[s]leep 999" >/dev/null'
rm -f "$fake/hang"
# A hang that ignores TERM, holding the lock: killed once the grace period is over.
touch "$fake/hang-hard"
start=$(date +%s)
run_in env TB_TEST_DEADLINE=2 TB_DEADLINE_GRACE=2 bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk" >/dev/null 2>&1 || true
for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "[s]leep 998" >/dev/null || break; sleep 1; done
check "pull: a hang ignoring TERM is killed after the grace period" bash -c '! pgrep -f "[s]leep 998" >/dev/null'
check "pull: ...within the deadline and grace" test $(($(date +%s) - start)) -lt 30
check "pull: ...and the lock is free" bash -c '. "$1"; tb_lock "$2"' _ "$here/tb-common.sh" "$home/bk/pull.lock"
rm -f "$fake/hang-hard"

# First pulls to two folders at once share the key fetch: both succeed.
rm -f "$home/.config/TensorBank/backup.key"
make_backup "$fake/srv/$srvfile" 7
printf '[{"file":"%s","bytes":%s,"pulled_at":null,"known_good":false}]' "$srvfile" "$(wc -c <"$fake/srv/$srvfile" | tr -d ' ')" >"$fake/list.json"
env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bkA" >/dev/null 2>&1 &
pa=$!
env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bkB" >/dev/null 2>&1 &
pb=$!
okA=0; okB=0
wait "$pa" && okA=1
wait "$pb" && okB=1
check "pull: two first pulls at once both succeed" test "$okA$okB" = 11
check "pull: ...the key stored once, 0600" test "$(stat -c %a "$home/.config/TensorBank/backup.key")" = 600
check "pull: ...no key temp files left" bash -c '! ls "$1"/backup.key.* >/dev/null 2>&1' _ "$home/.config/TensorBank"
# An IPv6 target: stored bare for ssh, bracketed for scp (which splits host:path at the first colon).
run_in bash "$pkg/install.sh" --ssh-target 'me@[2001:db8::1]' --ssh-key "$home/.ssh/key" --ssh-known-hosts "$home/.ssh/known" --no-collector --no-activate >/dev/null 2>&1 || fail "install with an IPv6 target"
check "ipv6: stored bare" grep -qx 'TB_SSH_TARGET=me@2001:db8::1' "$home/.config/TensorBank/ssh.env"
rm -f "$home/bk/$srvfile"
: >"$fake/scp.log"
run_in bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk" >/dev/null 2>&1 || fail "pull over IPv6"
check "ipv6: scp gets [brackets]" grep -q '^me@\[2001:db8::1\]:/tmp/tbbk-abc123/' "$fake/scp.log"
run_in bash "$pkg/install.sh" --ssh-target me@vps.example --ssh-key "$home/.ssh/key" --ssh-known-hosts "$home/.ssh/known" --no-collector --no-activate >/dev/null 2>&1
# A damaged local copy is replaced; a damaged download isn't published.
printf 'X' | dd of="$home/bk/$srvfile" bs=1 seek=200 conv=notrunc 2>/dev/null
run_in bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk" >/dev/null 2>&1
check "pull: a damaged local copy is replaced" cmp -s "$fake/srv/$srvfile" "$home/bk/$srvfile"
rm -f "$home/bk/$srvfile"
printf 'X' | dd of="$fake/srv/$srvfile" bs=1 seek=200 conv=notrunc 2>/dev/null
check "pull: a damaged download fails" bash -c '! "$@" >/dev/null 2>&1' _ env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk"
check "pull: ...and isn't published" test ! -e "$home/bk/$srvfile"
check "pull: no partial left" bash -c '! ls "$1"/*.partial >/dev/null 2>&1' _ "$home/bk"
# A directory where the backup goes: refused, nothing marked.
make_backup "$fake/srv/$srvfile" 7
# (Reported, not fatal, if something published it after all: the rest of the run still says what else holds.)
check "pull: ...still nothing published" test ! -e "$home/bk/$srvfile"
rm -f "$home/bk/$srvfile"
mkdir "$home/bk/$srvfile"
: >"$fake/marked"
check "pull: a directory in the backup's place is refused" bash -c '! "$@" >/dev/null 2>&1' _ env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux bash "$home/.local/share/tensorbank/tb-pull-backups.sh" --dest "$home/bk"
check "pull: ...and not marked pulled" test ! -s "$fake/marked"
rmdir "$home/bk/$srvfile"

# --- The AI worker ---
echo '{"pending":0,"by_task":{}}' >"$fake/pending.json"
cat >"$fake/bin/claude" <<'EOF'
#!/usr/bin/env bash
echo started >>"$HOME/agent-ran"
sleep 300 & wait
EOF
chmod 755 "$fake/bin/claude"
run_in bash "$home/.local/share/tensorbank/tb-worker.sh" --agent claude --connection "Claude Code"
check "worker: nothing pending, no agent" test ! -e "$home/agent-ran"
echo '{"pending":2,"by_task":{"summarise":2}}' >"$fake/pending.json"
start=$(date +%s)
run_in env TB_TEST_TIMEOUT_SECONDS=3 TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent claude --connection "Juno's Codex"
check "worker: agent started when work is pending" test -e "$home/agent-ran"
check "worker: stopped at the timeout" test $(($(date +%s) - start)) -lt 60
check "worker: nothing it started is left" bash -c '! pgrep -f "[s]leep 300" >/dev/null'
check "worker: logged the stop" grep -q 'stopped after' "$home/.config/TensorBank/worker.log"
check "worker: the name reached the server quoted" grep -qF "work:pending 'Juno'\\''s Codex'" "$fake/ssh.log"

# Stopped itself (TERM), the worker stops the agent and everything it started.
# Started directly (not through run_in, a function: in the background that would be a subshell, and $! its PID).
env -i HOME="$home" PATH="$fake/bin:/usr/bin:/bin" FAKE="$fake" TB_TEST_OS=linux TB_TEST_POLL_SECONDS=1 TB_TEST_TIMEOUT_SECONDS=60 \
  bash "$home/.local/share/tensorbank/tb-worker.sh" --agent claude --connection "Claude Code" &
worker=$!
sleep 3
kill -TERM "$worker"
wait "$worker" 2>/dev/null || true # (it exits non-zero: stopped)
check "worker: stopped by a signal, nothing left" bash -c '! pgrep -f "[s]leep 300" >/dev/null'
# An agent that exits leaving a child behind: the child goes too.
cat >"$fake/bin/claude" <<'EOF'
#!/usr/bin/env bash
sleep 301 &
exit 0
EOF
run_in env TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent claude --connection "Claude Code"
check "worker: what the agent left running is stopped" bash -c '! pgrep -f "[s]leep 301" >/dev/null'
# A codex worker asks about the Codex connection.
run_in env TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent codex
check "worker: codex asks about Codex" grep -qF "work:pending 'Codex'" "$fake/ssh.log"
check "worker: the lock is free afterwards" bash -c '. "$1"; tb_lock "$2"' _ "$here/tb-common.sh" "$home/.config/TensorBank/worker.lock"
# The run's token use goes to TensorBank (Model Lab): the counts alone, never the agent's text, where a field's name
# (escaped) doesn't count. Claude Code: input, cache writes and cache reads together; its cost.
cat >"$fake/bin/claude" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"type":"result","subtype":"success","result":"Done. \"input_tokens\": 999 sk-test-not-a-key","total_cost_usd":0.0123,"usage":{"input_tokens":120,"cache_creation_input_tokens":30,"cache_read_input_tokens":50,"output_tokens":40,"server_tool_use":{"web_search_requests":0}},"modelUsage":{"claude-x":{"inputTokens":1}}}'
EOF
run_in env TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent claude --connection "Claude Code"
check "worker: Claude Code's token use reported" grep -qE "work:usage 'Claude Code' claude [0-9T:-]+\.[0-9]{3}Z [0-9T:-]+\.[0-9]{3}Z 200 50 40 0\.01230000$" "$fake/ssh.log"
check "worker: ...nothing of its text" bash -c '! grep -qE "sk-test|999" "$1"' _ "$fake/ssh.log"
check "worker: ...nor kept on disk" test ! -e "$home/.config/TensorBank/usage.txt"
# Codex: every turn's, added up (its input counts the cached input too).
cat >"$fake/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"type":"thread.started"}' '{"type":"item.completed","item":{"text":"\"output_tokens\": 7"}}' \
  '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":60,"output_tokens":9}}' \
  '{"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":10,"output_tokens":3}}'
EOF
run_in env TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent codex
check "worker: Codex's token use reported" grep -qE "work:usage 'Codex' codex [0-9T:-]+\.[0-9]{3}Z [0-9T:-]+\.[0-9]{3}Z 150 70 12 -$" "$fake/ssh.log"
# Stopped at its time limit, it still reports what the agent had finished, as partial.
cat >"$fake/bin/codex" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' '{"type":"turn.completed","usage":{"input_tokens":40,"cached_input_tokens":0,"output_tokens":4}}'
sleep 302 & wait
EOF
run_in env TB_TEST_TIMEOUT_SECONDS=3 TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent codex
check "worker: a timed-out run's usage reported as partial" grep -qE "work:usage 'Codex' codex [0-9T:.-]+Z [0-9T:.-]+Z 40 0 4 - partial$" "$fake/ssh.log"
check "worker: ...nothing left running" bash -c '! pgrep -f "[s]leep 302" >/dev/null'
# An agent whose output has no usage (an older version): nothing is reported.
printf '#!/bin/sh\necho plain text\n' >"$fake/bin/codex"
: >"$fake/ssh.log"
run_in env TB_TEST_POLL_SECONDS=1 bash "$home/.local/share/tensorbank/tb-worker.sh" --agent codex
check "worker: no usage, no report" bash -c '! grep -q "work:usage" "$1"' _ "$fake/ssh.log"

echo
if [ "$fails" -gt 0 ]; then echo "$fails failed"; exit 1; fi
echo "All passed."
