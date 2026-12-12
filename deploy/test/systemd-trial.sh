#!/usr/bin/env bash
# A trial of deploy/recovery.sh under systemd, as root, that never touches a running Square (a3-qc, class D). Made-up
# data only. Every name it creates carries this run's random token (units tsq<token>@, Squares a3t<token> and
# a3d<token>, the code copy trial-<token>-src), so a collision with anything else is impossible; what it created is
# found by listing the watched folders before and after (the journal), and cleanup removes exactly that.
#   TRIAL_FROM=<repository> bash deploy/test/systemd-trial.sh <release.env>   run; removes everything it made at the end
#   bash deploy/test/systemd-trial.sh --cleanup <token>                   remove what an interrupted run left
#   TRIAL_PORT_A (7730), TRIAL_PORT_B (7733): each Square uses three ports. The root is /srv/tensorsquare, as
#   install.sh's and recovery.sh's (QC-j1-r7-26: no other root is taken).
# QC-j1-r6-31, QC-j1-r7-1 = o4, -o5 (T1): the trial qualifies the release its release.env names and nothing else: the
# commit's own files (its archive, from TRIAL_FROM's objects, never a replacement of them: refs/replace refused and
# git run with --no-replace-objects, which sudo's cleared environment can't drop), built in the trial's own copy with
# the toolchain's pnpm; nothing of TRIAL_FROM's work tree or its build is used. All checked before anything is made.
# QC-j1-r7-25: no trial Square calls an outside service: its settings are written before install.sh (which keeps a file
# that is there) with public timestamps off, checked before it starts.
set -uo pipefail
TS=/srv/tensorsquare
NODE=$TS/toolchain/node/bin/node
here=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
# QC-j1-r9-14 = o2: the recovery scratch root too (a recovery child killed with its set open leaves the trial Square's
# keys there, under work.tsq<token>... or restore.tsq<token>...).
SCR="$TS/cutover/state/scratch"
WATCH=(/etc/systemd/system /run/systemd/system "$TS" "$TS/keys" "$TS/config" "$TS/config/bank" "$TS/offsite" "$TS/cutover/state" "$SCR"
  /var/lib/private/tensorsquare /var/lib/private/tensorsquare-bank /var/lib/tensorsquare /var/lib/tensorsquare-bank /run/tensorsquare-hold /var/lib/tensorsquare-hold
  /var/lib/systemd/timers)
# The shared trial helpers (drill-lib.sh, consult 2 T2), on the host's own root.
listing() { trial_listing / "$1" "${WATCH[@]}"; }
cleanup_token() { trial_cleanup / "$1" "$TS/cutover/state/trial-$1.journal" "${WATCH[@]}"; }
# QC-j1-r8-30: one lock per run, outside the watched folders, held by the run and every child it starts (a build left
# running after its parent was killed included); --cleanup takes it first, so it never removes from under a run.
# QC-j1-r9-16: on fd 200, which recovery.sh, promote.sh and cutover.sh never open (they take their own locks on 6 to 9,
# which would drop the trial's in that child).
lock_of() { echo "/run/lock/tensorsquare-trial-$1.lock"; }
# QC-j1-r9-14 = o2: the scratch root goes with the trial that made it (its mark carries the token), only if empty.
scratch_made() { echo "$TS/cutover/state/trial-$1.made-scratch"; }
scratch_gone() { if [ -n "$1" ]; then rmdir "$SCR" 2> /dev/null || true; fi; }
if [ "${1:-}" = --cleanup ]; then
  [ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
  . "$here/drill-lib.sh"
  tok=${2:?usage: --cleanup <token>}
  trial_token_ok "$tok" || exit 2
  exec 200> "$(lock_of "$tok")" || { echo "couldn't open the lock of trial $tok: nothing removed" >&2; exit 1; }
  flock -n 200 || { echo "a run of trial $tok (or a step it started) is still going: nothing removed. Wait for it to end, then run --cleanup again" >&2; exit 1; }
  made=; [ ! -e "$(scratch_made "$tok")" ] || made=1
  cleanup_token "$tok"; rc=$?
  [ "$rc" != 0 ] || scratch_gone "$made"
  rm -f "$(lock_of "$tok")"
  exit $rc
fi

FROM=${TRIAL_FROM:?TRIAL_FROM: the repository holding the release}
# QC-j1-r10-6: the release file resolved once and read once; the run's own copy of it is what everything after uses.
REL=$(readlink -f -- "${1:?usage: TRIAL_FROM=<repository> bash deploy/test/systemd-trial.sh <release.env>}") || { echo "no release file at $1: nothing made" >&2; exit 1; }
rel_text=$(tr -d '\r' < "$REL") || { echo "couldn't read $REL: nothing made" >&2; exit 1; }
commit=$(printf '%s\n' "$rel_text" | sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p')
[ "${#commit}" = 40 ] || { echo "$REL names no release (RELEASE_COMMIT=<full commit>): nothing made" >&2; exit 1; }
owner=$(stat -c %U "$FROM") || { echo "no repository at $FROM: nothing made" >&2; exit 1; }
as_owner() { if [ "$(id -un)" = "$owner" ]; then "$@"; else sudo -u "$owner" "$@"; fi; }
og() { as_owner git --no-replace-objects -C "$FROM" "$@"; }
rr=$(og for-each-ref refs/replace) || { echo "$FROM isn't a repository git can read: nothing made" >&2; exit 1; }
[ -z "$rr" ] || { echo "$FROM holds replaced objects (refs/replace), so the commit could show another tree: use a fresh clone. Nothing made" >&2; exit 1; }
[ "$(og cat-file -t "$commit" 2> /dev/null)" = commit ] || { echo "$FROM doesn't hold the release $commit: nothing made" >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
H=$(cd "$here/../.." && pwd -P)
hown=$(stat -c %U "$H") || { echo "couldn't tell who owns $H: nothing made" >&2; exit 1; }
. "$here/drill-lib.sh"
TOK=$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')
export TS_UNIT_PREFIX="tsq$TOK"
A="a3t$TOK"; APORT=${TRIAL_PORT_A:-7730}
B="a3d$TOK"; BPORT=${TRIAL_PORT_B:-7733}
C="$TS/trial-$TOK-src"
trial_ports_free $APORT $((APORT + 1)) $((APORT + 2)) $BPORT $((BPORT + 1)) $((BPORT + 2)) >&2 || exit 1
held=$(listing "$TOK") || { echo "couldn't list what carries $TOK: nothing made" >&2; exit 1; } # QC-j1-r5-27
[ -z "$held" ] || { echo "something already carries $TOK" >&2; exit 1; }
exec 200> "$(lock_of "$TOK")" && flock -n 200 || { echo "couldn't take the lock of trial $TOK: nothing made" >&2; exit 1; }
# QC-j1-r10-o2: a signal ends the run through its EXIT path, once the step under way has ended (bash runs the trap after
# its foreground child), never under it; and the run never removes the lock file (--cleanup does, holding it), so a
# step still holding fd 200 keeps the same file locked.
trap 'DRILL_FAILED=1; exit 143' INT TERM HUP
JOURNAL="$TS/cutover/state/trial-$TOK.journal"
# QC-j1-r7-23: the journal made, and every append, checked.
{ [ -d "$TS/cutover/state" ] || install -d -m 0700 "$TS/cutover/state"; } && (umask 077 && : > "$JOURNAL") || { echo "couldn't make the journal $JOURNAL: nothing made" >&2; exit 1; }
# QC-j1-r6-22 = o9: every journal step is checked (a failed one fails the run), and the run's exit carries the
# cleanup's status: never 0 with something left.
journal() { local l; l=$(listing "$TOK") || { echo "couldn't list what carries $TOK for the journal" >&2; DRILL_FAILED=1; return 2; }; [ -z "$l" ] || printf '%s\n' "$l" >> "$JOURNAL" || { echo "couldn't write the journal" >&2; DRILL_FAILED=1; return 2; }; }
made_scr=
trap 'rc0=$?; journal; cleanup_token "$TOK"; rc=$?; [ "$rc" != 0 ] || scratch_gone "$made_scr"; [ "$rc0" = 0 ] && [ "$rc" = 0 ] && [ "$DRILL_FAILED" = 0 ]; exit $?' EXIT
# QC-j1-r6-33: the run's private folder sits beside the journal and carries the token, so --cleanup removes it too.
LOG=$(mktemp); W="$TS/cutover/state/trial-$TOK.work"; install -d -m 0700 "$W" || exit 1
journal || exit 1
# QC-j1-r9-14 = o2, QC-j1-r10-15 = o3: the recovery scratch root, if missing, made after the lock and the journal and
# marked as the trial's first (the mark carries the token), so a kill at any point leaves it recorded.
if [ ! -e "$SCR" ]; then
  made_scr=1
  (umask 077 && : > "$(scratch_made "$TOK")") && install -d -o root -g root -m 0700 "$SCR" || { echo "couldn't make $SCR" >&2; exit 1; }
fi
# QC-j1-r9-18, QC-j1-r10-6: the trial's own clone is the release too (its scripts run as root), preflighted as its
# owner against the run's own copy of the release file (root's, read only, carrying the token).
RELC="$TS/trial-$TOK.release"
(umask 022 && printf '%s\n' "$rel_text" > "$RELC") && chmod 0444 "$RELC" || { echo "couldn't keep the release file" >&2; exit 1; }
journal || exit 1
sudo -u "$hown" sh -c 'cd "$1" && sh deploy/preflight.sh "$2"' sh "$H" "$RELC" > /dev/null || { echo "the trial's own clone ($H) isn't the release (above): run the trial from a clean checkout of it" >&2; exit 1; }
echo "== trial $TOK (the release $commit)"

# QC-j1-r8-14 = o1, QC-j1-r9-18, -19: the copy is the commit's own build.sh's export, run as the repository's owner in
# TRIAL_FROM, into a folder carrying the token (journaled, so --cleanup finds it after a kill): the commit's archive
# checked against its tree, so whatever an attribute or a setting outside the commit changed is refused. Root's from
# the move on, it is checked again where it lands (--check, as the owner, who can no longer change it) before any
# build: only the commit's own files (never an untracked file of a work tree, which may be a local secret), built in
# this copy by the toolchain's pnpm with the trial's own home, cache and store (all under its work folder).
X="$TS/trial-$TOK-x"
# QC-j1-r10-8, -16: build.sh is root's own copy of the commit's (never a file the owner could change), read by the
# owner's shell from stdin; its temporary folder sits in the token's folder.
install -d -o "$owner" -m 0700 "$X" "$X/tmp" || { echo "couldn't make $X for the export" >&2; exit 1; }
journal || exit 1
og show "$commit:deploy/container/build.sh" > "$W/build.sh" || { echo "couldn't take the release's own build.sh" >&2; exit 1; }
as_owner env TMPDIR="$X/tmp" sh -c 'cd "$1" && shift && exec sh -s -- "$@"' sh "$FROM" --export "$commit" "$X/src" < "$W/build.sh" > /dev/null || { echo "the release's files aren't its commit's tree as exported (build.sh, above): nothing built" >&2; exit 1; }
mv "$X/src" "$C" || { echo "the release's files couldn't be moved into $C" >&2; exit 1; }
chown -R root:root "$C" && chmod -R a+rX,go-w "$C" || { echo "couldn't make $C root's" >&2; exit 1; }
journal || exit 1
as_owner env TMPDIR="$X/tmp" sh -c 'cd "$1" && shift && exec sh -s -- "$@"' sh "$FROM" --check "$commit" "$C" < "$W/build.sh" > /dev/null || { echo "$C isn't the commit's tree where it landed (build.sh, above): nothing built" >&2; exit 1; }
rm -rf "$X"
build_copy() {
  ( cd "$C" && . "$TS/toolchain/env.sh" && export HOME="$W/home" XDG_CACHE_HOME="$W/cache" XDG_DATA_HOME="$W/data" XDG_STATE_HOME="$W/state" npm_config_cache="$W/npm-cache" \
      && install -d -m 0700 "$HOME" && pnpm install --frozen-lockfile --store-dir "$W/store" && pnpm build ) > "$W/build.log" 2>&1 || { tail -20 "$W/build.log"; return 1; }
  [ -f "$C/apps/square-server/dist/cli.js" ] || { echo "the build made no apps/square-server/dist/cli.js"; return 1; }
}
build_copy >&2 || { echo "the release's own build failed in $C" >&2; exit 1; }
chown -R root:root "$C"; chmod -R a+rX,go-w "$C"
# The trial Squares' settings, as install.sh renders them (it keeps a file that is there), with public timestamps off.
settings_for() { # settings_for <handle> <port>
  [ -d "$TS/config" ] || install -d -o root -g tensorsquare -m 0750 "$TS/config" || return 1
  sed -e "s/^TS_HANDLE=.*/TS_HANDLE=$1/" -e "s#^TS_DATA_DIR=.*#TS_DATA_DIR=/var/lib/tensorsquare/$1#" \
      -e "s/^TS_PORT=.*/TS_PORT=$2/" -e "s#^TS_PUBLIC_URL=.*#TS_PUBLIC_URL=http://127.0.0.1:$2#" \
      -e "s#^TS_BANK_ADMIN_URL=.*#TS_BANK_ADMIN_URL=http://127.0.0.1:$(($2 + 2))/#" -e "s#^TS_BANK_MCP_URL=.*#TS_BANK_MCP_URL=http://127.0.0.1:$(($2 + 1))/mcp#" \
      -e "s#^TS_TIMESTAMPS=.*#TS_TIMESTAMPS=off#" -e "s#/srv/tensorsquare/src#$C#g" \
      "$C/deploy/instance.env.example" > "$TS/config/$1.env" || return 1
  chown root:tensorsquare "$TS/config/$1.env" && chmod 0640 "$TS/config/$1.env" || return 1
  journal || return 1
  grep -qx 'TS_TIMESTAMPS=off' "$TS/config/$1.env" || { echo "STOP: timestamps not off for $1" >&2; return 1; }
}
settings_for "$A" "$APORT" && settings_for "$B" "$BPORT" || { echo "the trial Squares' settings couldn't be written: nothing started" >&2; exit 1; }

# The units run the copy from their first start (install.sh renders them for a trial: consult 2 T1). Checked before
# they are trusted: no installed unit of this trial names the live code root.
runs_candidate() { ! grep -l "$TS/src" /etc/systemd/system/"$TS_UNIT_PREFIX"*@.service; }
healthy() { local i; for i in $(seq 1 90); do [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/healthz")" = 200 ] && return 0; sleep 1; done; return 1; }
json() { "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=new Function("o","return o."+process.argv[1])(JSON.parse(s));process.stdout.write(v===undefined?"":String(v))})' "$1"; }
totp() { "$NODE" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=require("crypto");const A="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";let b="";for(const ch of s.trim().replace(/=+$/,""))b+=A.indexOf(ch).toString(2).padStart(5,"0");const k=Buffer.from(b.match(/.{8}/g).map(x=>parseInt(x,2)));const t=Buffer.alloc(8);t.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));const h=c.createHmac("sha1",k).update(t).digest();const o=h[19]&15;console.log(String((h.readUInt32BE(o)&0x7fffffff)%1e6).padStart(6,"0"))})'; }
next_window() { sleep $(( 31 - $(date +%s) % 30 )); }
post() { curl -s --max-time 30 -o "$W/r" -w '%{http_code}' -X POST -H 'content-type: application/json' -H "origin: $1" "${@:4}" --data-binary "@$3" "$1$2"; }
cli() { local h=$1; shift; TS_SRC=$C bash -c '. "$0/deploy/transient.sh"; square_backup_props "$TS_UNIT_PREFIX" "$1" && shift && exec systemd-run --quiet --collect --wait --pipe "${UNIT_PROPS[@]}" '"$NODE"' "$0/apps/square-server/dist/cli.js" "$@"' "$C" "$h" "$@"; }
rec() { TS_SRC=$C bash "$C/deploy/recovery.sh" "$@"; }

# 1. A: installed, run from the copy; an owner and an agent.
install_a() { TS_SRC=$C bash "$C/deploy/install.sh" "$A" "$APORT" > /dev/null && runs_candidate && journal && healthy "$APORT"; }
check trial.a.installed-healthy install_a
UA="http://127.0.0.1:$APORT"
owner_agent() {
  cli "$A" owner:invite > "$W/inv" 2>&1
  grep -oE '#[A-Za-z0-9_-]{20,}' "$W/inv" | head -1 | tr -d '#' > "$W/token"; rm -f "$W/inv"
  printf '{"token":"%s"}' "$(cat "$W/token")" > "$W/b"; [ "$(post "$UA" /api/v1/setup/begin "$W/b")" = 200 ] || return 1
  json totp_secret < "$W/r" > "$W/secret"
  printf '{"token":"%s","username":"trialowner","password":"a made-up passphrase 1","code":"%s"}' "$(cat "$W/token")" "$(totp < "$W/secret")" > "$W/b"
  [ "$(post "$UA" /api/v1/setup/finish "$W/b")" = 200 ] || return 1
  next_window
  printf '{"password":"a made-up passphrase 1","code":"%s"}' "$(totp < "$W/secret")" > "$W/b"
  [ "$(post "$UA" /api/v1/session "$W/b" -c "$W/jar")" = 200 ] || return 1
  printf 'x-csrf-token: %s\n' "$(json csrf < "$W/r")" > "$W/csrf.h"
  echo '{"name":"Trial agent","vendor":"example"}' > "$W/b"
  [ "$(post "$UA" /api/v1/agents "$W/b" -b "$W/jar" -H "@$W/csrf.h")" = 200 ] || return 1
  json 'agent.id' < "$W/r" > "$W/agent"; printf 'authorization: Bearer %s\n' "$(json key < "$W/r")" > "$W/agent.h"
}
# QC-j1-r8-16 = o2: each A step needs the one before it; B's needs A's point, and every B step after the restore needs it.
check trial.a.owner-and-agent needs trial.a.installed-healthy owner_agent

# 2. A's key, points and lineage.
install_refused() { ! rec install "$A" > /dev/null 2>&1; }
key_init() { rec key-init "$A" > /dev/null && [ -s "$TS/keys/$A/offsite.key" ] && [ -s "$TS/offsite/$A/lineage.json" ]; }
key_init_twice() { ! rec key-init "$A" > /dev/null 2>&1; }
install_timer() { rec install "$A" > /dev/null && systemctl is-active -q "$TS_UNIT_PREFIX-offsite@$A.timer"; }
run_point() { rec run "$A" > /dev/null && ls "$TS/offsite/$A/"*.tar.gpg > /dev/null; }
check trial.a.install-without-key-refused needs trial.a.owner-and-agent install_refused
check trial.a.key-init needs trial.a.install-without-key-refused key_init
check trial.a.key-init-twice-refused needs trial.a.key-init key_init_twice
check trial.a.install-starts-timer needs trial.a.key-init-twice-refused install_timer
check trial.a.run-makes-point needs trial.a.install-starts-timer run_point
journal || exit 1
BUNDLE=$(ls -1t "$TS/offsite/$A/"*.tar.gpg | head -1)
# QC-j1-r9-21: A's key copied (and compared) by a check of its own, which the changed-key step needs.
key_copied() { cp -a "$TS/keys/$A/offsite.key" "$W/offsite.key" && cmp -s "$TS/keys/$A/offsite.key" "$W/offsite.key"; }
check trial.a.key-copied needs trial.a.run-makes-point key_copied
changed_key_refused() {
  local n; n=$(ls "$TS/offsite/$A/"*.tar.gpg | wc -l)
  chmod 0600 "$TS/keys/$A/offsite.key"; head -c 32 /dev/urandom | base64 | tr -d '\n=' > "$TS/keys/$A/offsite.key"; chmod 0400 "$TS/keys/$A/offsite.key"
  ! rec run "$A" > /dev/null 2>&1; local refused=$?
  install -m 0400 "$W/offsite.key" "$TS/keys/$A/offsite.key" && cmp -s "$W/offsite.key" "$TS/keys/$A/offsite.key" || return 1
  [ $refused = 0 ] && [ "$(ls "$TS/offsite/$A/"*.tar.gpg | wc -l)" = "$n" ]
}
check trial.a.changed-key-refused needs trial.a.key-copied changed_key_refused

# 3. B, a replacement host: the key back, install --no-start, restore, checks, start.
install_b() { TS_SRC=$C bash "$C/deploy/install.sh" "$B" "$BPORT" > /dev/null && runs_candidate && journal && healthy "$BPORT"; }
check trial.b.installed-healthy needs trial.a.changed-key-refused install_b
# QC-j1-r7-24: the key goes to B only once B is installed, and each later step needs the one before it.
key_b() { install -d -m 0700 "$TS/keys/$B" && install -m 0400 "$W/offsite.key" "$TS/keys/$B/offsite.key"; }
check trial.b.key-placed needs trial.b.installed-healthy key_b
no_start() { rec install --no-start "$B" > /dev/null && ! systemctl is-active -q "$TS_UNIT_PREFIX-offsite@$B.timer"; }
check trial.b.install-no-start needs trial.b.key-placed no_start
restore_b() { TS_OFFSITE_KEY="$W/offsite.key" rec restore "$BUNDLE" "$B" > /dev/null && healthy "$BPORT"; }
check trial.b.restore needs trial.b.install-no-start restore_b
still_no_timer() { ! systemctl is-active -q "$TS_UNIT_PREFIX-offsite@$B.timer"; }
check trial.b.restore-leaves-timer-off needs trial.b.restore still_no_timer
journal || exit 1
UB="http://127.0.0.1:$BPORT"
held() { next_window; printf '{"password":"a made-up passphrase 1","code":"%s"}' "$(totp < "$W/secret")" > "$W/b"; [ "$(post "$UB" /api/v1/session "$W/b")" = 403 ] && grep -q 'restored from a recovery point' "$W/r"; }
key_revoked() { local AGENT; read -r AGENT < "$W/agent"; echo '{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"id":"x"}}' > "$W/rpc"; [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "@$W/agent.h" --data-binary "@$W/rpc" "$UB/a2a/agents/$AGENT")" = 401 ]; }
bank_own_restore() { python3 - "/var/lib/private/tensorsquare-bank/$B/data/tensorbank.db" <<'PY'
import json, sqlite3, sys
d = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
assert json.loads(d.execute("SELECT v FROM settings WHERE k = 'restore.last'").fetchone()[0])['credentials'] == 'revoked'
PY
}
# QC-j1-r9-20: B's checks in a line after the restore, each needing the one before.
check trial.b.signin-held needs trial.b.restore-leaves-timer-off held
check trial.b.agent-key-revoked needs trial.b.signin-held key_revoked
check trial.b.bank-own-restore needs trial.b.agent-key-revoked bank_own_restore
start_b() { rec start "$B" > /dev/null && systemctl is-active -q "$TS_UNIT_PREFIX-offsite@$B.timer" && rec run "$B" > /dev/null; }
check trial.b.start-then-point needs trial.b.bank-own-restore start_b
journal || exit 1

rm -rf "$W"
echo "trial $TOK: checks $DRILL_FAILED (log $LOG); the cleanup follows"
exit $DRILL_FAILED
