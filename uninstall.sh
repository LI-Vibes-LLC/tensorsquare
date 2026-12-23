#!/usr/bin/env bash
# Removes TensorSquare. Your data (the database, files, backups and keys) stays unless you add --delete-data.
#   tensorsquare uninstall                 remove the app, keep the data folder and config.env
#   tensorsquare uninstall --delete-data   remove the data too (asks you to type "delete")
# Never touches Tailscale. In T3 Code, Claude Code and Codex it takes out its own entries and nothing else. Deletes only
# what TensorSquare made, by its exact names; anything else is left and listed. Nothing is removed by walking a folder
# that could hold your data.
set -euo pipefail
# "su -" and "sudo -iu <account>" do not say where that account's services are. Without it they look like they are not there.
[ -n "${XDG_RUNTIME_DIR:-}" ] || [ ! -d "/run/user/$(id -u)" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"

TS_HOME="${TS_HOME:-$HOME/.tensorsquare}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MARK="# Made by the TensorSquare installer."
DELETE_DATA=no
YES=no
for a in "$@"; do
  case "$a" in
    --delete-data) DELETE_DATA=yes ;;
    --yes) YES=yes ;;
    *) echo "Unknown option: $a" >&2; exit 1 ;;
  esac
done
[ -d "$TS_HOME" ] || { echo "TensorSquare is not installed in $TS_HOME."; exit 0; }
stop_here() { echo "Stopped: $*" >&2; echo "Nothing was removed." >&2; exit 1; }

# --- Checks shared by install.sh and uninstall.sh (test/shell.test.ts keeps the two copies the same) ---------------
# A path every reader takes the same way (the service manager, the shell, the command): letters, numbers, . _ - / only.
plain_path() { [[ "$1" =~ ^/[A-Za-z0-9._/-]*$ ]] && [[ "$1/" != *//* && "$1/" != */./* && "$1/" != */../* ]]; }
# config.env holds comments, blank lines and NAME=value with a plain value: nothing a shell would run or split.
bad_config_line() { # <file>: prints the first line that is not like that and succeeds; fails when every line is fine
  local n=0 l
  while IFS= read -r l || [ -n "$l" ]; do
    n=$((n + 1))
    [[ -z "$l" || "$l" =~ ^[[:space:]]*# || "$l" =~ ^[A-Z_][A-Z0-9_]*=[A-Za-z0-9._/:@%+,=-]*$ ]] || { printf 'line %s: %s\n' "$n" "$l"; return 0; }
  done < "$1"
  return 1
}
# Why TensorSquare's own folder cannot be used, or nothing when it can.
home_problem() { # <ts_home>
  plain_path "$1" || { echo "only letters, numbers, dots, dashes, underscores and slashes can be in its path, and it must be a full path with no . or .. in it"; return; }
  case "$(readlink -m "$HOME")/" in "$(readlink -m "$1")/"*) echo "it is your home folder, or holds it" ;; esac
}
# Why a data folder cannot be used, or nothing when it can. It must not be, hold or lie inside anything the installer or
# the uninstaller manages; inside TensorSquare's own folder only <that folder>/data may hold data.
data_folder_problem() { # <data> <ts_home>
  local d h a
  plain_path "$1" || { echo "only letters, numbers, dots, dashes, underscores and slashes can be in its path, and it must be a full path with no . or .. in it"; return; }
  d="$(readlink -m "$1")"; h="$(readlink -m "$2")"
  [ "$d" != "$h/data" ] || return 0
  [ "$d" != "$h" ] || { echo "it is TensorSquare's own folder"; return; }
  case "$d/" in "$h/"*) echo "it is inside TensorSquare's own folder $h, where only $h/data may hold data"; return ;; esac
  case "$h/" in "$d/"*) echo "it holds TensorSquare's own folder $h"; return ;; esac
  case "$(readlink -m "$HOME")/" in "$d/"*) echo "it is your home folder, or holds it"; return ;; esac
  for a in "$(readlink -m "$UNIT_DIR")" "$(readlink -m "$HOME/.local/bin")"; do
    case "$d/" in "$a/"*) echo "it is inside $a"; return ;; esac
    case "$a/" in "$d/"*) echo "it holds $a"; return ;; esac
  done
  # Not inside another TensorSquare: its own folder, or another data folder (and its backups).
  a="$(dirname "$d")"
  while [ "$a" != / ]; do
    if [ -e "$a/square.db" ] || grep -qsF "$MARK" "$a/config.env"; then echo "it is inside $a, which belongs to another TensorSquare"; return; fi
    a="$(dirname "$a")"
  done
}
# Whose a unit file is: none (not there), foreign (not made by the installer), ours, or other:<folder> (another copy).
unit_owner() { # <file>
  local h
  [ -e "$1" ] || { echo none; return; }
  grep -qF "$MARK" "$1" || { echo foreign; return; }
  h="$(sed -n 's/^# Installation: //p; s/^Environment=TS_HOME=//p' "$1" | head -1)"
  # A timer made before units named their installation goes with the service beside it.
  [ -n "$h" ] || { [ "${1##*/}" = tensorsquare-backup.timer ] && unit_owner "${1%/*}/tensorsquare-backup.service" || echo foreign; return; }
  if [ "$h" = "$TS_HOME" ]; then echo ours; else echo "other:$h"; fi
}
# Names the installer gives what it puts in its own folders. Nothing else there is removed.
RELEASE_NAME='^([0-9A-Za-z.+-]+-[0-9a-f]{12}|\.copy\.[A-Za-z0-9]{6})$'
RUNTIME_NAME='^(node-v[0-9]+\.[0-9]+\.[0-9]+-linux-(x64|arm64)|\.unpack\.[A-Za-z0-9]{6})$'
DOWNLOAD_NAME='^(node-v[0-9]+\.[0-9]+\.[0-9]+-linux-(x64|arm64)\.tar\.gz(\.part)?|(source|upgrade)\.[A-Za-z0-9]{6})$'
# A folder holding a database, a key or a backup anywhere inside is someone's data, whatever its name.
holds_data() { [ -n "$(find "$1" \( -name 'square.db*' -o -name backup.key -o -name '*.tsbk' \) -print -quit 2>/dev/null)" ]; }
# Removes, inside one folder, only the entries whose names match (folders whole: they are the installer's copies). A
# matching folder that holds data stays, and is named.
rm_named() { # <dir> <pattern>
  local d="$1" re="$2" f
  [ -d "$d" ] && [ ! -L "$d" ] || return 0
  for f in "$d"/* "$d"/.[!.]* "$d"/..?*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    [[ "${f##*/}" =~ $re ]] && [ ! -L "$f" ] || continue
    if [ -d "$f" ] && holds_data "$f"; then
      printf 'Note: %s holds data (a database, key or backup), so it was left alone.\n' "$f"
      continue
    fi
    rm -rf "$f"
  done
  rmdir "$d" 2>/dev/null || true
}
# --- end of the shared checks --------------------------------------------------------------------------------------

# Removes, inside one folder, only the files whose names match exactly; then the folder itself if nothing else is in it.
rm_known() { # <dir> <pattern>
  local d="$1" re="$2" f n
  if [ ! -d "$d" ] || [ -L "$d" ]; then return 0; fi
  for f in "$d"/* "$d"/.[!.]* "$d"/..?*; do
    if [ ! -e "$f" ] && [ ! -L "$f" ]; then continue; fi
    n="${f##*/}"
    if [[ "$n" =~ $re ]] && [ ! -L "$f" ] && { [ -f "$f" ] || [ -S "$f" ]; }; then rm -f "$f"; fi
  done
  rmdir "$d" 2>/dev/null || true
}
# The file types the app keeps (src/square/files.ts) and its 12-character ids (src/core/util.ts).
FILE_ID='f_[A-Za-z0-9_-]{12}\.(webm|m4a|mp3|wav|ogg|mp4|png|jpg|svg)'
# A data folder's own files: the database, the erased list, and files/ (f_<id>.<type>, and .f_<id>.<type>.tmp while saving).
rm_data() { # <dir>
  rm_known "$1/files" "^($FILE_ID|\\.$FILE_ID\\.tmp)\$"
  rm_known "$1" '^(square\.db(-wal|-shm|-journal)?|erased\.list(\.[0-9]+\.tmp)?)$'
}

# --- Where things are, checked before anything is removed ---------------------------------------------------------
problem="$(home_problem "$TS_HOME")"
[ -z "$problem" ] || stop_here "$TS_HOME cannot be TensorSquare's folder: $problem."
# The same data folder the app, the installer and the command use: the one config.env names. It is read, never run.
CONFIG="$TS_HOME/config.env"
ORIGIN=""; DATA=""; PORT=""
if [ -f "$CONFIG" ]; then
  if bad="$(bad_config_line "$CONFIG")"; then
    stop_here "$CONFIG is not in a form that can be read safely ($bad). Each line must be a comment or NAME=value, with no spaces, quotes or \$ in the value. Fix that line, then run this again."
  fi
  ORIGIN="$(sed -n 's/^TS_PUBLIC_ORIGIN=//p' "$CONFIG" | tail -1)"
  DATA="$(sed -n 's/^TS_DATA=//p' "$CONFIG" | tail -1)"
  PORT="$(sed -n 's/^TS_PORT=//p' "$CONFIG" | tail -1)"
fi
DATA="${DATA:-$TS_HOME/data}"
problem="$(data_folder_problem "$DATA" "$TS_HOME")"
[ -z "$problem" ] || stop_here "the data folder in $CONFIG, $DATA, cannot be TensorSquare's: $problem. Put TS_DATA back to the folder TensorSquare was installed with, then run this again."
export TS_HOME TS_DATA="$DATA" TS_PUBLIC_ORIGIN="$ORIGIN"
[ -z "$PORT" ] || export TS_PORT="$PORT"

if [ "$DELETE_DATA" = yes ] && [ "$YES" != yes ]; then
  echo "This deletes everything TensorSquare holds: memory, drafts, recordings, and every backup in $DATA/backups."
  echo "If you might want it back, first copy these somewhere else:"
  echo "  $DATA/backups                (the backups, with erased.list beside them)"
  echo "  $DATA/keys/backup.key        (without it no backup can be opened)"
  read -r -p "Type delete to go on: " answer
  [ "$answer" = delete ] || { echo "Nothing changed."; exit 1; }
fi

# --- Stop it. A unit file is this copy's only with the mark and this folder's name in it. ------------------------
OURS=()
for u in tensorsquare-update.service tensorsquare-backup.timer tensorsquare-backup.service tensorsquare.service; do
  f="$UNIT_DIR/$u"
  owner="$(unit_owner "$f")"
  case "$owner" in
    ours) OURS+=("$u") ;;
    other:*) echo "Note: $f belongs to the TensorSquare in ${owner#other:}, so it was left alone." ;;
    foreign) echo "Note: $f was not made by the TensorSquare installer, so it was left alone." ;;
  esac
done
MANAGER=no
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then MANAGER=yes; fi
NODE="$TS_HOME/node/bin/node"
cli() { "$NODE" --disable-warning=ExperimentalWarning "$TS_HOME/app/bin/cli.ts" "$@"; }
# Out of every T3 Code and every settings file it was put into, so that no agent goes on asking for a program that is gone.
# Works with the app running or stopped, and says what it could not reach. With --delete-data also the connector that the
# one line put here, and the names of the other computers that have one: the list goes with the data.
if [ -x "$NODE" ] && [ -f "$TS_HOME/app/bin/cli.ts" ]; then
  if [ "$DELETE_DATA" = yes ]; then cli leave --all; else cli leave; fi \
    || echo "Note: what TensorSquare put into T3 Code, Claude Code and Codex could not be taken out. docs/undo-everything.md names each place."
elif compgen -G "$DATA/keys/t3-memory-*" >/dev/null; then
  echo "Note: without the app's copy of Node nothing could be taken out of T3 Code, Claude Code and Codex. If they still have it:"
  echo "  T3 Code: Settings, MCP servers, tensorbank. Claude Code and Codex: the lines with tensorbank.mjs in"
  echo "  $HOME/.claude/settings.json and $HOME/.codex/hooks.json"
fi
if [ "$DELETE_DATA" = yes ] && [ -f "$HOME/.tensorbank/connector.json" ]; then
  echo "Note: $HOME/.tensorbank holds a connector and its key. If it was for this TensorSquare, take it out with:"
  echo "  node $HOME/.tensorbank/tensorbank.mjs --remove"
fi
NOT_OFF=()
if [ "$MANAGER" = yes ]; then
  for u in "${OURS[@]}"; do systemctl --user stop "$u" >/dev/null 2>&1 || NOT_OFF+=("$u"); done
fi
# Whatever still answers on this data folder's socket (a copy started by hand, or a service this session cannot reach)
# is asked to stop there. Nothing is removed until nothing answers.
if [ -x "$NODE" ] && [ -f "$TS_HOME/app/bin/cli.ts" ]; then
  rc=0; cli running >/dev/null 2>&1 || rc=$?
  if [ "$rc" != 3 ]; then
    cli stop >/dev/null 2>&1 || true
    rc=0; cli running >/dev/null 2>&1 || rc=$?
    if [ "$rc" != 3 ]; then
      echo "TensorSquare still answers on $DATA/run/control.sock and did not stop. Stop it, then run this again. The app and your data are still here." >&2
      exit 1
    fi
  fi
  echo "TensorSquare is stopped."
else
  echo "Note: the app's own copy of Node is missing, so whether a copy started by hand is still running could not be checked."
fi

# --- Remove the service files: ours go whether or not the service manager can be reached. --------------------------
if [ "$MANAGER" = yes ]; then
  for u in "${OURS[@]}"; do systemctl --user disable "$u" >/dev/null 2>&1 || NOT_OFF+=("$u"); done
fi
for u in "${OURS[@]}"; do
  rm -f "$UNIT_DIR/$u"
  # What `systemctl disable` removes, removed here too, so nothing points at a file that is gone.
  for l in "$UNIT_DIR"/*.wants/"$u"; do
    if [ -L "$l" ] && [ "$(readlink "$l")" = "$UNIT_DIR/$u" ]; then rm -f "$l"; fi
  done
done
if [ "$MANAGER" = yes ]; then systemctl --user daemon-reload >/dev/null 2>&1 || true; fi
if [ "${#OURS[@]}" -gt 0 ]; then
  if [ "$MANAGER" = no ]; then
    echo "Removed the background service files. The service manager could not be reached from this session, so it was not"
    echo "told: the daily backup may stay loaded until you log out or restart the machine, and then it is gone."
    echo "To clear it now, from a normal login: systemctl --user daemon-reload"
  elif [ "${#NOT_OFF[@]}" -gt 0 ]; then
    echo "Removed the background service files, but these could not be switched off: ${NOT_OFF[*]}."
    echo "From a normal login: systemctl --user daemon-reload"
  else
    echo "Removed the background service and the daily backup."
  fi
fi

CMD="$HOME/.local/bin/tensorsquare"
if [ -L "$CMD" ] && [[ "$(readlink "$CMD")" == "$TS_HOME/"* ]]; then rm -f "$CMD"; fi
# A copy of this script is kept beside the data, so the data can be deleted later without the app.
if [ "$DELETE_DATA" != yes ] && [ -f "$TS_HOME/app/uninstall.sh" ]; then
  cp "$TS_HOME/app/uninstall.sh" "$TS_HOME/uninstall.sh.tmp" && mv "$TS_HOME/uninstall.sh.tmp" "$TS_HOME/uninstall.sh"
fi

# --- The app: its links, and the copies the installer made, each by the name it gave it ----------------------------
for l in app node app.new node.new; do [ ! -L "$TS_HOME/$l" ] || rm -f "$TS_HOME/$l"; done
rm_named "$TS_HOME/releases" "$RELEASE_NAME"
rm_named "$TS_HOME/runtime" "$RUNTIME_NAME"
rm_named "$TS_HOME/downloads" "$DOWNLOAD_NAME"
rm_known "$TS_HOME/updates" '^(tensorsquare-update\.json|tensorsquare-[0-9A-Za-z.-]+\.tar\.gz|(found|looked|state|left)\.json(\.tmp)?|last\.log)$'
rm_known "$TS_HOME" '^(\.install\.lock|install\.state|upgrade\.journal(\.tmp)?|recover\.sh(\.tmp)?|previous\.release(\.tmp)?|versions\.list(\.tmp)?|trial\.log)$'
echo "Removed the app and its copy of Node."

if [ "$DELETE_DATA" = yes ]; then
  rm_data "$DATA/.restore/new"
  rm_data "$DATA/.restore/old"
  # Copies a backup or a check was working on when it was stopped: check-<process>-<6 characters>, one database in each.
  for d in "$DATA"/.restore/check-*; do
    [[ "${d##*/}" =~ ^check-[0-9]+-[A-Za-z0-9]{6}$ ]] || continue
    rm_known "$d" '^(check|snapshot)\.db(-wal|-shm|-journal)?$'
  done
  # The copy a new version was tried on, when that was stopped.
  for d in "$DATA"/.trial-*; do
    [[ "${d##*/}" =~ ^\.trial-[0-9]+-[A-Za-z0-9]{6}$ ]] || continue
    rm_known "$d" '^square\.db(-wal|-shm|-journal)?$'
  done
  rm_known "$DATA/.restore" '^(\.lock|(journal\.json|staging)(\.[0-9]+\.tmp)?)$'
  rm_data "$DATA/before-restore"
  rm_known "$DATA/backups" '^(square-[0-9]{8}T[0-9]{9}Z\.tsbk(\.part)?|\.lock|(erased\.list|\.pinned)(\.[0-9]+\.tmp)?)$'
  # What its connector kept for a time without a connection. Only a folder with the mark in it is the connector's.
  for d in "$DATA"/keys/t3-memory-*-offline; do
    [ -f "$d/made-by-tensorbank.json" ] || continue
    rm_known "$d" '^(made-by-tensorbank|(project|task)-[0-9a-f]{24})\.json$'
  done
  rm_known "$DATA/keys" '^(backup\.key|secrets\.json(\.[0-9]+\.tmp)?|t3-memory-[A-Za-z0-9_-]{1,80}\.json)$'
  rm_known "$DATA/run" '^control\.sock$'
  rm_data "$DATA"
  rm_known "$TS_HOME" '^(config\.env(\.tmp|\.new)?|tensorsquare\.log|uninstall\.sh(\.tmp)?)$'
  echo "Deleted your TensorSquare data."
  left="$( { if [ -d "$DATA" ]; then find "$DATA" -mindepth 1 ! -type d; fi; if [ -d "$TS_HOME" ]; then find "$TS_HOME" -mindepth 1 ! -type d; fi; } 2>/dev/null | sort -u || true)"
else
  echo "Your data is still in $DATA (with its backups, erased.list and key), and your settings in $TS_HOME/config.env."
  echo "Installing again picks them up. To delete them later: bash $TS_HOME/uninstall.sh --delete-data"
  echo "Its sign-in to T3 Code is kept with the data (in keys/), and T3 Code still lists it as allowed. To end that access,"
  echo "disconnect T3 Code in the app before uninstalling, or take the access away in T3 Code (docs/undo-everything.md)."
  # What is left in TensorSquare's own folder besides the data, the settings and this script.
  left="$(find "$TS_HOME" -mindepth 1 -path "$DATA" -prune -o ! -type d ! -path "$TS_HOME/config.env" ! -path "$TS_HOME/uninstall.sh" ! -path "$TS_HOME/tensorsquare.log" -print 2>/dev/null | sort || true)"
fi
if [ -n "$left" ]; then
  n="$(wc -l <<< "$left")"
  echo "Left in place, because TensorSquare did not make them (look before you delete any of them):"
  head -40 <<< "$left" | sed 's/^/  /'
  if [ "$n" -gt 40 ]; then echo "  ... and $((n - 40)) more"; fi
fi
echo
echo "Tailscale was not changed, and nothing else in T3 Code than named above."
if [ -n "$ORIGIN" ] && command -v tailscale >/dev/null 2>&1; then
  hp="${ORIGIN##*:}"; [[ "$hp" =~ ^[0-9]+$ ]] || hp=443
  echo "If you ran tailscale serve for TensorSquare, turn that address off with: sudo tailscale serve --https=$hp off"
fi
