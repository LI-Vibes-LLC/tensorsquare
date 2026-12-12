#!/usr/bin/env bash
# A harness for deploy/recovery.sh restore (end-to-end QC round 2: M2-5, M2-13, M2-23), run as an ordinary user. A copy
# of the script runs in a throwaway folder: its paths moved there, systemd and ownership changes stubbed, the units always
# "healthy", and the drill replaced by copying a prepared, already-opened bundle (the drill itself runs in
# deploy/test/systemd-trial.sh's recovery points). Everything the restore itself does to the files is real. Needs bash and python3.
#   bash deploy/test/restore-harness.sh            all cases; exit 1 if any fails
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${RECOVERY_SH:-$HERE/../recovery.sh}"
. "$HERE/systemd-model.sh"
fails=0
ok() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fails=$((fails + 1)); }

# A world: the stubbed tools, an installed (empty) Square qh and its Bank, and two opened bundles b1 and b2.
world() {
  W=$(mktemp -d); scr="$W/ts/cutover/state/scratch"
  mkdir -p "$W/bin" "$W/deploy" "$W/ts/config/bank" "$W/state/sq/qh" "$W/state/bank/qh/data"
  # systemctl: systemd as deploy/test/systemd-model.sh's model, every state a row of hold.sh's own UNIT_TABLE (J consult
  # 5): the Square, its socket and its worker loaded and running; no timer unit installed. With "timerfail" in
  # $W/systemctl.mode the off-site timer is installed but fails to start (M3-10); with "showfail" no unit's state can be
  # read. Every call is logged in $W/systemctl.log.
  printf '#!/bin/sh\nexit 0\n' > "$W/bin/.tick"; chmod +x "$W/bin/.tick"
  printf '%s\n' tensorsquare@qh.service tensorsquare-worker@qh.service > "$W/units"; echo tensorsquare@qh.socket > "$W/sockets"
  systemd_model "$W" "$HERE/../hold.sh" || exit 2
  mv "$W/bin/systemctl" "$W/bin/systemctl.model"
  for u in tensorsquare@qh.service tensorsquare-worker@qh.service tensorsquare@qh.socket; do echo running > "$W/ust/$u"; done
  cat > "$W/bin/systemctl" <<SH
#!/bin/bash
mode=\$(cat "$W/systemctl.mode" 2>/dev/null)
case "\$1" in
  show) if [ "\$mode" = timerfail ] && [[ "\$*" == *offsite*.timer* ]]; then echo /etc/systemd/system/x.timer; exit 0; fi
    # (fpfail: the Bank backup timer's FragmentPath can't be read)
    if [ "\$mode" = fpfail ] && [[ "\$*" == *FragmentPath*bank-backup@qh.timer* ]]; then exit 1; fi
    if [ "\$mode" = showfail ] && [[ "\$*" == *ActiveState* ]]; then echo "systemctl \$*" >> "$W/systemctl.log"; exit 1; fi
    # (term-at-worker: a TERM to the recovery shell, the parent of the command substitution that reads the worker)
    if [ "\$mode" = term-at-worker ] && [[ "\$*" == *ActiveState*worker* ]]; then echo term >> "$W/run.log"; kill -TERM "\$(ps -o ppid= -p \$PPID | tr -d ' ')"; fi
    # (term-at-lift: a TERM to the recovery shell inside the barrier's lift wait: its flag gone, its drop-in still there)
    if [ "\$mode" = term-at-lift ] && [ ! -e "$W/termed" ] && [[ "\$*" == *ActiveState*tensorsquare@qh.service* ]] && [ ! -e "$W/hold/run/tensorsquare@qh.service" ] && [ -e "$W/dropins/run/tensorsquare@qh.service.d/zz-tensorsquare-hold.conf" ]; then
      : > "$W/termed"; echo term-lift >> "$W/run.log"; kill -TERM "\$(ps -o ppid= -p \$PPID | tr -d ' ')"; fi ;;
  daemon-reload) # (term-at-hold: a TERM to the recovery shell inside hold_units, at its daemon-reload)
    if [ "\$mode" = term-at-hold ] && [ ! -e "$W/termed" ]; then : > "$W/termed"; echo term-hold >> "$W/run.log"; kill -TERM \$PPID; fi ;;
  enable) if [ "\$mode" = timerfail ] && [[ "\$*" == *offsite*.timer* ]]; then exit 1; fi ;;
  # (isactivefail: is-active on the Bank backup timer fails as a read, exit 1)
  is-active) if [ "\$mode" = isactivefail ] && [[ "\$*" == *bank-backup@qh.timer* ]]; then exit 1; fi ;;
  # (term-at-start: a TERM to the recovery shell inside the barrier's restart of the Square)
  start) if [ "\$mode" = term-at-start ] && [ ! -e "$W/termed" ] && [[ "\$*" == *tensorsquare@qh.socket*tensorsquare@qh.service* ]]; then
      : > "$W/termed"; echo term-start >> "$W/run.log"; kill -TERM \$PPID; fi ;;
esac
exec "$W/bin/systemctl.model" "\$@"
SH
  # sync: records how it was asked and the restore's phase then (M3-20).
  cat > "$W/bin/sync" <<SH
#!/bin/bash
p=\$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["phase"])' "$W/ts/cutover/state/tensorsquare-qh.restore.json" 2>/dev/null || echo none)
echo "\$p \$*" >> "$W/sync.log"
if [[ "\$*" == *.partial ]] && [ "\$(cat "$W/kill" 2>/dev/null)" = publish ]; then kill -9 0; fi
SH
  printf '#!/bin/sh\nexit 0\n' > "$W/bin/chown"
  # install without -o/-g (an ordinary user can't give files to root).
  cat > "$W/bin/install" <<'SH'
#!/bin/bash
args=(); skip=0
for a in "$@"; do if [ "$skip" = 1 ]; then skip=0; continue; fi; case "$a" in -o|-g) skip=1;; *) args+=("$a");; esac; done
exec /usr/bin/install "${args[@]}"
SH
  printf 'healthy() { return 0; }\n' > "$W/deploy/health.sh"
  printf 'HOLD_RUN=%s/hold-run\nHOLD_PERSIST=%s/hold\nhold_units() { :; }\nunhold_units() { :; }\nunhold_units_runtime() { :; }\nnot_running() { return 0; }\nis_held() { return 0; }\nlistening() { return 0; }\n' "$W" "$W" > "$W/deploy/hold.sh"
  # (the unit's state as hold.sh itself reads it: the barrier's one reading, J consult 5)
  unit_state_lib "$HERE/../hold.sh" >> "$W/deploy/hold.sh"
  # The transient-unit helpers recovery.sh uses (A3 added the two backup ones, QC-a3-rc-30), and systemd-run: each step
  # it would run as a unit is recorded in $W/run.log; the Bank's restore:apply puts a restored Bank database in place.
  printf 'unit_props() { UNIT_PROPS=(); }\nsquare_backup_props() { UNIT_PROPS=(); }\nbank_backup_props() { UNIT_PROPS=(); }\n' > "$W/deploy/transient.sh"
  # The run's drill (QC-j1-r8-12): the sealed bundle opened into its folder, as the real drill does first (keys in clear),
  # and killed there with "drill" in $W/kill.
  cat >> "$W/deploy/transient.sh" <<SH
run_drill_stub() { install -d -m 0700 "\$2" && gpg_open "\$keys/offsite.key" "\$1" | tar -C "\$2" -xf - && { [ "\$(cat "$W/kill" 2>/dev/null)" != drill ] || kill -9 0; } && echo "drill ok" && echo end; }
SH
  cat > "$W/bin/systemd-run" <<SH
#!/bin/bash
echo "\$*" >> "$W/run.log"
if [ "\$(cat "$W/systemd-run.mode" 2>/dev/null)" = fail ]; then exit 1; fi
u=; for a; do case "\$a" in --unit=*) u=\${a#--unit=};; esac; done; u=\${u%-*}
h=\${u#*-bank-restore-}; [ "\$h" != "\$u" ] || { h=\${u#*-recovery-bank-}; [ "\$h" != "\$u" ] || h=\${u#*-backup-}; }
case "\$*" in
  *restore:apply*) mkdir -p "$W/state/bank/\$h/data" && cp "$W/bank-restored.db" "$W/state/bank/\$h/data/tensorbank.db";;
  *--unit=*-recovery-bank-*backup:run*)
    # (bankbusy: that many tries fail with SQLite's "database is locked"; bankfail: every try fails another way;
    # bankbusy-after: the backup is made, then the run's record fails with the lock, once)
    if [ -e "$W/bankbusy-after" ]; then rm -f "$W/bankbusy-after"; mkdir -p "$W/state/bank/\$h/backups/nightly" && echo made-up > "$W/state/bank/\$h/backups/nightly/tensorbank-\$(date -u +%Y%m%dT%H%M%SZ).tbbk"; echo "SqliteError: database is locked" >&2; exit 1; fi
    if [ -s "$W/bankbusy" ] && [ "\$(cat "$W/bankbusy")" -gt 0 ]; then echo \$(( \$(cat "$W/bankbusy") - 1 )) > "$W/bankbusy"; echo "SqliteError: database is locked" >&2; exit 1; fi
    [ ! -e "$W/bankfail" ] || { echo "Error: the backup key is wrong" >&2; exit 1; }
    [ "\$(cat "$W/kill" 2>/dev/null)" != bank ] || kill -9 0
    [ "\$(cat "$W/kill" 2>/dev/null)" != term-bank ] || { echo term-bank >> "$W/run.log"; kill -TERM \$PPID; }
    # (unreadable-at-bank: the barrier's own flag can't be read by the lift, then a TERM)
    [ "\$(cat "$W/kill" 2>/dev/null)" != rmfail-at-bank ] || { chmod 500 "$W/hold/run"; echo rmfail >> "$W/run.log"; }
    [ "\$(cat "$W/kill" 2>/dev/null)" != unreadable-at-bank ] || { chmod 000 "$W/hold/run/tensorsquare@qh.service"; echo unreadable >> "$W/run.log"; kill -TERM \$PPID; }
    mkdir -p "$W/state/bank/\$h/backups/nightly" && echo made-up > "$W/state/bank/\$h/backups/nightly/tensorbank-\$(date -u +%Y%m%dT%H%M%SZ).tbbk";;
  *--unit=*-backup-*backup:run*)
    mkdir -p "$W/state/sq/\$h/backups/bak_20261125T000000Z_abcdef" && echo made-up > "$W/state/sq/\$h/backups/bak_20261125T000000Z_abcdef/square.db"
    echo '{"verified": true, "id": "bak_20261125T000000Z_abcdef", "created_at": "2026-11-25T00:00:00Z"}';;
esac
exit 0
SH
  # gpg: the real one (its own home here), killed while sealing with "seal" in $W/kill.
  local realgpg; realgpg=$(command -v gpg)
  cat > "$W/bin/gpg" <<SH
#!/bin/bash
if [[ "\$*" == *--symmetric* ]] && [ "\$(cat "$W/kill" 2>/dev/null)" = seal ]; then kill -9 0; fi
GNUPGHOME="$W/gnupg" exec "$realgpg" "\$@"
SH
  install -d -m 0700 "$W/gnupg"
  chmod +x "$W/bin/"*
  local drill='install -d -m 0700 "$scratch" \&\& cp -a "$bundle.d\/." "$scratch\/" \&\& { [ ! -f "$bundle.unreadable" ] || chmod 000 "$scratch\/$(cat "$bundle.unreadable")"; }'
  sed -e 's#^\[ "$(id -u)" = 0 \] || .*#:#' \
      -e "s#^TS=/srv/tensorsquare\$#TS=$W/ts#" \
      -e "s#/var/lib/private/tensorsquare-bank/#$W/state/bank/#g" \
      -e "s#/var/lib/private/tensorsquare/#$W/state/sq/#g" \
      -e "s/TS_OFFSITE_KEY=\"\$key\" bash \"\$0\" drill \"\$bundle\" \"\$scratch\"/$drill/" \
      -e 's/TS_OFFSITE_KEY="$keys\/offsite.key" bash "$0" drill "$tmp" "$work\/drill"/run_drill_stub "$tmp" "$work\/drill"/' \
      -e "s#/run/tensorsquare-recovery.slot#$W/slot#" \
      "$SCRIPT" > "$W/deploy/recovery.sh"
  grep -q 'cp -a "$bundle.d/."' "$W/deploy/recovery.sh" || { echo "harness: the drill line wasn't found in $SCRIPT" >&2; exit 2; }
  grep -q 'run_drill_stub "$tmp"' "$W/deploy/recovery.sh" || { echo "harness: the run's drill line wasn't found in $SCRIPT" >&2; exit 2; }
  printf 'TS_PORT=1\n' > "$W/ts/config/qh.env"
  printf 'TB_PUBLIC_PORT=2\n' > "$W/ts/config/bank/qh.env"
  head -c 48 /dev/urandom | base64 > "$W/offsite.key"
  python3 - "$W/state/sq/qh/square.db" "$W/state/bank/qh/data/tensorbank.db" <<'PY'
import sqlite3, sys
s = sqlite3.connect(sys.argv[1])
s.executescript("CREATE TABLE owner (id INTEGER PRIMARY KEY); CREATE TABLE principals (id TEXT, kind TEXT, status TEXT); CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE bank_outbox (id TEXT, delivered_at TEXT, bank_ref TEXT);")
s.commit()
b = sqlite3.connect(sys.argv[2]); b.execute('CREATE TABLE records (id TEXT)'); b.commit()
PY
  bundle b1
  bundle b2
  cp "$W/b1.tar.gpg.d/bank-restored/x/tensorbank.db" "$W/bank-restored.db"
}

# An opened bundle, as the drill leaves it: the Square's backup (with its manifest), the keys, the restored Bank.
bundle() {
  local B="$W/$1.tar.gpg.d" id=bak_20261118T000000Z_abcdef
  mkdir -p "$B/square-backup/$id/artifacts/ab" "$B/square-backup/$id/secrets" "$B/keys" "$B/bank-restored/x/artifacts"
  echo "$1 $RANDOM" > "$W/$1.tar.gpg"
  python3 - "$B" "$id" "$1" <<'PY'
import hashlib, json, os, sqlite3, sys
B, id, name = sys.argv[1:]
d = os.path.join(B, 'square-backup', id)
s = sqlite3.connect(os.path.join(d, 'square.db'))
s.executescript("CREATE TABLE owner (id INTEGER PRIMARY KEY); INSERT INTO owner VALUES (1); CREATE TABLE principals (id TEXT, kind TEXT, status TEXT); INSERT INTO principals VALUES ('prn_a', 'agent', 'active'); CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE bank_outbox (id TEXT, delivered_at TEXT, bank_ref TEXT);")
s.execute("INSERT INTO settings VALUES ('bundle', ?, 'x')", (name,))
# What the owner's sign-in left in the snapshot (M3-4), and a live feed (M3-14).
s.executescript("""
CREATE TABLE sessions (id TEXT PRIMARY KEY, token_hash TEXT, csrf_hash TEXT, generation TEXT, created_at INTEGER, last_seen_at INTEGER, expires_at INTEGER);
INSERT INTO sessions VALUES ('ses_1', 'h', 'c', 'g', 1, 1, 9999999999);
CREATE TABLE totp_pending (session_id TEXT PRIMARY KEY, sealed TEXT NOT NULL, expires_ms INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
INSERT INTO totp_pending VALUES ('ses_2', 'v1.x', 9999999999999, 0);
CREATE TABLE webauthn_challenges (hash TEXT PRIMARY KEY, purpose TEXT, rp_id TEXT, origin TEXT, session_id TEXT, created_at INTEGER, expires_at INTEGER);
INSERT INTO webauthn_challenges VALUES ('wc', 'sign_in', 'x', 'x', NULL, 1, 9999999999);
CREATE TABLE setup_tokens (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, used_ms INTEGER, revoked_ms INTEGER, totp_sealed TEXT, failures INTEGER NOT NULL DEFAULT 0, kind TEXT);
INSERT INTO setup_tokens VALUES ('stk_1', 'h1', 1, 9999999999999, NULL, NULL, NULL, 0, 'reset');
CREATE TABLE feeds (id TEXT PRIMARY KEY, slug TEXT, state TEXT, updated_at TEXT);
INSERT INTO feeds VALUES ('fed_1', 'release-watch-raw', 'live', 'x');
CREATE TABLE passkeys (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, public_key BLOB NOT NULL, counter INTEGER NOT NULL DEFAULT 0, transports TEXT NOT NULL DEFAULT '[]', rp_id TEXT NOT NULL, name TEXT NOT NULL, backed_up INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
INSERT INTO passkeys VALUES ('pk_1', 'cred-lost-phone', x'00', 0, '[]', 'example.com', 'Lost phone', 0, 'x');
CREATE TABLE recovery_codes (code_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, used_at TEXT);
INSERT INTO recovery_codes VALUES ('h-unused', 'x', NULL), ('h-used', 'x', 'y');
INSERT INTO settings VALUES ('presence', '{"mode":"discoverable","until":"2026-12-01T00:00:00Z","profile":{"name":"Example Owner"}}', 'x');
""")
s.commit(); s.close()
open(os.path.join(d, 'history.db'), 'wb').write(b'history')
open(os.path.join(d, 'artifacts', 'ab', 'ab' + '0' * 62), 'wb').write(b'artifact bytes')
open(os.path.join(d, 'secrets', 'seal.key'), 'w').write('seal')
files = []
for root, _, names in os.walk(d):
    for n in names:
        p = os.path.join(root, n); rel = os.path.relpath(p, d)
        files.append({'path': rel, 'size': os.path.getsize(p), 'sha256': hashlib.sha256(open(p, 'rb').read()).hexdigest()})
json.dump({'format': 'tensorsquare-backup/1', 'id': id, 'files': files}, open(os.path.join(d, 'manifest.json'), 'w'))
for k in ('vault.key', 'bank.key', 'connectors.key', 'bank-backup.key'): open(os.path.join(B, 'keys', k), 'w').write(k)
# The Bank's own backup (A3: restored by the Bank's restore:prepare and restore:apply, stubbed as units here).
os.makedirs(os.path.join(B, 'bank'), exist_ok=True)
open(os.path.join(B, 'bank', 'tensorbank-20261118T000000Z.tbbk'), 'wb').write(b'a stand-in archive')
b = sqlite3.connect(os.path.join(B, 'bank-restored', 'x', 'tensorbank.db')); b.execute('CREATE TABLE records (id TEXT)')
# The Bank's copy of the Square's pause as the snapshot had it: not paused, on a lease renewed just now (M3-21).
import time
b.executescript("CREATE TABLE square_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
b.executemany('INSERT INTO square_state VALUES (?, ?)', [('square_paused', '0'), ('square_paused_rev', '3'), ('square_paused_at', str(int(time.time() * 1000)))])
b.commit()
json.dump({'bank_snapshot_at': '2026-11-18T00:00:00Z', 'snapshot_at': '2026-11-18T00:00:00Z'}, open(os.path.join(B, 'bundle-manifest.json'), 'w'))
PY
}
restore() { PATH="$W/bin:$PATH" TS_OFFSITE_KEY="$W/offsite.key" bash "$W/deploy/recovery.sh" restore "$W/$1.tar.gpg" "${2:-qh}" > "$W/out${2:+-$2}.txt" 2>&1; }
phase() { python3 -c 'import json, os, sys; d = json.load(open(sys.argv[1])); print(d["phase"], os.path.basename(d["bundle"]))' "$W/ts/cutover/state/tensorsquare-${1:-qh}.restore.json" 2>/dev/null || echo none; }
# A second installed, empty Square (QC-j1-r8-12), its state as qh's was before any restore.
second() { cp -a "$W/state/sq/qh" "$W/state/sq/$1"; cp -a "$W/state/bank/qh" "$W/state/bank/$1"; cp "$W/ts/config/qh.env" "$W/ts/config/$1.env"; cp "$W/ts/config/bank/qh.env" "$W/ts/config/bank/$1.env"; }
# Something key-named (or an opened bundle, or a gathered set) under offsite/: none may be there (QC-j1-r8-12).
clear_under_offsite() { find "$W/ts/offsite" \( -name '*.key' -o -name '*.env' -o -name '*.db' -o -name '*.tbbk' -o -name '.restore-*' -o -name '.work-*' \) 2>/dev/null; }
plant() { mkdir -p "$1/keys"; echo made-up > "$1/keys/vault.key"; }
# The recovery run (recovery.sh run qh), in its own process group so a step can kill it as a power cut would.
runrec() { PATH="$W/bin:$PATH" setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; }
runworld() {
  mkdir -p "$W/ts/keys/qh"
  head -c 32 /dev/urandom | base64 > "$W/ts/keys/qh/offsite.key"
  for k in vault.key bank.key connectors.key bank-backup.key; do echo "made-up $k" > "$W/ts/keys/qh/$k"; done
}
sqv() { python3 -c 'import sqlite3, sys; r = sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone(); print(r[0] if r else "")' "$W/state/sq/qh/square.db" "$1" 2>/dev/null; }

# The baseline: a restore runs through (else the harness itself is broken).
world
if restore b1 && [ "$(phase)" = "restored b1.tar.gpg" ] && [ "$(sqv "select v from settings where k = 'bundle'")" = b1 ]; then ok "harness: b1 restores"; else bad "harness: b1 doesn't restore ($(tail -3 "$W/out.txt" | tr '\n' ' '))"; fi

# QC-j1-r7-27, QC-j1-r8-12: the bundle opened in the scratch root, never under offsite/.
lefts=$(clear_under_offsite)
if [ -z "$lefts" ]; then ok "QC-j1-r8-12: nothing opened or key-named is left under offsite/ after a restore"; else bad "QC-j1-r8-12: left under offsite/: $lefts"; fi
if [ -z "$(find "$scr" -mindepth 1 2>/dev/null)" ] && [ "$(stat -c %a "$scr" 2>/dev/null)" = 700 ]; then ok "QC-j1-r8-12: the scratch root is 0700 and empty after a restore"; else bad "QC-j1-r8-12: the scratch root ($(stat -c %a "$scr" 2>/dev/null); $(find "$scr" -mindepth 1 2>/dev/null | tr '\n' ' '))"; fi

# A3: what a restore voids is the Square's own step (backup:after-restore, tested in apps/square-server/test), run as its
# own unit before anything reopens, with this restore's start time and the bundle's Bank snapshot time (M2-5, M3-4,
# QC-ab4-1, QC-ab4-2, M3-14 are its rules now). The Bank by its own restore: restore:prepare, then restore:apply.
if grep -qE 'backup:after-restore --started [0-9TZ:.-]+ --bank-snapshot 2026-11-18T00:00:00Z' "$W/run.log"; then ok "A3: the Square's own after-restore ran, with the restore's start and the Bank snapshot time"; else bad "A3: no after-restore step ($(tr '\n' '|' < "$W/run.log" 2>/dev/null))"; fi
order=$(grep -oE 'restore:(prepare|apply)' "$W/run.log" | tr '\n' ' ')
if [ "$order" = 'restore:prepare restore:apply ' ]; then ok "A3: the Bank's own restore ran: prepare, then apply"; else bad "A3: the Bank's restore steps were '$order'"; fi
# M3-21: the restored Bank holds the pause too, with no lease, its command number kept.
bstate=$(python3 -c 'import sqlite3, sys; d = dict(sqlite3.connect(sys.argv[1]).execute("select k, v from square_state").fetchall()); print(d.get("square_paused"), d.get("square_paused_rev"), "at" if "square_paused_at" in d else "no-at")' "$W/state/bank/qh/data/tensorbank.db")
if [ "$bstate" = "1 3 no-at" ]; then ok "M3-21: the restored Bank is paused, with no lease, its command number kept"; else bad "M3-21: the restored Bank's pause state is '$bstate'"; fi
# M3-20: the restored files are flushed to disk (each file system), before 'reopening' is recorded.
if grep -qE '^restoring -f ' "$W/sync.log"; then ok "M3-20: the restored files' file systems are flushed while still 'restoring'"; else bad "M3-20: no file-system flush before 'reopening' ($(tr '\n' '|' < "$W/sync.log"))"; fi
rm -rf "$W"

# A3: a step that fails (the Square's after-restore) stops the restore: nothing reopens, the record says 'restoring'.
world
echo fail > "$W/systemd-run.mode"
if restore b1; then bad "A3: a failed after-restore was reported as restored"; elif [ "$(phase)" = "restoring b1.tar.gpg" ] && grep -q 'nothing reopened' "$W/out.txt"; then ok "A3: a failed after-restore stops the restore before anything reopens"; else bad "A3: after a failed step the phase is '$(phase)' ($(tail -1 "$W/out.txt"))"; fi
rm -rf "$W"

# M3-10: a recovery timer that doesn't start again keeps the restore in 'reopening', naming it.
world
echo timerfail > "$W/systemctl.mode"
if restore b1; then bad "M3-10: the restore said restored though the off-site timer didn't start"; elif [ "$(phase)" = "reopening b1.tar.gpg" ] && grep -q offsite "$W/out.txt"; then ok "M3-10: a timer that didn't start keeps it 'reopening', named"; else bad "M3-10: the phase is '$(phase)' ($(tail -1 "$W/out.txt"))"; fi
rm -rf "$W"

# M3-18: an unfinished restore recorded before bundles' digests were: never finished on the path alone.
world
restore b1 >/dev/null
python3 - "$W/ts/cutover/state/tensorsquare-qh.restore.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d['phase'] = 'reopening'; d.pop('bundle_sha256', None); json.dump(d, open(sys.argv[1], 'w'))
PY
if restore b1; then bad "M3-18: a digest-less unfinished restore was finished on its path alone"; elif grep -q bundle_sha256 "$W/out.txt"; then ok "M3-18: a digest-less unfinished restore stops, saying how to confirm its bundle"; else bad "M3-18: refused without saying how to go on ($(tail -1 "$W/out.txt"))"; fi
rm -rf "$W"

# M2-13: a file of the Square that can't be copied stops the restore before anything reopens.
world
echo "square-backup/bak_20261118T000000Z_abcdef/artifacts/ab/ab$(printf '0%.0s' $(seq 62))" > "$W/b1.tar.gpg.unreadable"
if restore b1; then bad "M2-13: a failed copy was reported as restored ($(tail -2 "$W/out.txt" | tr '\n' ' '))"; elif [ "$(phase)" = "restoring b1.tar.gpg" ]; then ok "M2-13: a failed copy stops the restore, left resumable"; else bad "M2-13: after a failed copy the phase is '$(phase)'"; fi
chmod -R u+rwX "$W" 2>/dev/null; rm -rf "$W"

# M2-23: a restore of b1 interrupted while reopening is never finished by asking for b2.
world
restore b1 >/dev/null
python3 - "$W/ts/cutover/state/tensorsquare-qh.restore.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d['phase'] = 'reopening'; json.dump(d, open(sys.argv[1], 'w'))
PY
if restore b2; then bad "M2-23: finished b1's restore when asked for b2, and said: $(tail -1 "$W/out.txt")"; elif [ "$(phase)" = "reopening b1.tar.gpg" ]; then ok "M2-23: another bundle is refused while b1's restore is unfinished"; else bad "M2-23: the restore record now says '$(phase)'"; fi
if restore b1 && [ "$(phase)" = "restored b1.tar.gpg" ]; then ok "M2-23: b1's own restore still finishes"; else bad "M2-23: b1's restore doesn't finish ($(tail -2 "$W/out.txt" | tr '\n' ' '))"; fi
rm -rf "$W"

# QC-j1-r8-11 = o3, -12, -13 = o4: a restore sweeps only its own kind for its own Square (the separator is a dot,
# which no handle holds), and every older place first.
world; second qh-2
plant "$scr/restore.tensorsquare.qh.killed"
plant "$scr/restore.tensorsquare.qh-2.abcdef"
plant "$scr/work.tensorsquare.qh.abcdef"
plant "$W/ts/offsite/.restore-abc123"
plant "$W/ts/offsite/qh/.work-abc123/set"
plant "$W/ts/offsite/qh-2/.work-abc123/set"
plant "$W/ts/cutover/state/.restore-tensorsquare-qh-abc123"
plant "$W/ts/cutover/state/.restore-tensorsquare-qh-2-abc123"
chmod 0700 "$scr"
if restore b1; then ok "QC-j1-r8-12: a restore runs with leftovers planted"; else bad "QC-j1-r8-12: the restore with leftovers planted ($(tail -2 "$W/out.txt" | tr '\n' ' '))"; fi
gone=; kept=
for d in "$scr/restore.tensorsquare.qh.killed" "$W/ts/offsite/qh/.work-abc123" "$W/ts/cutover/state/.restore-tensorsquare-qh-abc123"; do [ ! -e "$d" ] || gone="$gone ${d#"$W"/}"; done
for d in "$scr/restore.tensorsquare.qh-2.abcdef" "$scr/work.tensorsquare.qh.abcdef" "$W/ts/offsite/qh-2/.work-abc123" "$W/ts/cutover/state/.restore-tensorsquare-qh-2-abc123" "$W/ts/offsite/.restore-abc123"; do [ -e "$d" ] || kept="$kept ${d#"$W"/}"; done
if [ -z "$gone" ]; then ok "QC-j1-r8-12: the restore of qh swept its own leftover and its own older places"; else bad "QC-j1-r8-12: not swept:$gone"; fi
if [ -z "$kept" ]; then ok "QC-j1-r8-12, QC-j1-r9-12 = o1: qh-2's restore, qh's recovery run, qh-2's older folders and the host-wide offsite/.restore-abc123 kept"; else bad "QC-j1-r8-12: removed by qh's restore:$kept"; fi
# The other way round: qh-2's restore keeps qh's.
plant "$scr/restore.tensorsquare.qh.abcdef"
if restore b2 qh-2 && [ -e "$scr/restore.tensorsquare.qh.abcdef" ] && [ ! -e "$scr/restore.tensorsquare.qh-2.abcdef" ]; then ok "QC-j1-r8-12: qh-2's restore swept its own, kept qh's"; else bad "QC-j1-r8-12: qh-2's restore ($(ls -a "$scr" | tr '\n' ' '); $(tail -1 "$W/out-qh-2.txt"))"; fi
rm -rf "$W"

# QC-j1-r8-11 = o3: qh and qh-2 restored together: both finish, neither opened bundle taken by the other.
world; second qh-2
restore b1 qh & a=$!
restore b2 qh-2 & b=$!
wait "$a"; ra=$?; wait "$b"; rb=$?
if [ "$ra" = 0 ] && [ "$rb" = 0 ] && [ "$(phase qh)" = "restored b1.tar.gpg" ] && [ "$(phase qh-2)" = "restored b2.tar.gpg" ]; then ok "QC-j1-r8-12: qh and qh-2 restored together, both finished"; else bad "QC-j1-r8-12: together: qh $ra $(phase qh), qh-2 $rb $(phase qh-2) ($(tail -1 "$W/out-qh.txt"); $(tail -1 "$W/out-qh-2.txt"))"; fi
rm -rf "$W"

# QC-j1-r8-13 = o4, -12: the recovery run gathers its set (the keys, the env files) and opens its drill in the
# scratch root; killed at each step, nothing key-named is left under offsite/, and the next run sweeps its own leftover
# (and the older places), keeping another Square's.
world; runworld
if runrec && ls "$W/ts/offsite/qh/"*.tar.gpg > /dev/null 2>&1; then ok "QC-j1-r8-12: the recovery run seals and publishes a point (harness)"; else bad "QC-j1-r8-12: the recovery run ($(tail -3 "$W/run.txt" | tr '\n' ' '))"; fi
lefts=$(clear_under_offsite)
if [ -z "$lefts" ] && [ -z "$(find "$scr" -mindepth 1 2>/dev/null)" ]; then ok "QC-j1-r8-12: after a run, nothing key-named under offsite/ and the scratch root empty"; else bad "QC-j1-r8-12: after a run: $lefts $(find "$scr" -mindepth 1 2>/dev/null | head -3 | tr '\n' ' ')"; fi
for step in bank seal drill publish; do
  echo "$step" > "$W/kill"
  runrec; rc=$?
  lefts=$(clear_under_offsite)
  if [ "$rc" != 0 ] && [ -z "$lefts" ]; then ok "QC-j1-r8-12: a run killed at '$step': nothing key-named under offsite/"; else bad "QC-j1-r8-12: a run killed at '$step' (exit $rc): under offsite/: $lefts"; fi
  case "$step" in seal|drill) if [ -n "$(find "$scr" -mindepth 1 -maxdepth 1 -name 'work.tensorsquare.qh.*')" ]; then ok "QC-j1-r8-12: the run killed at '$step' left its set in the scratch root only"; else bad "QC-j1-r8-12: the run killed at '$step' left nothing in the scratch root (did it gather there?)"; fi;; esac
  rm -f "$W/kill"
done
plant "$scr/work.tensorsquare.qh-2.abcdef"
plant "$scr/restore.tensorsquare.qh.abcdef"
plant "$W/ts/offsite/qh/.work-abc123/set"
if runrec && [ -z "$(find "$scr" -mindepth 1 -maxdepth 1 -name 'work.tensorsquare.qh.*')" ] && [ -z "$(clear_under_offsite)" ] && [ -z "$(find "$W/ts/offsite/qh" -name '.*.partial')" ]; then ok "QC-j1-r8-12: the next run swept its own leftovers, the half-sealed bundle and its own older places"; else bad "QC-j1-r8-12: the next run ($(tail -1 "$W/run.txt"); $(find "$scr" "$W/ts/offsite" -mindepth 1 -maxdepth 2 | sed "s#$W/##" | tr '\n' ' '))"; fi
if [ -e "$scr/work.tensorsquare.qh-2.abcdef" ] && [ -e "$scr/restore.tensorsquare.qh.abcdef" ]; then ok "QC-j1-r8-12: the run kept qh-2's run and qh's restore"; else bad "QC-j1-r8-12: the run removed another's scratch ($(ls -a "$scr" | tr '\n' ' '))"; fi
rm -rf "$W"

# QC-j1-r9-12 = o1: no run sweeps the host-wide old place: with a trial's prefix (and without), a planted
# offsite/.restore-abc123 is kept by a restore and by a recovery run.
world
plant "$W/ts/offsite/.restore-abc123"
( export TS_UNIT_PREFIX=tsqx; restore b1 ); r1=$?
[ -f "$W/ts/offsite/.restore-abc123/keys/vault.key" ] || r1="$r1 (swept)"
rm -rf "$W"
world; runworld
plant "$W/ts/offsite/.restore-abc123"
# (the trial prefix's units loaded and running too, as a trial installs them)
printf '%s\n' tsqx@qh.service tsqx-worker@qh.service >> "$W/units"; echo tsqx@qh.socket >> "$W/sockets"
for u in tsqx@qh.service tsqx-worker@qh.service tsqx@qh.socket; do echo running > "$W/ust/$u"; done
( export TS_UNIT_PREFIX=tsqx; runrec ); r2=$?
runrec; r3=$?
if [ "$r1" = 0 ] && [ "$r2" = 0 ] && [ "$r3" = 0 ] && [ -f "$W/ts/offsite/.restore-abc123/keys/vault.key" ]; then ok "QC-j1-r9-12 = o1: offsite/.restore-abc123 kept by a restore and a run (prefix tsqx, and the default)"; else bad "QC-j1-r9-12 = o1: restore $r1, runs $r2 $r3; $(ls -a "$W/ts/offsite" | tr '\n' ' '); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"

# QC-j1-r9-13: the drill opens a bundle only inside the scratch root: a folder under offsite/ (or anywhere else) is
# refused, nothing made or opened.
world
echo "made-up" > "$W/a.tar.gpg"
mkdir -p "$W/ts/offsite"
for dest in "$W/ts/offsite/x" "$W/elsewhere"; do
  PATH="$W/bin:$PATH" TS_OFFSITE_KEY="$W/offsite.key" bash "$W/deploy/recovery.sh" drill "$W/a.tar.gpg" "$dest" > "$W/drill.txt" 2>&1; rc=$?
  if [ "$rc" != 0 ] && [ ! -e "$dest" ] && grep -q 'opens a bundle only inside' "$W/drill.txt"; then ok "QC-j1-r9-13: drill into ${dest#"$W"/} refused, nothing opened"; else bad "QC-j1-r9-13: drill into ${dest#"$W"/}: exit $rc, $(tail -1 "$W/drill.txt")"; fi
done
rm -rf "$W"

# QC-j1-r10-1: the admission never rests on a Python assert: with PYTHONOPTIMIZE=1 (which strips them), an occupied
# Square is refused and nothing is moved; and no assert is left in the scripts that admit or open state.
world
python3 -c 'import sqlite3, sys; s = sqlite3.connect(sys.argv[1]); s.execute("INSERT INTO owner VALUES (1)"); s.commit()' "$W/state/sq/qh/square.db"
if ( export PYTHONOPTIMIZE=1; restore b1 ); then bad "QC-j1-r10-1: an occupied Square was restored over with PYTHONOPTIMIZE=1"; elif grep -q 'is not empty' "$W/out.txt" && [ -z "$(find "$W/state" -name "*before-restore*")" ] && [ "$(python3 -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute("select count(*) from owner").fetchone()[0])' "$W/state/sq/qh/square.db")" = 1 ]; then ok "QC-j1-r10-1: PYTHONOPTIMIZE=1 and an occupied Square: refused, nothing moved"; else bad "QC-j1-r10-1: $(tail -1 "$W/out.txt"); $(ls "$W/state/sq")"; fi
rm -rf "$W"
# Each file named is read, or the check fails: it never passes on a file it didn't read.
PY_FILES="recovery.sh promote.sh"
left=$(for f in $PY_FILES; do [ -f "$HERE/../$f" ] || { echo "$f: not found"; continue; }; grep -nE '^[[:space:]]*assert |; assert |[(]?assert d\[' "$HERE/../$f" | sed "s#^#$f:#"; done; true)
if [ -z "$left" ]; then ok "QC-j1-r10-1: no Python assert in $PY_FILES"; else bad "QC-j1-r10-1: asserts left, or a file not found: $left"; fi
for f in $PY_FILES; do
  if grep -q '^for v in $(env | sed -n .s/^\\(PYTHON' "$HERE/../$f"; then ok "QC-j1-r10-1: $f drops every PYTHON* setting at entry"; else bad "QC-j1-r10-1: $f keeps PYTHON* settings"; fi
done

# QC-j1-r10-5: an older release's folders are swept only under the lock their own run held: a restore's folder kept by
# a recovery run while the per-Square lock is held; a run's set kept by a restore while the run lock is held.
world; runworld
plant "$W/ts/cutover/state/.restore-tensorsquare-qh-abc123"
mkdir -p "$W/ts/cutover/state"; : > "$W/ts/cutover/state/tensorsquare-qh.lock"
flock -o "$W/ts/cutover/state/tensorsquare-qh.lock" sleep 20 & lp=$!
sleep 0.5
runrec; rc=$?
kill "$lp" 2> /dev/null; wait "$lp" 2> /dev/null
if [ "$rc" != 0 ] && [ -e "$W/ts/cutover/state/.restore-tensorsquare-qh-abc123" ]; then ok "QC-j1-r10-5: an older restore's folder kept by a run refused for the per-Square lock"; else bad "QC-j1-r10-5: run $rc; $(ls -a "$W/ts/cutover/state" | tr '\n' ' ')"; fi
rm -rf "$W"
world
plant "$W/ts/offsite/qh/.work-abc123/set"
: > "$W/ts/offsite/qh/.run.lock"
flock -o "$W/ts/offsite/qh/.run.lock" sleep 20 & lp=$!
sleep 0.5
restore b1; rc=$?
kill "$lp" 2> /dev/null; wait "$lp" 2> /dev/null
if [ "$rc" = 0 ] && [ -e "$W/ts/offsite/qh/.work-abc123" ]; then ok "QC-j1-r10-5: a recovery run's set kept by a restore while the run lock is held"; else bad "QC-j1-r10-5: restore $rc ($(tail -1 "$W/out.txt")); $(ls -a "$W/ts/offsite/qh" | tr '\n' ' ')"; fi
rm -rf "$W"

# QC-j1-r10-4: the drill's folder is resolved physically: scratch/<link>/../x, the link leading out, is refused and
# nothing is made where the link leads.
world
echo "made-up" > "$W/a.tar.gpg"
mkdir -p "$W/out/deep" "$scr"; chmod 0700 "$scr"
ln -s "$W/out/deep" "$scr/link"
PATH="$W/bin:$PATH" TS_OFFSITE_KEY="$W/offsite.key" bash "$W/deploy/recovery.sh" drill "$W/a.tar.gpg" "$scr/link/../x" > "$W/drill.txt" 2>&1; rc=$?
if [ "$rc" != 0 ] && [ ! -e "$W/out/x" ] && grep -q 'opens a bundle only inside' "$W/drill.txt"; then ok "QC-j1-r10-4: scratch/link/../x refused, nothing made where the link leads"; else bad "QC-j1-r10-4: exit $rc, $(tail -1 "$W/drill.txt"); $(ls "$W/out" | tr '\n' ' ')"; fi
rm -rf "$W"

# QC-j1-r11-o3: python3 runs isolated: a json.py in the folder root starts the restore from is never loaded.
world
mkdir -p "$W/cwd"; printf 'open("%s/loaded", "w").write("x")\nfrom importlib import import_module as _i\n' "$W" > "$W/cwd/json.py"
( cd "$W/cwd" && restore b1 ); rc=$?
if [ ! -e "$W/loaded" ] && [ "$rc" = 0 ]; then ok "QC-j1-r11-o3: a json.py in the working folder is not loaded (python3 -I)"; else bad "QC-j1-r11-o3: loaded=$([ -e "$W/loaded" ] && echo yes || echo no) rc=$rc ($(tail -1 "$W/out.txt"))"; fi
rm -rf "$W"
# QC-j1-r11-16: a lock that fails (not merely busy) fails the restore before anything moves.
world
plant "$W/ts/offsite/qh/.work-abc123/set"
printf '#!/bin/sh\nfor a; do last=$a; done\n[ "$last" = 5 ] && { echo "flock: 5: Input/output error" >&2; exit 1; }\nexec /usr/bin/flock "$@"\n' > "$W/bin/flock"; chmod +x "$W/bin/flock"
if restore b1; then bad "QC-j1-r11-16: a lock error was taken as busy"; elif grep -q "couldn't take the recovery run's lock" "$W/out.txt" && [ "$(phase)" = none ]; then ok "QC-j1-r11-16: a lock error fails the restore, nothing moved"; else bad "QC-j1-r11-16: $(tail -1 "$W/out.txt"); phase $(phase)"; fi
rm -rf "$W"

# QC-j1-r12-19: the recovery run's lock failing (not merely held) is said as such, never "still going".
world; runworld
printf '#!/bin/sh\nfor a; do last=$a; done\n[ "$last" = 8 ] && { echo "flock: 8: Input/output error" >&2; exit 1; }\nexec /usr/bin/flock "$@"\n' > "$W/bin/flock"; chmod +x "$W/bin/flock"
runrec; rc=$?
if [ "$rc" != 0 ] && grep -q "couldn't take the recovery run's lock (flock exit 1)" "$W/run.txt" && ! grep -q 'still going' "$W/run.txt"; then ok "QC-j1-r12-19: a lock error on the run lock is said as such"; else bad "QC-j1-r12-19: $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"

# QC-j1-r12-1 = o5: the switch's pinned point is out of the rotation: 49 points later it is still there.
world; runworld
runrec
mkdir -p "$W/ts/offsite/qh/pinned"; echo made-up > "$W/ts/offsite/qh/pinned/20261101T000000Z.tar.gpg"
for i in $(seq 1 49); do : > "$W/ts/offsite/qh/2026110$((i % 9 + 1))T$(printf '%06d' "$i")Z.tar.gpg"; touch -d "2026-11-0$((i % 9 + 1)) 00:00:$((i % 60))" "$W/ts/offsite/qh/2026110$((i % 9 + 1))T$(printf '%06d' "$i")Z.tar.gpg"; done
runrec
n=$(ls "$W/ts/offsite/qh/"*.tar.gpg | wc -l)
if [ -f "$W/ts/offsite/qh/pinned/20261101T000000Z.tar.gpg" ] && [ "$n" -le 48 ]; then ok "QC-j1-r12-1 = o5: the rotation kept 48 points and left the pinned one"; else bad "QC-j1-r12-1 = o5: pinned $([ -f "$W/ts/offsite/qh/pinned/20261101T000000Z.tar.gpg" ] && echo kept || echo gone), $n points ($(tail -1 "$W/run.txt"))"; fi
rm -rf "$W"

# QC-j1-r13-21: the switch's pinned folder counts as sealed bundles: a key-init with only pinned/ present is refused,
# and the lineage's first record checks the key against the newest bundle there too.
world
mkdir -p "$W/ts/offsite/qh/pinned"; echo made-up > "$W/ts/offsite/qh/pinned/20261101T000000Z.tar.gpg"
PATH="$W/bin:$PATH" bash "$W/deploy/recovery.sh" key-init qh > "$W/out.txt" 2>&1; rc=$?
if [ "$rc" != 0 ] && grep -q "qh has bundles sealed under an off-site key" "$W/out.txt" && [ ! -e "$W/ts/keys/qh/offsite.key" ]; then ok "QC-j1-r13-21: key-init refused with only pinned/ present"; else bad "QC-j1-r13-21: key-init $rc ($(tail -1 "$W/out.txt"))"; fi
rm -rf "$W"
world; runworld
mkdir -p "$W/ts/offsite/qh/pinned"; echo made-up > "$W/ts/offsite/qh/pinned/20261101T000000Z.tar.gpg"
runrec; rc=$?
if [ "$rc" != 0 ] && grep -q "the off-site key does not open 20261101T000000Z.tar.gpg" "$W/run.txt"; then ok "QC-j1-r13-21: the lineage's first record checks the key against the pinned bundle"; else bad "QC-j1-r13-21 (lineage): run $rc ($(tail -1 "$W/run.txt"))"; fi
rm -rf "$W"

# QC-j1-r13-18 = o8: the restore's per-Square lock failing (not held) is said as such, never "another ... is running".
world
printf '#!/bin/sh\nfor a; do last=$a; done\n[ "$last" = 9 ] && { echo "flock: 9: Input/output error" >&2; exit 1; }\nexec /usr/bin/flock "$@"\n' > "$W/bin/flock"; chmod +x "$W/bin/flock"
if restore b1; then bad "QC-j1-r13-18: a restore ran past a lock error"; elif grep -q "couldn't take qh's lock (flock exit 1): nothing changed" "$W/out.txt" && ! grep -q 'is running' "$W/out.txt" && [ "$(phase)" = none ]; then ok "QC-j1-r13-18 = o8: the restore's lock error said as such, nothing moved"; else bad "QC-j1-r13-18: $(tail -1 "$W/out.txt"); phase $(phase)"; fi
rm -rf "$W"

# QC-j1-r16-24 (J-r16 item 3): with the real deploy/hold.sh, an install's runtime hold on the Square (its key move cut
# off) refuses the recovery run before anything stops, and nothing is started: the restart trap is armed only once the
# run's own hold is placed, so nothing waits in that hold under the run's lock. Exit within seconds.
world; runworld
sed -e "s#^HOLD_RUN=.*#HOLD_RUN=$W/hold/run#" -e "s#^HOLD_PERSIST=.*#HOLD_PERSIST=$W/hold/persist#" \
    -e "s#^HOLD_DROPINS_ETC=.*#HOLD_DROPINS_ETC=$W/dropins/etc#" -e "s#^HOLD_DROPINS_RUN=.*#HOLD_DROPINS_RUN=$W/dropins/run#" -e "s#^HOLD_LOCK=.*#HOLD_LOCK=$W/hold.lock#" "$HERE/../hold.sh" > "$W/deploy/hold.sh"
mkdir -p "$W/hold/run" "$W/dropins/run/tensorsquare@qh.service.d"; echo "install qh" > "$W/hold/run/tensorsquare@qh.service"; echo '[Service]' > "$W/dropins/run/tensorsquare@qh.service.d/zz-tensorsquare-hold.conf"
t0=$(date +%s); PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?; t1=$(date +%s)
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q "held by another operation" "$W/run.txt" && ! grep -qE '^systemctl (start|stop) ' "$W/systemctl.log" 2> /dev/null && [ "$(cat "$W/hold/run/tensorsquare@qh.service")" = "install qh" ] && [ $(( t1 - t0 )) -lt 20 ]; then
  ok "QC-j1-r16-24: an install's hold refuses the recovery run before anything stops; nothing started, its hold kept ($(( t1 - t0 )) s)"
else bad "QC-j1-r16-24: exit $rc in $(( t1 - t0 )) s; $(grep -E '^systemctl (start|stop)' "$W/systemctl.log" 2> /dev/null | tr '\n' ';'); $(tail -1 "$W/run.txt")"; fi
# QC-j1-r17-7 (J-r17 item 5): that refused run leaves no saved worker state (.barrier-worker): a later run reads the
# worker as it is then, never a stale "inactive" that would leave it stopped.
if [ ! -e "$W/ts/offsite/qh/.barrier-worker" ]; then ok "QC-j1-r17-7: a refused run leaves no saved worker state"; else bad "QC-j1-r17-7: .barrier-worker left ($(cat "$W/ts/offsite/qh/.barrier-worker"))"; fi
rm -rf "$W"
# QC-j1-r17-7: a worker state that can't be read (its systemctl show fails) refuses; it is never saved as a state, and
# this run's own hold is lifted.
world; runworld
sed -e "s#^HOLD_RUN=.*#HOLD_RUN=$W/hold/run#" -e "s#^HOLD_PERSIST=.*#HOLD_PERSIST=$W/hold/persist#" \
    -e "s#^HOLD_DROPINS_ETC=.*#HOLD_DROPINS_ETC=$W/dropins/etc#" -e "s#^HOLD_DROPINS_RUN=.*#HOLD_DROPINS_RUN=$W/dropins/run#" -e "s#^HOLD_LOCK=.*#HOLD_LOCK=$W/hold.lock#" "$HERE/../hold.sh" > "$W/deploy/hold.sh"
echo showfail > "$W/systemctl.mode"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
if [ "$rc" != 0 ] && grep -q "couldn't read the worker's state" "$W/run.txt" && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ] && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ] && ! grep -qE '^systemctl stop ' "$W/systemctl.log"; then
  ok "QC-j1-r17-7: a worker state that can't be read refuses: nothing saved, nothing stopped, its own hold lifted"
else bad "QC-j1-r17-7 (read): exit $rc; $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"

# J consult 5 (the barrier column, QC-j1-r18-11), with the real deploy/hold.sh and the model: a worker in a crash loop
# (activating, auto-restart: restarting) refuses before anything stops: nothing saved, its own hold lifted.
barrier_world() {
  world; runworld
  sed -e "s#^HOLD_RUN=.*#HOLD_RUN=$W/hold/run#" -e "s#^HOLD_PERSIST=.*#HOLD_PERSIST=$W/hold/persist#" \
      -e "s#^HOLD_DROPINS_ETC=.*#HOLD_DROPINS_ETC=$W/dropins/etc#" -e "s#^HOLD_DROPINS_RUN=.*#HOLD_DROPINS_RUN=$W/dropins/run#" -e "s#^HOLD_LOCK=.*#HOLD_LOCK=$W/hold.lock#" "$HERE/../hold.sh" > "$W/deploy/hold.sh"
  printf '#!/bin/sh\necho "LISTEN 0 4096 127.0.0.1:1 0.0.0.0:*"\n' > "$W/bin/ss"; chmod +x "$W/bin/ss"
}
barrier_world; echo autorestart > "$W/ust/tensorsquare-worker@qh.service"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
if [ "$rc" != 0 ] && grep -q "the worker is restarting: no recovery point now" "$W/run.txt" && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ] && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ] && ! grep -qE '^systemctl stop ' "$W/systemctl.log"; then
  ok "J consult 5: a worker in a crash loop refuses the recovery run: nothing saved, nothing stopped, its own hold lifted"
else bad "J consult 5 (worker restarting): exit $rc; $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# QC-j1-r18-8: a TERM while the Bank is snapshotted (inside the barrier) ends the run: its own hold lifted, the Square
# and its worker started again and running, no saved worker state left, and nothing more run (no Square backup).
barrier_world; echo term-bank > "$W/kill"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
w=$(cat "$W/ust/tensorsquare-worker@qh.service" 2> /dev/null); q=$(cat "$W/ust/tensorsquare@qh.service" 2> /dev/null)
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q term-bank "$W/run.log" && ! grep -q -- '--unit=tensorsquare-backup-' "$W/run.log" && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ] && [ "$w" = running ] && [ "$q" = running ] && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ] && [ -z "$(ls "$W/ts/offsite/qh/"*.tar.gpg 2> /dev/null)" ] && [ ! -e "$W/ts/offsite/qh/status.json" ]; then
  ok "QC-j1-r18-8: a TERM during the Bank's snapshot lifts the barrier: the Square and its worker running again, no saved worker state, no bundle, status.json untouched"
else bad "QC-j1-r18-8 (TERM in the barrier): exit $rc; worker $w, Square $q; holds $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(ls "$W/ts/offsite/qh/.barrier-worker" 2> /dev/null); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# QC-j1-r19-12: a TERM right after this run's own hold is placed (at the worker's state read): the lift was armed with
# the hold, so no flag is left, nothing was stopped, the worker runs as before, and no saved state is written.
barrier_world; echo term-at-worker > "$W/systemctl.mode"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
w=$(cat "$W/ust/tensorsquare-worker@qh.service" 2> /dev/null)
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q term "$W/run.log" && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ] && ! grep -qE '^systemctl stop ' "$W/systemctl.log" && [ "$w" = running ] && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ]; then
  ok "QC-j1-r19-12: a TERM right after the barrier's hold lifts it: no flag left, nothing stopped, no saved state"
else bad "QC-j1-r19-12: exit $rc; worker $w; holds $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(grep -E '^systemctl stop' "$W/systemctl.log" | head -1); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# QC-j1-r19-13: a saved worker state from an earlier run ("idle") while the worker runs now: the worker's word is read
# every run (the saved state only adds "start it after"), so the worker runs again after the barrier.
barrier_world; echo idle > "$W/ts/offsite/qh/.barrier-worker" 2> /dev/null || { mkdir -p "$W/ts/offsite/qh"; echo idle > "$W/ts/offsite/qh/.barrier-worker"; }
echo term-bank > "$W/kill"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
w=$(cat "$W/ust/tensorsquare-worker@qh.service" 2> /dev/null)
if grep -q '^systemctl stop .*tensorsquare-worker@qh.service' "$W/systemctl.log" && [ "$w" = running ]; then
  ok "QC-j1-r19-13: a stale saved worker state never leaves the running worker stopped: read again, started after the barrier"
else bad "QC-j1-r19-13: exit $rc; worker $w; $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# QC-j1-r20-4: a TERM inside hold_units (at its daemon-reload): what it placed is lifted, nothing is started or stopped.
barrier_world; echo term-at-hold > "$W/systemctl.mode"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
if [ "$rc" != 0 ] && grep -q term-hold "$W/run.log" && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ] && ! grep -qE '^systemctl (start|stop) ' "$W/systemctl.log" && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ]; then
  ok "QC-j1-r20-4: a TERM inside the barrier's hold lifts what it placed and starts nothing"
else bad "QC-j1-r20-4: exit $rc; holds $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(grep -E '^systemctl (start|stop)' "$W/systemctl.log" | head -2 | tr '\n' ';'); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# QC-j1-r20-5: the barrier's own flag can't be read when it is lifted: said, and nothing is started to wait in it.
barrier_world; echo unreadable-at-bank > "$W/kill"
PATH="$W/bin:$PATH" timeout 60 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
q=$(cat "$W/ust/tensorsquare@qh.service" 2> /dev/null)
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q "couldn't be lifted" "$W/run.txt" && [ "$q" != wait ] && ! awk '/^systemctl stop .*tensorsquare@qh.service/ { s = 1; next } s && /^systemctl start .*tensorsquare@qh.service/ { f = 1 } END { exit !f }' "$W/systemctl.log"; then
  ok "QC-j1-r20-5: a barrier flag the lift can't read is said, and nothing is started to wait in it"
else bad "QC-j1-r20-5: exit $rc; Square $q; $(grep -c '^systemctl start' "$W/systemctl.log") starts; $(tail -1 "$W/run.txt")"; fi
chmod 600 "$W/hold/run/tensorsquare@qh.service" 2> /dev/null; rm -rf "$W"
# J-r21 item 7 (QC-j1-r21-5, -6): the barrier's flag can't be removed at its lift (rm fails), with both snapshots made:
# the lift fails, said; the run stops before the health check (no probe), and nothing is started to wait in the flag left.
barrier_world; echo rmfail-at-bank > "$W/kill"
PATH="$W/bin:$PATH" timeout 90 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q rmfail "$W/run.log" && grep -q -- '--unit=tensorsquare-backup-' "$W/run.log" && grep -q "couldn't be lifted" "$W/run.txt" && ! grep -q "did not come back healthy" "$W/run.txt" && ! awk '/^systemctl stop .*tensorsquare@qh.service/ { s = 1; next } s && /^systemctl start .*tensorsquare@qh.service/ { f = 1 } END { exit !f }' "$W/systemctl.log"; then
  ok "J-r21 item 7: a barrier lift whose rm fails (both snapshots made) is said and stops the run: no health probe, nothing started into the flag left"
else bad "J-r21 item 7 (a lift whose rm fails): exit $rc; $(grep -c '^systemctl start' "$W/systemctl.log") starts; $(tail -1 "$W/run.txt")"; fi
chmod 700 "$W/hold/run" 2> /dev/null; rm -rf "$W"
# J-r22 item 8 (QC-j1-r22-8): a TERM inside the barrier's lift wait (its flag gone, its drop-in there): the trap finishes
# the lift and, the lift done, restarts what the barrier stopped: the worker running again, no flag left.
barrier_world; echo term-at-lift > "$W/systemctl.mode"
PATH="$W/bin:$PATH" timeout 90 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
w=$(cat "$W/ust/tensorsquare-worker@qh.service" 2> /dev/null); q=$(cat "$W/ust/tensorsquare@qh.service" 2> /dev/null)
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q term-lift "$W/run.log" && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ] && [ "$w" = running ]; then
  ok "J-r22 item 8: a TERM inside the barrier's lift wait: the lift finished, the worker running again, no flag left"
else bad "J-r22 item 8 (TERM in the lift's wait): exit $rc; worker $w, Square $q; holds $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(grep -c term-lift "$W/run.log" 2> /dev/null) TERM; $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# A timer's FragmentPath read that fails is said, never taken as "not installed": the
# restore stays 'reopening' (rerun to finish); with the read good again the same command finishes it.
world
echo fpfail > "$W/systemctl.mode"
restore b1; rc=$?; p1=$(phase); cp "$W/out.txt" "$W/out1.txt"
rm -f "$W/systemctl.mode"; restore b1; rc2=$?
if [ "$rc" != 0 ] && [ "$p1" = "reopening b1.tar.gpg" ] && grep -q "couldn't read whether tensorsquare-bank-backup@qh.timer is installed: rerun to finish" "$W/out1.txt" && [ "$rc2" = 0 ]; then
  ok "area 7: a timer's FragmentPath read that fails is said and keeps the restore 'reopening'; the rerun finishes it"
else bad "area 7 (FragmentPath read): exit $rc, phase '$p1', rerun exit $rc2; $(tail -1 "$W/out1.txt")"; fi
rm -rf "$W"
# is-active on a timer exits other than 0, 3 or 4 (a read that failed): refused before
# anything is held or stopped, never taken as "not running".
world
echo isactivefail > "$W/systemctl.mode"
restore b1; rc=$?
if [ "$rc" != 0 ] && grep -q "couldn't read tensorsquare-bank-backup@qh.timer's state (systemctl is-active exited 1): nothing restored" "$W/out.txt" && ! grep -qE '^systemctl (stop|mask|start) ' "$W/systemctl.log" && [ "$(phase)" != "reopening b1.tar.gpg" ]; then
  ok "area 7: a timer's is-active that fails as a read refuses the restore before anything is held or stopped"
else bad "area 7 (is-active read): exit $rc, phase '$(phase)'; $(grep -cE '^systemctl (stop|mask|start) ' "$W/systemctl.log") stops/starts; $(tail -1 "$W/out.txt")"; fi
rm -rf "$W"
# A TERM inside the barrier's restart of the Square (its socket and service started): the
# trap's restart is not skipped by a once-mark set too early, so the worker the barrier stopped runs again.
barrier_world; echo term-at-start > "$W/systemctl.mode"
PATH="$W/bin:$PATH" timeout 90 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
w=$(cat "$W/ust/tensorsquare-worker@qh.service" 2> /dev/null); q=$(cat "$W/ust/tensorsquare@qh.service" 2> /dev/null)
if [ "$rc" != 0 ] && [ "$rc" != 124 ] && grep -q term-start "$W/run.log" && grep -q '^systemctl stop .*tensorsquare-worker@qh.service' "$W/systemctl.log" && [ "$w" = running ] && [ "$q" = running ] && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ] && [ -z "$(ls -A "$W/hold/run" 2> /dev/null)" ]; then
  ok "area 7: a TERM inside the barrier's restart of the Square still starts the worker again (the once-mark after the worker's start)"
else bad "area 7 (TERM in the restart): exit $rc; worker $w, Square $q; $(ls "$W/ts/offsite/qh/.barrier-worker" 2> /dev/null); holds $(ls -A "$W/hold/run" 2> /dev/null | tr '\n' ' '); $(tail -1 "$W/run.txt")"; fi
rm -rf "$W"
# QC-j1-r23-3: hold.sh's re-entry mark is set only once flock has won. A shell waits for
# the hold lock another process holds; a trap that runs in that wait takes the lock on its own (it waits too), never
# re-enters as though this shell held it; both then take it in turn.
W=$(mktemp -d)
sed -e "s#^HOLD_LOCK=.*#HOLD_LOCK=$W/hold.lock#" "$HERE/../hold.sh" > "$W/hold.sh"
flock "$W/hold.lock" sleep 3 & holder=$!
sleep 0.5
bash -c '
  . "$1"; holder=$2
  trap '\''if _hold_lock; then if kill -0 "$holder" 2> /dev/null; then echo TRAP-WITHOUT-LOCK; else echo TRAP-WITH-LOCK; fi; _hold_unlock; else echo TRAP-REFUSED; fi'\'' USR1
  ( sleep 0.6; kill -USR1 $$ ) &
  if _hold_lock; then echo OUTER-LOCKED; _hold_unlock; else echo OUTER-REFUSED; fi
' _ "$W/hold.sh" "$holder" > "$W/lock.txt" 2>&1
wait "$holder" 2> /dev/null
if grep -qx TRAP-WITH-LOCK "$W/lock.txt" && grep -qx OUTER-LOCKED "$W/lock.txt" && ! grep -q WITHOUT "$W/lock.txt"; then
  ok "area 2: a trap in the hold lock's wait takes the lock itself (it waits for the holder), never re-enters without it"
else bad "area 2 (the hold lock's re-entry mark): $(tr '\n' ' ' < "$W/lock.txt")"; fi
rm -rf "$W"
# The Bank's backup failing with "database is locked" (its own write held
# SQLite's lock past the 5 s busy timeout) is tried once more 10 s later: once, it passes; twice, the run stops as before
# ("the Bank backup did not run"), the Square and worker running again; any other failure is never tried again.
for bm in once twice other after; do
  barrier_world
  case "$bm" in once) echo 1 > "$W/bankbusy" ;; twice) echo 2 > "$W/bankbusy" ;; other) : > "$W/bankfail" ;; after) : > "$W/bankbusy-after" ;; esac
  PATH="$W/bin:$PATH" timeout 120 setsid -w bash "$W/deploy/recovery.sh" run qh > "$W/run.txt" 2>&1; rc=$?
  n=$(grep -c -- '--unit=tensorsquare-recovery-bank-' "$W/run.log"); w=$(cat "$W/ust/tensorsquare-worker@qh.service" 2> /dev/null); q=$(cat "$W/ust/tensorsquare@qh.service" 2> /dev/null)
  said=$(grep -c "its backup is tried once more in 10 s" "$W/run.txt")
  case "$bm" in
    once) [ "$rc" = 0 ] && [ "$n" = 2 ] && [ "$said" = 1 ] && grep -q 'database is locked' "$W/run.txt" ;;
    twice) [ "$rc" != 0 ] && [ "$rc" != 124 ] && [ "$n" = 2 ] && [ "$said" = 1 ] && grep -q "FAILED: the Bank backup did not run" "$W/run.txt" && [ "$w" = running ] && [ "$q" = running ] && [ ! -e "$W/ts/offsite/qh/.barrier-worker" ] ;;
    other) [ "$rc" != 0 ] && [ "$rc" != 124 ] && [ "$n" = 1 ] && [ "$said" = 0 ] && grep -q "the backup key is wrong" "$W/run.txt" && grep -q "FAILED: the Bank backup did not run" "$W/run.txt" ;;
    # (QC-post-ship-4: the lock after the backup was made: that backup is taken, never a second one made)
    after) [ "$rc" = 0 ] && [ "$n" = 1 ] && [ "$said" = 0 ] && grep -q "after its backup tensorbank-.*\.tbbk was made: that backup is taken, not made again" "$W/run.txt" && [ "$(ls "$W/state/bank/qh/backups/nightly/"*.tbbk | wc -l)" = 1 ] ;;
  esac && ok "a Bank backup that fails with \"database is locked\" ($bm): $( case "$bm" in once) echo "tried once more, passes" ;; twice) echo "tried once more, then the run stops, the Square and worker running" ;; other) echo "another error is never tried again" ;; after) echo "after the backup was made: that backup is taken, none made again" ;; esac )" \
    || bad "the Bank backup's retry ($bm): exit $rc; $n tries, said $said; worker $w, Square $q; $(tail -1 "$W/run.txt")"
  rm -rf "$W"
done
# J consult 5 (M7): the barrier reads a unit's state only through hold.sh's unit_state: no is-active on a service.
# (A timer's is-active, "$t" or a .timer by name, is the timers' own check, not a unit state the barrier reads.)
tl=$(grep -nE '^[^#]*(is-active|ActiveState|SubState)' "$SCRIPT" | grep -vE '\.timer|is-active (--quiet )?"\$t"|is-active exited \$trc')   # (the timer read's own refusal text)
if [ -z "$tl" ]; then ok "J consult 5: recovery.sh reads no service's state but through unit_state"; else bad "J consult 5: $(printf '%s\n' "$tl" | head -2 | tr '\n' ' ')"; fi

# QC-a3-rc3-3: the drill (stubbed above) checks the databases read only before history's verifier, which writes.
db_at=$(grep -nE '^[^#]*backup:verify-databases' "$SCRIPT" | head -1 | cut -d: -f1)
hist_at=$(grep -nE '^[^#]*backup:verify-history' "$SCRIPT" | head -1 | cut -d: -f1)
if [ -n "$db_at" ] && [ -n "$hist_at" ] && [ "$db_at" -lt "$hist_at" ]; then ok "rc3-3: the drill checks the databases read only before history's verifier"; else bad "rc3-3: the drill's database check is missing or after history's verifier"; fi

[ "$fails" = 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
