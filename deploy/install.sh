#!/usr/bin/env bash
# Installs (or updates) one Square on this host: the CLI wrappers, the systemd units, the instance's config, keys and
# state directories, then (re)starts its square, worker and Bank. Run as root: install.sh <handle> <port>.
# The Square listens on <port>; its Bank on <port+1> (MCP) and <port+2> (admin API), all on loopback.
# Each Square runs as its own system user, tsq-<handle> (systemd DynamicUser, AC-S18), and its Bank as another,
# tsb-<handle> (broad QC1-1): the Square's data is /var/lib/tensorsquare/<handle>, 0700 to the first, and its Bank's
# /var/lib/tensorsquare-bank/<handle>, 0700 to the second; its keys are root-only files under
# /srv/tensorsquare/keys/<handle>, handed to each by systemd. A Bank that ran as tsq-<handle> before is moved to its own
# user on the next run (below): its backup is held still meanwhile, and systemd re-owns its whole state directory, as
# it is, when the Bank starts as the new user. Nothing of it is copied or removed.
# A Square installed before that (data in /srv/tensorsquare/data/<handle>, run as tensorsquare) is moved over once:
# stopped, archived (root-only, beside its keys), moved, its config rewritten, started again.
# Touches only TensorSquare's own paths and units; never TensorBank's (/srv/tensorbank, tensorbank-*), the firewall,
# SSH, Docker or cloudflared.
set -euo pipefail
# QC-j1-r12-o10: no NODE_* setting from the caller reaches node here (NODE_OPTIONS would load other code).
for v in $(env | sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
handle="${1:-}"
port="${2:-}"
[[ "$handle" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "usage: install.sh <handle> <port>" >&2; exit 64; }
[[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65533 ] || { echo "port must be 1024-65533" >&2; exit 64; }
bank_mcp=$((port + 1))
bank_admin=$((port + 2))
for p in "$port" "$bank_mcp" "$bank_admin"; do
  case "$p" in
    7410 | 7411 | 7412) echo "7410-7412 are TensorBank's" >&2; exit 64 ;;
    # The host's own services (QC34-6): the gateway and the shared embedder.
    7400 | 7401 | 7402) echo "7400-7402 are the gateway's, the embedder's and the commons'" >&2; exit 64 ;;
  esac
done
TS=/srv/tensorsquare
SRC=$TS/src
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/hold.sh"
# TS_SRC (trials under TS_UNIT_PREFIX only): the unit templates, config examples and helpers
# from another checkout, and the units run that checkout's code from their first start (consult 2 T1: deploy/units.sh).
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/units.sh"
if [ -n "${TS_SRC:-}" ]; then
  [ "${TS_UNIT_PREFIX:-tensorsquare}" != tensorsquare ] || { echo "TS_SRC is for trials (with TS_UNIT_PREFIX) only" >&2; exit 64; }
  [ -f "$TS_SRC/deploy/install.sh" ] || { echo "TS_SRC isn't a TensorSquare checkout" >&2; exit 64; }
  SRC=$TS_SRC
fi
id tensorsquare >/dev/null
# Another Square's ports are never taken (each uses three).
for other in "$TS"/config/*.env; do
  [ -e "$other" ] || continue
  [ "$(basename "$other" .env)" = "$handle" ] && continue
  op=$(grep -m1 '^TS_PORT=' "$other" | cut -d= -f2-)
  [[ "$op" =~ ^[1-9][0-9]*$ ]] || continue
  if [ "$port" -le $((op + 2)) ] && [ $((port + 2)) -ge "$op" ]; then
    echo "ports $port-$((port + 2)) overlap $(basename "$other" .env)'s ($op-$((op + 2)))" >&2
    exit 64
  fi
done
# TS_UNIT_PREFIX (trials only): the units under other names, so a trial never replaces the
# templates running Squares use.
prefix="${TS_UNIT_PREFIX:-tensorsquare}"
[[ "$prefix" =~ ^[a-z][a-z0-9-]{1,20}$ ]] || { echo "bad TS_UNIT_PREFIX" >&2; exit 64; }
units=("$prefix@$handle.service" "$prefix-worker@$handle.service" "$prefix-bank@$handle.service")

# How many secrets a database holds sealed under a key: "0" only when known for certain (QC26-3). $2 lists
# "table|condition" pairs separated by ";": a table that doesn't exist holds none; any other failure is "unknown".
sealed_count() {
  [ -e "$1" ] || { echo 0; return; }
  (cd "$SRC/apps/square-server" && "$TS/toolchain/node/bin/node" -e '
const D = require("better-sqlite3");
const d = new D(process.argv[1], { readonly: true, fileMustExist: true });
let n = 0;
for (const spec of process.argv[2].split(";")) {
  const [table, where] = spec.split("|");
  if (!d.prepare("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get("table", table)) continue;
  n += d.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
}
console.log(n);' "$1" "$2") 2>/dev/null || echo unknown
}
# A new key: written, flushed, then published only if nothing is there (ln fails if it is). Root-only.
publish_key() {
  ( umask 077; tmp="$1.$$"; head -c 32 /dev/urandom | base64 > "$tmp" && sync "$tmp" && ln "$tmp" "$1"; rc=$?; rm -f "$tmp"; exit $rc ) || return 1
}

install -d -o root -g root -m 0755 $TS/bin
if [ "$prefix" = tensorsquare ]; then
  install -m 0755 -o root -g root $SRC/deploy/bin/tensorsquare $TS/bin/tensorsquare
  install -m 0755 -o root -g root $SRC/deploy/bin/tensorsquare-footprint $TS/bin/tensorsquare-footprint
fi
install -d -o root -g tensorsquare -m 0750 $TS/config $TS/config/bank
install -d -o root -g root -m 0700 $TS/keys $TS/keys/$handle
# systemd's own layout for DynamicUser state: /var/lib/private is root-only; the instance reaches its directory through
# /var/lib/tensorsquare/<handle> (a link systemd makes) inside its own namespace.
install -d -o root -g root -m 0700 /var/lib/private
install -d -o root -g root -m 0755 /var/lib/private/tensorsquare /var/lib/private/tensorsquare-bank
state=/var/lib/private/tensorsquare/$handle
bstate=/var/lib/private/tensorsquare-bank/$handle
env_file=$TS/config/$handle.env
bank_env=$TS/config/bank/$handle.env

# The move from the layout before AC-S18, once. Nothing is removed until it is in place: the old directory is archived
# first (a root-only tar beside the keys), then moved (same filesystem: a rename).
old=$TS/data/$handle
if [ -d "$old" ] && [ -e "$state" ]; then
  echo "$handle has data in both $old (before AC-S18) and $state: refusing to choose; look at both." >&2
  exit 1
fi
if [ -d "$old" ] && [ ! -e "$state" ]; then
  echo "Moving $handle to its own user and state directories..."
  systemctl stop "${units[@]}" 2>/dev/null || true
  # Stopped for certain (QC74-1): nothing of the old instance runs to change what is copied below.
  for u in "${units[@]}"; do
    if systemctl is-active --quiet "$u"; then
      echo "$u is still running: stop it, then run this again." >&2
      exit 1
    fi
  done
  archive=$TS/keys/$handle/pre-isolation-$(date -u +%Y%m%dT%H%M%SZ).tar
  ( umask 077; tar -C "$TS/data" -cf "$archive" "$handle" )
  sync "$archive"
  # The Bank's connector key leaves the data directory for a root-only file (handed to the Bank by systemd).
  # Only a regular file at exactly that path, no link on the way to it (QC74-1): a link could name another Square's key.
  src_key=$old/bank/config/connectors.key
  if [ -e "$src_key" ] || [ -L "$src_key" ]; then
    if [ -L "$src_key" ] || [ ! -f "$src_key" ] || [ "$(readlink -f "$src_key")" != "$src_key" ]; then
      echo "$src_key is not a plain file (a link?): refusing to move $handle; look at it." >&2
      exit 1
    fi
  fi
  if [ -s "$src_key" ] && [ ! -e "$TS/keys/$handle/connectors.key" ]; then
    ( umask 077; dd if="$src_key" of="$TS/keys/$handle/connectors.key.tmp" iflag=nofollow status=none )
    sync "$TS/keys/$handle/connectors.key.tmp"
    mv "$TS/keys/$handle/connectors.key.tmp" "$TS/keys/$handle/connectors.key"
    sync "$TS/keys/$handle"
  fi
  if [ -d "$old/bank" ]; then
    mv "$old/bank" "$bstate"
    if [ -e "$bstate/config/connectors.key" ] && cmp -s "$bstate/config/connectors.key" "$TS/keys/$handle/connectors.key"; then
      rm -f "$bstate/config/connectors.key"
    fi
  fi
  mv "$old" "$state"
  sync "$state" "$bstate" /var/lib/private/tensorsquare /var/lib/private/tensorsquare-bank 2>/dev/null || sync
  echo "Moved; the old layout is archived at $archive."
fi
# Config for the old layout is put right on every run (QC33-7), so a move interrupted after the data moved but before
# this finishes here. Both edits change nothing once done.
if [ -f "$env_file" ] && grep -qx "TS_DATA_DIR=$old" "$env_file"; then
  sed -i "s#^TS_DATA_DIR=.*#TS_DATA_DIR=/var/lib/tensorsquare/$handle#" "$env_file"
fi
if [ -f "$bank_env" ]; then
  sed -i -e "s#$old/bank/#/var/lib/tensorsquare-bank/$handle/#g" -e '/^TB_CONNECTORS_KEY_FILE=/d' "$bank_env"
fi

# The vault's master key: root-only, outside the instance's data; systemd hands it to the Square as the
# credential vault-key (tensorsquare@.service LoadCredential). Made once; never replaced (the vault's secrets are sealed
# under it).
if [ ! -s "$TS/keys/$handle/vault.key" ]; then
  # Never a new key over secrets sealed under the old one (QC25-8): restore the key file instead.
  # Sealed under it (M2-9): connections' secrets, and feeds' website-update tokens (stored in settings), as vault.ts counts.
  # And the ChatGPT plan's sealed rows and files (QC-b2-rc-33), as vault.ts counts them.
  held=$(sealed_count "$state/square.db" "vault_secrets|1=1;settings|k LIKE 'feed_dispatch_token:%';plan_attempts|verifier_sealed IS NOT NULL OR device_sealed IS NOT NULL;plan_calls|reply_sealed IS NOT NULL")
  # In the secrets folder the instance's env names, when it names one (rc2-27), else the default. Optional under
  # pipefail (a fresh install has no env file yet: QC-b2-rc3-1), and quotes stripped as systemd strips them (rc3-14).
  plan_secrets=$( { grep -E '^TS_SECRETS_DIR=' "$env_file" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2- | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
  if [ "$held" = "0" ] && ls "${plan_secrets:-$state/secrets}/plan" 2>/dev/null | grep -qE '^(tokens\.v1|incoming-|device-)'; then held=plan; fi
  if [ "$held" != "0" ]; then
    echo "The vault key of $handle ($TS/keys/$handle/vault.key) is missing or empty, and its vault holds secrets ($held): restore the key file; refusing to make a new one." >&2
    exit 1
  fi
  publish_key "$TS/keys/$handle/vault.key" || exit 1
fi
# The Bank's key for its connectors' secrets (bank/apps/server/src/google/seal.ts), with the same care (QC26-4).
if [ ! -s "$TS/keys/$handle/connectors.key" ]; then
  held=$(sealed_count "$bstate/data/tensorbank.db" "google_connection|client_sealed IS NOT NULL OR token_sealed IS NOT NULL;openrouter|key_sealed IS NOT NULL;github_connection|token_sealed IS NOT NULL;work_triggers|url_sealed IS NOT NULL OR secret_sealed IS NOT NULL")
  if [ "$held" != "0" ]; then
    echo "The Bank's connector key of $handle ($TS/keys/$handle/connectors.key) is missing or empty, and the Bank holds secrets sealed under it ($held): restore the key file; refusing to make a new one." >&2
    exit 1
  fi
  publish_key "$TS/keys/$handle/connectors.key" || exit 1
fi
# The key the Bank's own backups are sealed under (B12, tensorsquare-bank-backup@.service): root-only, made once, never
# a new one while backups sealed under the old one exist (they could no longer be read).
if [ ! -s "$TS/keys/$handle/bank-backup.key" ]; then
  # Sealed backups are in backups/nightly (bank/apps/server/src/backup.ts BACKUP_DIR); other files there are TensorBank's
  # own pre-migration snapshots, not sealed under this key.
  if [ -d "$bstate/backups/nightly" ] && [ -n "$(find "$bstate/backups/nightly" -type f -print -quit 2>/dev/null)" ]; then
    echo "The Bank's backup key of $handle ($TS/keys/$handle/bank-backup.key) is missing or empty, and its backups directory holds backups sealed under it: restore the key file; refusing to make a new one." >&2
    exit 1
  fi
  publish_key "$TS/keys/$handle/bank-backup.key" || exit 1
fi
# The key the Square shares with its Bank (bank/tokens.ts; QC64-1): root-only here, handed to the square, worker, Bank
# and Bank backup units as a credential. It used to be the Square's own secrets/bank.key, in its writable state, which
# systemd (as root) read for the Bank: a Square could have pointed that path at another's. Taken over from there once,
# only if it is a plain file reached through no link; otherwise a new one (the Bank only needs the two to agree).
# Nothing of this Square runs while its old key is checked and copied (QC65-1): its square, worker, Bank and backup are
# held (deploy/hold.sh, a runtime hold) and stopped, its backup timer stopped. Held, never masked (broad QC4-1): a masked
# socket-activated service fails its socket on the first connection, which closes the port, and another process could
# then bind it and receive what the gateway sends there. A held unit can still be started by its socket, but the start
# waits before any of its code runs: the socket keeps listening and the connection waits in the backlog. Every port
# that was listening is checked listening again (ss) while held. Under the Square's lock (deploy/recovery.sh's barrier
# holds the same way, and lifts its own holds as it ends); the holds are lifted on any exit. A run killed before that
# leaves a marker: the next run finishes the move under that hold, then lifts it (a reboot drops both with /run).
# Started again below.
key_quiet=("${units[@]}" "$prefix-bank-backup@$handle.service")
key_marker="$HOLD_RUN/$prefix-install-$handle"
key_lock() {
  [ -d "$TS/cutover/state" ] || install -d -m 0700 "$TS/cutover/state"
  exec {key_lk}>>"$TS/cutover/state/$prefix-$handle.lock"
  # QC-j1-r13-18 = o8: only flock's "held" (75, here after 20 minutes) is still running; any other failure is said as such.
  local rc=0; flock -w 1200 -E 75 "$key_lk" || rc=$?
  [ "$rc" = 0 ] || { if [ "$rc" = 75 ]; then echo "a recovery point, cutover or restore of $handle is still running: run this again later (nothing changed)" >&2; else echo "couldn't take $handle's lock (flock exit $rc): nothing changed" >&2; fi; exit 1; }
}
key_unlock() { exec {key_lk}>&-; }
key_release() { # this install's runtime holds only: another operation's persistent hold stays
  unhold_units_runtime "install $handle" "${key_quiet[@]}" >/dev/null 2>&1 || true
  rm -f "$key_marker"
}
sock_port() { systemctl show -p Listen --value "$1" 2>/dev/null | sed -nE 's/.*:([0-9]+) \(Stream\).*/\1/p' | head -1; }
key_resumed=0
[ -e "$key_marker" ] && key_resumed=1
if [ ! -s "$TS/keys/$handle/bank.key" ]; then
  key_lock
  # An interrupted run's hold is kept, not lifted first: lifted, a start waiting in it would run before the key is in place.
  [ $key_resumed = 0 ] || echo "taking over from an interrupted install of $handle, its hold still in place"
  key_ports=()
  for s in "$prefix@$handle.socket" "$prefix-bank-mcp@$handle.socket" "$prefix-bank-admin@$handle.socket"; do
    if systemctl is-active --quiet "$s"; then p=$(sock_port "$s"); [ -z "$p" ] || key_ports+=("$p"); fi
  done
  install -d -m 0700 "$HOLD_RUN"; : > "$key_marker"
  trap key_release EXIT
  hold_units runtime "install $handle" "${key_quiet[@]}" || { echo "$handle is held by another operation (above): its key wasn't taken over" >&2; exit 1; }
  systemctl stop "$prefix-bank-backup@$handle.timer" "${key_quiet[@]}" >/dev/null 2>&1 || true
  for u in "${key_quiet[@]}"; do
    not_running "$u" || { echo "$u is still running: its key wasn't taken over" >&2; exit 1; }
    [ "$(systemctl show -p LoadState --value "$u" 2>/dev/null)" != loaded ] || is_held "$u" || { echo "$u could not be held: its key wasn't taken over" >&2; exit 1; }
  done
  for p in "${key_ports[@]}"; do listening "$p" || { echo "port $p of $handle stopped listening while it was held: its key wasn't taken over" >&2; exit 1; }; done
  # Trials only (TS_INSTALL_TRIAL_PAUSE): wait here, held, while the trial connects to the ports and tries to bind them.
  if [ -n "${TS_INSTALL_TRIAL_PAUSE:-}" ] && [ "$prefix" != tensorsquare ]; then
    : > "$TS_INSTALL_TRIAL_PAUSE.reached"
    for _ in $(seq 1 600); do [ -e "$TS_INSTALL_TRIAL_PAUSE" ] || break; sleep 0.2; done
    # Leaving the pause (released by the trial, or after 2 minutes): from here the key is copied and the hold lifted.
    if [ -e "$TS_INSTALL_TRIAL_PAUSE" ]; then echo timeout; else echo released; fi > "$TS_INSTALL_TRIAL_PAUSE.left"
  fi
  old_key="$state/secrets/bank.key"
  if [ -f "$old_key" ] && [ ! -L "$old_key" ] && [ ! -L "$state/secrets" ] && [ ! -L "$state" ] && [ "$(readlink -f "$old_key")" = "$old_key" ]; then
    ( umask 077; tmp="$TS/keys/$handle/bank.key.$$"; cp --no-dereference "$old_key" "$tmp" && sync "$tmp" && ln "$tmp" "$TS/keys/$handle/bank.key"; rc=$?; rm -f "$tmp"; exit $rc ) || exit 1
  else
    ( umask 077; tmp="$TS/keys/$handle/bank.key.$$"; head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=' > "$tmp" && sync "$tmp" && ln "$tmp" "$TS/keys/$handle/bank.key"; rc=$?; rm -f "$tmp"; exit $rc ) || exit 1
  fi
  for p in "${key_ports[@]}"; do listening "$p" || { echo "port $p of $handle stopped listening while it was held" >&2; exit 1; }; done
  key_release
  trap - EXIT
  key_unlock
  [ $key_resumed = 0 ] || echo "lifted the hold an interrupted install of $handle left in place"
elif [ $key_resumed = 1 ]; then
  # Killed after the key was in place: only its hold is left.
  key_lock; key_release; key_unlock
  echo "lifted the hold an interrupted install of $handle left in place"
fi
# On disk before anything can seal under them, whoever made them.
sync "$TS/keys/$handle/vault.key" "$TS/keys/$handle/connectors.key" "$TS/keys/$handle/bank-backup.key" "$TS/keys/$handle/bank.key" "$TS/keys/$handle" "$TS/keys" "$TS"

if [ ! -f "$env_file" ]; then
  sed -e "s/^TS_HANDLE=.*/TS_HANDLE=$handle/" -e "s#^TS_DATA_DIR=.*#TS_DATA_DIR=/var/lib/tensorsquare/$handle#" \
      -e "s/^TS_PORT=.*/TS_PORT=$port/" -e "s#^TS_PUBLIC_URL=.*#TS_PUBLIC_URL=http://127.0.0.1:$port#" \
      -e "s#^TS_BANK_ADMIN_URL=.*#TS_BANK_ADMIN_URL=http://127.0.0.1:$bank_admin/#" \
      -e "s#^TS_BANK_MCP_URL=.*#TS_BANK_MCP_URL=http://127.0.0.1:$bank_mcp/mcp#" \
      -e "s#$LIVE_SRC#$SRC#g" \
      $SRC/deploy/instance.env.example > "$env_file"
elif ! grep -q '^TS_BANK_ADMIN_URL=' "$env_file"; then
  # A Square installed before B2 gets its Bank.
  {
    echo "# This Square's Bank (tensorsquare-bank@$handle), on loopback: its admin API, its MCP endpoint and its web app."
    echo "TS_BANK_ADMIN_URL=http://127.0.0.1:$bank_admin/"
    echo "TS_BANK_MCP_URL=http://127.0.0.1:$bank_mcp/mcp"
    echo "TS_BANK_WEB_DIR=$SRC/bank/apps/web/dist"
  } >> "$env_file"
fi
chown root:tensorsquare "$env_file"
chmod 0640 "$env_file"

if [ ! -f "$bank_env" ]; then
  sed -e "s#/var/lib/tensorsquare-bank/alice/#/var/lib/tensorsquare-bank/$handle/#" \
      -e "s#^TB_PUBLIC_URL=.*#TB_PUBLIC_URL=http://127.0.0.1:$bank_mcp#" \
      -e "s/^TB_PUBLIC_PORT=.*/TB_PUBLIC_PORT=$bank_mcp/" -e "s/^TB_ADMIN_PORT=.*/TB_ADMIN_PORT=$bank_admin/" \
      -e "s#^TB_SQUARE_UI_URL=.*#TB_SQUARE_UI_URL=$(grep -m1 '^TS_PUBLIC_URL=' "$env_file" | cut -d= -f2-)/bank#" \
      -e "s#^TB_SQUARE_URL=.*#TB_SQUARE_URL=http://127.0.0.1:$port#" \
      -e "s#$LIVE_SRC#$SRC#g" \
      $SRC/deploy/bank.env.example > "$bank_env"
  chown root:tensorsquare "$bank_env"
  chmod 0640 "$bank_env"
fi
if ! grep -q '^TB_SQUARE_UI_URL=' "$bank_env"; then
  echo "TB_SQUARE_UI_URL=$(grep -m1 '^TS_PUBLIC_URL=' "$env_file" | cut -d= -f2-)/bank" >> "$bank_env"
fi
# Where the Bank reaches its Square (B16, the vault token source): on this host, for a Google token when it syncs.
if ! grep -q '^TB_SQUARE_URL=' "$bank_env"; then
  echo "TB_SQUARE_URL=http://127.0.0.1:$port" >> "$bank_env"
fi
# The TensorSquare directory (B13, deploy/install-commons.sh), once the Commons is installed: the Square lists itself there
# when, and only when, its owner makes it Discoverable with the directory on.
if [ -e /etc/systemd/system/tensor-commons.service ] && ! grep -q '^TS_COMMONS_URL=' "$env_file"; then
  printf '%s\n' "# The host's Commons (tensor-commons), on loopback." "TS_COMMONS_URL=http://127.0.0.1:7402" >> "$env_file"
fi
# Meaning search through the host's shared embedder (B11, deploy/install-embed.sh), once it is installed: the Bank then
# loads no model of its own. Records saved meanwhile are embedded in the background.
if [ -e /etc/systemd/system/tensor-embed.service ] && ! grep -q '^TB_EMBED_URL=' "$bank_env"; then
  sed -i 's/^TB_VECTORS=off$/TB_VECTORS=on/' "$bank_env"
  printf '%s\n' "# The host's shared embedder (tensor-embed), on loopback." "TB_EMBED_URL=http://127.0.0.1:7401" >> "$bank_env"
fi

# The Bank's directories. Made here as root when new; systemd gives the whole state directory to the Bank's user
# (tsb-<handle>) when it starts (it changes the owner of everything below a directory whose owner isn't that user).
# Made later, they take the owner of the directory they're in.
install -d -m 0700 "$bstate"
for d in data artifacts backups secrets models; do
  if [ ! -d "$bstate/$d" ]; then
    install -d -m 0700 "$bstate/$d"
    chown --reference="$bstate" "$bstate/$d"
  fi
done
sync "$bstate" /var/lib/private/tensorsquare-bank

# The Bank's own user (broad QC1-1). The templates installed below are every Square's on this host. A Bank still
# running as its Square's user (tsq-<handle>, as before) must never meet a backup that already runs as tsb-<handle> over
# the same state: systemd would re-own the state under the running Bank. So for each Square whose Bank runs as another
# user than its own, before the templates change: its recovery runs are held off (deploy/recovery.sh's per-Square
# lock; a run in progress is waited for) and its backup timer stopped (a backup in progress is waited for, never cut
# short). Once they have changed, its Bank is restarted as its own user, then its timer started again. Its data stays
# exactly where it is; systemd re-owns it as the Bank starts. A rerun finds nothing left to move.
bank_user() { # the user a Square's running Bank runs as; nothing if it doesn't run
  local pid uid
  pid=$(systemctl show -p MainPID --value "$prefix-bank@$1.service" 2>/dev/null || true)
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  uid=$(awk '/^Uid:/ { print $2 }' "/proc/$pid/status" 2>/dev/null || true)
  [ -n "$uid" ] || return 0
  getent passwd "$uid" | cut -d: -f1 || echo "uid-$uid"
}
busy() { case "$(systemctl show -p ActiveState --value "$1" 2>/dev/null)" in active | activating | deactivating | reloading) return 0 ;; esac; return 1; }
restart_timers() { # each moving Square's backup timer that is enabled (not one a closed cutover masked)
  local h
  for h in "$@"; do
    [ "$(systemctl is-enabled "$prefix-bank-backup@$h.timer" 2>/dev/null)" = enabled ] && systemctl start "$prefix-bank-backup@$h.timer" || true
  done
}
moving=()
for cfg in "$TS"/config/bank/*.env; do
  [ -e "$cfg" ] || continue
  h=$(basename "$cfg" .env)
  [[ "$h" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || continue
  u=$(bank_user "$h")
  if [ -n "$u" ] && [ "$u" != "tsb-$h" ]; then echo "$h's Bank runs as $u: moving it to its own user, tsb-$h"; moving+=("$h"); fi
done
for h in "${moving[@]}"; do
  if [ -d "$TS/cutover/state" ]; then
    exec {lk}>>"$TS/cutover/state/$prefix-$h.lock"
    rc=0; flock -w 1200 -E 75 "$lk" || rc=$?
    [ "$rc" = 0 ] || { restart_timers "${moving[@]}"; if [ "$rc" = 75 ]; then echo "a recovery point, cutover or restore of $h is still running: run this again later (no unit changed)" >&2; else echo "couldn't take $h's lock (flock exit $rc): no unit changed" >&2; fi; exit 1; }
  fi
  systemctl stop "$prefix-bank-backup@$h.timer" >/dev/null 2>&1 || true
  for _ in $(seq 1 1200); do busy "$prefix-bank-backup@$h.service" || break; sleep 1; done
  if busy "$prefix-bank-backup@$h.service"; then
    restart_timers "${moving[@]}"
    echo "$h's Bank backup is still running after 20 minutes: run this again once it is done (no unit changed)" >&2
    exit 1
  fi
done

# A trial (TS_SRC) installs each template rendered (consult 2 T1): its units run the candidate from their first start
# and name each other by the trial's prefix, checked below before anything is loaded. A live install takes them as they are.
put_unit() { # put_unit <template> <unit file>
  if [ -n "${TS_SRC:-}" ]; then
    { render_unit "$1" "$TS_SRC" "$prefix" > "$2.tmp" && install -m 0644 -o root -g root "$2.tmp" "$2" && rm -f "$2.tmp"; } || { rm -f "$2.tmp"; exit 1; }
  else install -m 0644 -o root -g root "$1" "$2"; fi
}
for kind in "" -worker -bank; do
  put_unit "$SRC/deploy/systemd/tensorsquare$kind@.service" "/etc/systemd/system/$prefix$kind@.service"
done
for kind in "" -bank-mcp -bank-admin; do
  put_unit "$SRC/deploy/systemd/tensorsquare$kind@.socket" "/etc/systemd/system/$prefix$kind@.socket"
done
# The Bank's own daily backup (B12): a oneshot and its timer.
for kind in service timer; do
  put_unit "$SRC/deploy/systemd/tensorsquare-bank-backup@.$kind" "/etc/systemd/system/$prefix-bank-backup@.$kind"
done
if [ -n "${TS_SRC:-}" ]; then
  for f in "/etc/systemd/system/$prefix"@.service "/etc/systemd/system/$prefix"-{worker,bank,bank-backup}@.service; do
    if grep -q "$LIVE_SRC" "$f"; then echo "$f still names the live code root: nothing loaded or started" >&2; exit 70; fi
  done
  # QC-j1-r3-16: the settings files too (the web build, the playbooks): a trial serves the candidate's, never the live.
  for f in "$env_file" "$bank_env"; do
    if grep -v '^#' "$f" | grep -q "$LIVE_SRC"; then echo "$f still names the live code root: nothing loaded or started" >&2; exit 70; fi
  done
fi
# The ports are sockets systemd holds (QC35-1): bound while a process stops and restarts, so no other process on the
# host (another Square, compromised) can take one and receive what the gateway or the Square sends there (cookies, keys,
# the owner's token to its Bank). The addresses, per Square, from its config, as drop-ins.
sq_port=$(grep -m1 '^TS_PORT=' "$env_file" | cut -d= -f2-)
b_mcp=$(grep -m1 '^TB_PUBLIC_PORT=' "$bank_env" | cut -d= -f2-)
b_admin=$(grep -m1 '^TB_ADMIN_PORT=' "$bank_env" | cut -d= -f2-)
for p in "$sq_port" "$b_mcp" "$b_admin"; do
  [[ "$p" =~ ^[1-9][0-9]{3,4}$ ]] || { echo "$handle's config names a port that isn't one ($p)" >&2; exit 1; }
done
dropin() {
  install -d -o root -g root -m 0755 "/etc/systemd/system/$1.d"
  printf '%s\n' "# Written by deploy/install.sh for $handle (QC35-1)." "${@:2}" >"/etc/systemd/system/$1.d/$prefix.conf"
  chmod 0644 "/etc/systemd/system/$1.d/$prefix.conf"
}
sockets=("$prefix@$handle.socket" "$prefix-bank-mcp@$handle.socket" "$prefix-bank-admin@$handle.socket")
dropin "${sockets[0]}" "[Socket]" "ListenStream=127.0.0.1:$sq_port" "FileDescriptorName=$sq_port"
dropin "${sockets[1]}" "[Socket]" "ListenStream=127.0.0.1:$b_mcp" "FileDescriptorName=$b_mcp" "Service=${units[2]}"
dropin "${sockets[2]}" "[Socket]" "ListenStream=127.0.0.1:$b_admin" "FileDescriptorName=$b_admin" "Service=${units[2]}"
dropin "${units[2]}" "[Unit]" "Requires=${sockets[1]} ${sockets[2]}" "After=${sockets[1]} ${sockets[2]}" "[Service]" "Sockets=${sockets[1]} ${sockets[2]}"
# Earlier drop-ins that only limited binding (QC35-1's first try: this host's systemd can't enforce them).
rm -f "/etc/systemd/system/${units[0]}.d/ports.conf" "/etc/systemd/system/${units[1]}.d/ports.conf" "/etc/systemd/system/${units[2]}.d/ports.conf"
systemctl daemon-reload
systemctl enable "${units[@]}" "${sockets[@]}" >/dev/null
# A process still binding its port itself (installed before the sockets) lets go of it first; then systemd takes the
# ports, then the processes start on them.
for i in 0 2; do
  if systemctl is-active --quiet "${units[$i]}" && ! systemctl is-active --quiet "${sockets[$i]}"; then systemctl stop "${units[$i]}"; fi
done
systemctl start "${sockets[@]}"
# The square first, then its Bank and worker (the Bank's key is root's, made above: QC64-1).
systemctl restart "${units[0]}"
systemctl restart "${units[2]}" "${units[1]}"
# Other Squares' Banks being moved to their own users (above): restarted as them, without waiting here (one may be held
# by an operation of its own); each backup unit is ordered after its Bank, so a backup its timer starts waits for it.
for h in "${moving[@]}"; do [ "$h" = "$handle" ] || systemctl restart --no-block "$prefix-bank@$h.service"; done
# The Bank's daily backup, only once its Bank runs as the Bank's own user (broad QC1-1).
systemctl enable --now "$prefix-bank-backup@$handle.timer" >/dev/null
restart_timers "${moving[@]}"
sleep 3
systemctl is-active "${units[@]}" "${sockets[@]}"
curl -fsS "http://127.0.0.1:$port/healthz"; echo
curl -fsS "http://127.0.0.1:$bank_mcp/healthz"; echo
