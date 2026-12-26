#!/usr/bin/env bash
# TensorSquare installer. One command, no admin rights, everything under ~/.tensorsquare.
#
#   bash install.sh             install, or finish an install that stopped part way. This one file is enough: run by itself,
#                               it gets the newest version, and uses it only with TensorSquare's signature
#   bash install.sh --plan      looks, changes nothing, and prints one plan: what will be done, with every line that needs sudo as
#                               it will be run, what only the owner can do, and what stays off
#     TS_UPDATE_URL=<address>   where the signed notice is: https, this machine, or the full path of a file here. The signature
#                               is asked for in any case
#   bash install.sh --upgrade   what `tensorsquare upgrade` runs: put this copy beside the running one, switch to it,
#                               and go back by itself if it does not answer
#   bash install.sh --back <release>   what `tensorsquare go-back` runs: go back to an older version that is kept in releases/.
#                               It is always the version in use that does this, because the older one knows nothing of what came after it
#     TS_BACK_SEEN=<name>       which list of what goes the owner said yes to. It ends with 5, and changes nothing, when it is another one by then
#     TS_UPDATE_TO=<version>    it has to be this version, from this very folder: a signed package that was checked
#     TS_BY_ITSELF=1            nobody pressed for it: it ends with 75, and changes nothing, when an agent is at work
#     TS_LOCK_FD=<n>            the file the caller holds the lock with (see .install.lock below)
#
# Safe to run again at any time. It never installs, changes or stops T3 Code or Tailscale, and never asks for sudo.
# Tested on Ubuntu 24.04 LTS and 26.04 LTS (x64). ARM (aarch64) is expected to work but has not been tested.
set -euo pipefail
umask 077
# "su -" and "sudo -iu <account>" do not say where that account's services are. Without it they look like they are not there.
[ -n "${XDG_RUNTIME_DIR:-}" ] || [ ! -d "/run/user/$(id -u)" ] || export XDG_RUNTIME_DIR="/run/user/$(id -u)"

NODE_VERSION=24.24.0
# From https://nodejs.org/dist/v24.24.0/SHASUMS256.txt (its signature checked with Node's release keys, 22 Dec 2026).
NODE_SHA256_x64=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937
NODE_SHA256_arm64=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8
NODE_MIRROR="${TS_NODE_MIRROR:-https://nodejs.org/dist}"
RELEASE_URL=https://github.com/LI-Vibes-LLC/tensorsquare/releases/latest/download/tensorsquare-update.json
# The public halves of the keys that sign TensorSquare, the same as in src/update-keys.ts (a test keeps them so). What is
# downloaded counts only with a signature by one of them, wherever it came from.
SIGNED_BY="MCowBQYDK2VwAyEA3C6X86s65qzlTxJs3RQCB4iebrHaxr/v8z14dJfF/rs= MCowBQYDK2VwAyEAoWN4cDeq82gfj9c40fr7pFQT1sWTqyTuGjY7342XAlU="

# Nothing older than this is installed from the internet, signed or not: whoever controls the page could otherwise hand out an old version with known faults. scripts/release.mjs raises it with every release.
LOWEST=0.2.0-alpha.8

TS_HOME="${TS_HOME:-$HOME/.tensorsquare}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MARK="# Made by the TensorSquare installer."
MODE=install BACK=""
case "${1:-}" in --plan) MODE=plan ;; --upgrade) MODE=upgrade ;; --back) MODE=back BACK="${2:-}" ;; esac

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
warn() { printf 'Note: %s\n' "$*"; }
ENDS=1 # 5: nothing is broken, but what would go is not what the owner read
die() {
  printf '\nStopped: %s\n' "$*" >&2
  [ "$ENDS" = 5 ] || printf 'When that is fixed, run the same command again: it picks up where it stopped.\n' >&2
  exit "$ENDS"
}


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

# Removes a folder the installer made, whole, unless owner data is inside it (a database, a key or a backup) or the data
# folder is it or lies inside it: then it stays, and where it is is said. Every folder the installer removes goes
# through here or rm_named. Fails when it left the folder.
rm_owned() { # <dir>
  local d="$1"
  [ -e "$d" ] || [ -L "$d" ] || return 0
  if [ -L "$d" ]; then rm -f "$d"; return 0; fi
  if holds_data "$d" || case "$(readlink -m "${DATA:-/}")/" in "$(readlink -m "$d")/"*) true ;; *) false ;; esac; then
    warn "$d holds data (a database, a key, a backup or your data folder), so it was left alone. Move what is yours out of it."
    return 1
  fi
  rm -rf "$d"
}

UNIT_NAMES="tensorsquare.service tensorsquare-backup.service tensorsquare-backup.timer tensorsquare-update.service"

# --- 1. Can it run here? ------------------------------------------------------------------------------------------
step "Checking this machine"
[ "$(id -u)" != 0 ] || die "run this as your everyday user, not as root or with sudo. TensorSquare needs no admin rights."
[ -n "${HOME:-}" ] && [ -d "$HOME" ] || die "HOME is not set to a folder."
case "$(uname -s)" in Linux) ;; *) die "TensorSquare runs on Linux. This is $(uname -s)." ;; esac
case "$(uname -m)" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64; warn "ARM has not been tested yet. It should work; please say if it does not." ;;
  *) die "this processor ($(uname -m)) is not supported. TensorSquare needs x64 (or ARM, untested)." ;;
esac
if [ -r /etc/os-release ]; then
  # shellcheck source=/dev/null
  . /etc/os-release
  if [ "${ID:-}" = ubuntu ] && [[ "${VERSION:-}" == *LTS* ]]; then say "Ubuntu ${VERSION_ID:-} LTS, $ARCH: supported."
  else warn "only Ubuntu LTS has been tested. This is ${PRETTY_NAME:-an unknown system}. Going on anyway."; fi
fi
for t in tar gzip sha256sum mktemp readlink sync flock; do
  command -v "$t" >/dev/null || die "the tool '$t' is missing. On Ubuntu: sudo apt install coreutils util-linux tar gzip"
done
if command -v curl >/dev/null; then FETCH=curl
elif command -v wget >/dev/null; then FETCH=wget
else die "this needs curl or wget to download Node. On Ubuntu: sudo apt install curl"; fi

# --- 2. Where it goes, checked before anything is written ---------------------------------------------------------
# TensorSquare's own folder, the settings, the data folder and the service files are all checked here, so a choice that
# cannot work, or that would put your data where the installer or uninstaller cleans up, is refused before anything is saved.
problem="$(home_problem "$TS_HOME")"
[ -z "$problem" ] || die "TensorSquare cannot be installed in $TS_HOME: $problem. Choose another place with TS_HOME=/full/path."
CONFIG="$TS_HOME/config.env"
if [ -f "$CONFIG" ]; then
  if bad="$(bad_config_line "$CONFIG")"; then
    die "$CONFIG is not in a form the service and the command can both read ($bad). Each line must be a comment or NAME=value, with no spaces, quotes or \$ in the value. Fix that line, then run this again."
  fi
  DATA="$(sed -n 's/^TS_DATA=//p' "$CONFIG" | tail -1)"
  DATA="${DATA:-$TS_HOME/data}"
  FIRST=no
else
  # A first install may be given another data folder (TS_DATA=/full/path bash install.sh); from then on config.env decides.
  DATA="${TS_DATA:-$TS_HOME/data}"
  FIRST=yes
fi
problem="$(data_folder_problem "$DATA" "$TS_HOME")"
[ -z "$problem" ] || die "the data folder $DATA cannot be used: $problem. Choose a folder of its own, for example $HOME/tensorsquare-data$( [ "$FIRST" = yes ] && echo " (TS_DATA=$HOME/tensorsquare-data bash install.sh)" || echo ", and set TS_DATA in $CONFIG after moving the data there")."
if [ "$FIRST" = yes ] && [ -d "$DATA" ] && [ -n "$(ls -A "$DATA" 2>/dev/null)" ] && [ ! -e "$DATA/square.db" ] && [ ! -e "$DATA/keys/backup.key" ]; then
  die "$DATA already holds other files. Choose a new or empty folder for TensorSquare's data."
fi
# The service files: all of them must be this copy's, or not there, before the first one is written.
UNITS_OK=yes
for u in $UNIT_NAMES; do
  owner="$(unit_owner "$UNIT_DIR/$u")"
  case "$owner" in
    other:*) die "the background service files in $UNIT_DIR belong to the TensorSquare in ${owner#other:}. One Linux user can have one TensorSquare with a background service. Use that one, or remove it first (TS_HOME=${owner#other:} ${owner#other:}/app/bin/tensorsquare uninstall), then run this again." ;;
    foreign) warn "$UNIT_DIR/$u was not made by this installer, so no service files are written, and it is left alone."; UNITS_OK=no ;;
  esac
done

port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# An account as a line for sudo takes it: by its number when its name holds other signs than these. The same in src/setup.ts and bin/tensorsquare.
account() { local n; n="$(id -un)"; [[ "$n" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] && printf '%s' "$n" || id -u; }

# --- The plan (only looked at, nothing is written). The sentences and the rules are those of src/setup-plan.ts and src/setup.ts: test/setup-plan.test.ts holds them together. ---
the_plan() {
  local n=0 me net="" name="" state=none taken="" port="" mine="" own="" t3=no t3at="" p line services=no off="" told="" other=no
  me="$(account)"
  does() { n=$((n + 1)); say " $n. $1"; shift; for line; do say "      $line"; done; }
  leaves() { off="${off:+$off,}$1"; } # the steps that nobody does anything for
  if [ -x "$TS_HOME/app/bin/tensorsquare" ]; then exec "$TS_HOME/app/bin/tensorsquare" setup plan; fi
  p="$(df -Pk "$HOME" | awk 'NR==2 {print int($4/1024)}')"
  [ "${p:-0}" -ge 400 ] || die "only ${p:-?} MB free in $HOME. It needs about 400 MB."
  if [ -f "$CONFIG" ]; then own="$(sed -n 's/^TS_PORT=//p' "$CONFIG" | tail -1)"; told="$(sed -n 's/^TS_PUBLIC_ORIGIN=//p' "$CONFIG" | tail -1)"; fi
  if [ -z "$own" ]; then for p in 7777 7787 7797 7807; do if ! port_busy "$p" && ! port_busy "$((p + 1))"; then own="$p"; break; fi; done; fi
  [ -n "$own" ] || die "ports 7777 to 7808 are all in use. Free one, then run this again."
  if [ -d /run/systemd/system ] || systemctl --user show-environment >/dev/null 2>&1; then services=yes; fi

  # Tailscale. none: not here. out: switched off or not signed in. on: it runs. net: what it serves, on one line, or nothing when it does not say that, and then nothing is guessed.
  flat() { tr -d ' \t\r\n'; }
  is_free() { [[ " $taken " != *" $1 "* ]]; }
  first_free() { local q; for q; do if is_free "$q"; then printf '%s' "$q"; return 0; fi; done; }
  leads_to() { { grep -oE ':[0-9]+":\{"Handlers":\{"/":\{"Proxy":"https?://(127\.0\.0\.1|localhost):'"$1"'/?"' <<< "$net" || true; } | head -1 | { grep -oE '^:[0-9]+' || true; } | tr -d ':'; } # <port here>: the https port that leads there
  is_public() { [ -n "$1" ] && { grep -oE '"AllowFunnel":\{[^}]*\}' <<< "$net" || true; } | grep -q ":$1\":true"; }
  if command -v tailscale >/dev/null 2>&1; then
    line="$(tailscale status --json 2>/dev/null | flat || true)"
    if [[ "$line" == *'"BackendState":"Running"'* ]]; then state=on; else state=out; fi
    name="$({ grep -oE '"DNSName":"[A-Za-z0-9.-]*"' <<< "${line#*'"Self":'}" || true; } | head -1 | cut -d'"' -f4)"; name="${name%.}"
    net="$(tailscale serve status --json 2>/dev/null | flat || true)"
    if [ "$net" = null ]; then net='{}'; elif [[ ! "$net" =~ ^\{(\"[A-Za-z]+\":.*)?\}$ ]]; then net=""; fi
    taken="$({ grep -oE '[:"][0-9]+":(\{|true)' <<< "$net" || true; } | { grep -oE '[0-9]+' || true; } | sort -u | tr '\n' ' ')"
    mine="$(leads_to "$own")"
    if [ -n "$net" ] && [ -z "$mine" ]; then
      # An address from an earlier time here comes first, when nobody else took its port.
      p="$told"
      if [ -n "$name" ] && [ "$p" = "https://$name" ]; then p=443; elif [ -n "$name" ] && [[ "$p" == "https://$name:"* ]]; then p="${p##*:}"; elif [ -n "$p" ]; then p=other; fi
      # One of another kind was set by hand. It stays, and nothing is opened beside it.
      if [ "$p" = other ]; then other=yes; else port="$(first_free $p 443 8444 8445 8446)"; fi
    fi
  fi
  # T3 Code says who it is in its sign-in papers for outside apps, the same thing src/t3look.ts looks for.
  if port_busy 3773 && [[ "$(timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/3773; printf "GET /.well-known/oauth-protected-resource/mcp HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n" >&3; cat <&3' 2>/dev/null || true)" == *orchestration:operate* ]]; then t3=yes
  elif [ -d "$HOME/.t3" ]; then t3=asleep; fi

  step "The plan for this machine ($(uname -n)), under the user $(id -un). Nothing has been changed yet."
  say ""
  say "Your agent"
  does "Installs TensorSquare in $TS_HOME. No admin rights, about a minute. One command takes it out again."
  if [ "$services" = yes ] && [ "$(loginctl show-user "$me" -p Linger --value 2>/dev/null || true)" != yes ]; then does "Keeps it running after you log out:" "sudo loginctl enable-linger $me"; fi
  if [ -n "$mine" ] && is_public "$mine"; then
    does "Closes it to the internet, so that only your private Tailscale network reaches it:" "sudo tailscale funnel --https=$mine off"
  elif [ "$state" = out ]; then
    does "Switches Tailscale on, which shows you a page to sign in if it needs that, and opens TensorSquare for your phone and laptop, inside your private Tailscale network:" "sudo tailscale up" ${port:+"sudo tailscale serve --bg --https=$port http://127.0.0.1:$own"}
  elif [ -n "$port" ]; then
    does "Opens it for your phone and laptop, inside your private Tailscale network:" "sudo tailscale serve --bg --https=$port http://127.0.0.1:$own"
  fi
  # T3 Code gets an address when the Square has one, or gets one here, and T3 Code has no private one yet.
  t3at="$(leads_to 3773)"
  if [ "$t3" = yes ] && { [ -n "$port" ] || [ "$other" = yes ] || { [ -n "$mine" ] && ! is_public "$mine"; }; } && { [ -z "$t3at" ] || is_public "$t3at"; }; then
    [ -z "$port" ] || taken="$taken$port "
    p="$(first_free 8443 8444 8445 8446)"
    [ -z "$p" ] || does "Opens T3 Code for them in the same way, so that you can approve the connection from there (leave this out if you open T3 Code another way):" "sudo tailscale serve --bg --https=$p http://127.0.0.1:3773"
  fi
  [ "$t3" = no ] || does "Gives your agents in T3 Code the shared memory."
  does "Reads the CLAUDE.md and AGENTS.md in your projects and shows you up to seven rules. Only the ones you say yes to count."
  say ""
  say "You"
  if [ "$t3" = asleep ]; then say " - Start T3 Code here. It is installed and does not answer, and TensorSquare is connected to it while it runs."; fi
  if [ "$t3" != no ]; then say " - Open one link. It signs your browser in and goes on to T3 Code, where you choose what TensorSquare may do."
  else say " - Open one link. It signs your browser in."; fi
  say " - Put the key of your backups into your password manager. It never goes through the chat."
  if [ "$t3" != no ]; then say " - Ask a new task what it knows about how you work. When it names your rules, it is done."; fi
  say ""
  say "Stays off, or as it is"
  if [ "$services" = no ]; then leaves stays; say " - This machine has no background service, so TensorSquare runs only as long as somebody keeps it running."; fi
  if [ "$state" = none ]; then leaves address; say " - It opens on this machine only. With Tailscale here and on your phone, the phone gets in too."
  elif [ "$state" = on ] && [ -z "$net" ]; then leaves address; say " - Tailscale is here and does not say what it serves, so no address is set up for your phone. “tailscale serve status” shows why."
  elif [ "$other" = yes ]; then say " - It keeps the address you gave it: $told. Nobody here can check who reaches it."
  elif [ "$state" = on ] && [ -z "$mine" ] && [ -z "$port" ]; then leaves address; say " - Tailscale is here, but 443, 8444, 8445 and 8446 all serve something else. TensorSquare needs one of them for your phone."; fi
  if [ "$t3" = no ]; then
    leaves t3,memory
    say " - No T3 Code was found here. TensorSquare works without it, for agents in a terminal."
    say " - Agents outside T3 Code get the memory with one line from Settings."
  fi
  leaves nights
  say " - Nothing works by itself at night, and a new version waits for your press."
  if [ "$t3" = no ]; then leaves proof; say " - Seeing it work needs an agent that has the memory. For one in a terminal, Settings has one line under Add an agent."; fi
  say ""
  say "Say “go”, or what should be different."
  say ""
  say "(For your agent, after the go: tensorsquare setup skip $off)"
}
if [ "$MODE" = plan ]; then the_plan; exit 0; fi

mkdir -p "$TS_HOME"
chmod 700 "$TS_HOME"
FREE_MB="$(df -Pk "$TS_HOME" | awk 'NR==2 {print int($4/1024)}')"
[ "${FREE_MB:-0}" -ge 400 ] || die "only ${FREE_MB} MB free in $TS_HOME. It needs about 400 MB."

# One at a time: every install, update, going back and restore holds this one lock from its first look to its last check.
# A caller that holds it already hands its open file on, so there is no moment in between at which somebody else could begin.
lock="$(readlink -f "$TS_HOME")/.install.lock"
if [[ "${TS_LOCK_FD:-}" =~ ^[0-9]+$ ]] && [ "$(readlink -f "/proc/$$/fd/$TS_LOCK_FD" 2>/dev/null)" = "$lock" ]; then
  # Only file 9 from here on: whatever is started and stays closes that one.
  if [ "$TS_LOCK_FD" != 9 ]; then exec 9>&"$TS_LOCK_FD"; eval "exec $TS_LOCK_FD>&-"; fi
else exec 9> "$lock"; fi
flock -n 9 || die "another install, update or restore of this TensorSquare is running. Wait until it is done, then run this again."
unset TS_LOCK_FD

STATE="$TS_HOME/install.state"
if [ -f "$STATE" ] && [ "$MODE" = install ]; then say "An earlier run stopped after: $(tail -1 "$STATE"). Picking up from there."; fi
done_step() { printf '%s\n' "$1" >> "$STATE"; }

# A connection that stands still for a minute is given up, and tried again. Otherwise it would hold this installer, and its lock, for ever.
if [ "$FETCH" = curl ]; then PATIENCE=(--retry 3 --connect-timeout 20 --speed-limit 1000 --speed-time 60); else PATIENCE=(--tries=3 --connect-timeout=20 --read-timeout=60); fi
download() { # <url> <file>: resumes a partial download
  if [ "$FETCH" = curl ]; then curl -fL "${PATIENCE[@]}" -C - -o "$2" "$1" 2>/dev/null || curl -fL "${PATIENCE[@]}" -o "$2" "$1"
  else wget -q "${PATIENCE[@]}" -c -O "$2" "$1"; fi
}

# --- The first install from the internet: the signed notice, then the package it names. Used only when this file came alone. ---
# Gets one address into a file, never more than so many bytes. 0: it is there, 1: nobody answers, 2: there is nothing at that address.
fetch_one() { # <address> <file> <most bytes>
  local code=000 only=()
  case "$1" in
    /*) [ -f "$1" ] || return 2; [ "$(stat -c %s "$1")" -le "$3" ] || return 1; cp "$1" "$2"; return $? ;;
    https://*) only=(--proto '=https' --proto-redir '=https') ;;
    http://127.0.0.1:*|http://localhost:*) ;;
    *) die "$1 is not an https address." ;;
  esac
  if [ "$FETCH" = curl ]; then
    code="$(curl -sSL "${only[@]}" "${PATIENCE[@]}" --max-filesize "$3" -w '%{http_code}' -o "$2" "$1")" || { [ "$code" = 404 ] && return 2; return 1; }
    case "$code" in 200) return 0 ;; 404|410) return 2 ;; *) return 1 ;; esac
  fi
  local rc=0; wget -q "${PATIENCE[@]}" -O "$2" "$1" || rc=$?
  case "$rc" in 0) return 0 ;; 8) return 2 ;; *) return 1 ;; esac
}
# Prints file, address, checksum, size, version and day of a notice that is signed, in the form this installer knows, and not too old, one a line. Says why, and fails, otherwise.
# The same rules as readNotice in src/updates.ts, which is in the package and so not here yet (test/first-install.test.ts holds the two together).
read_notice() { # <file>
  "$NODE" -e '
    const { createPublicKey, verify } = require("node:crypto"), stop = (s) => { console.error(s); process.exit(1); };
    const [file, lowest, ...keys] = process.argv.slice(1);
    const older = (a, b) => {
      const [x, y] = [a, b].map((v) => { const [, num, pre] = /^([\d.]+)(?:-(.+))?$/.exec(v); return [num.split(".").map(Number), pre ? pre.split(".") : null]; });
      for (const i of [0, 1, 2]) if (x[0][i] !== y[0][i]) return x[0][i] < y[0][i];
      if (!x[1] || !y[1]) return !!x[1] && !y[1];
      for (let i = 0; i < Math.max(x[1].length, y[1].length); i++) {
        const [m, w] = [x[1][i], y[1][i]];
        if (m === undefined || w === undefined) return m === undefined;
        if (m === w) continue;
        const [mn, wn] = [m, w].map((s) => /^\d+$/.test(s));
        return mn && wn ? Number(m) < Number(w) : mn !== wn ? mn : m < w;
      }
      return false;
    };
    let o, n;
    try { o = JSON.parse(require("node:fs").readFileSync(file, "utf8")); } catch { stop("what came is not a TensorSquare release"); }
    if (typeof o?.signed !== "string" || typeof o?.signature !== "string") stop("what came is not a TensorSquare release");
    const sig = Buffer.from(o.signature, "base64");
    if (!keys.some((k) => verify(null, Buffer.from("tensorsquare-update-v1\n" + o.signed, "utf8"), createPublicKey({ key: Buffer.from(k, "base64"), format: "der", type: "spki" }), sig))) stop("it is not signed by TensorSquare");
    try { n = JSON.parse(o.signed); } catch { stop("it is signed, but not in a form this installer knows"); }
    if (n?.app !== "tensorsquare" || typeof n.version !== "string" || !/^\d{1,5}\.\d{1,5}\.\d{1,5}(-[0-9A-Za-z]{1,20}(\.[0-9A-Za-z]{1,20}){0,4})?$/.test(n.version) || n.file !== "tensorsquare-" + n.version + ".tar.gz"
      || typeof n.url !== "string" || !/^https:\/\/[^\s\x27"\\]+$/.test(n.url) || !/^[0-9a-f]{64}$/.test(n.sha256) || !Number.isInteger(n.bytes) || n.bytes < 1 || n.bytes > 1e8 || !Number.isFinite(n.at)) stop("it is signed, but not in a form this installer knows");
    if (older(n.version, lowest)) stop("it is version " + n.version + ", and this installer takes nothing older than " + lowest);
    console.log([n.file, n.url, n.sha256, n.bytes, n.version, new Date(Math.min(Math.max(n.at, 0), 4e12)).toISOString().slice(0, 10)].join("\n"));
  ' "$1" "$LOWEST" $SIGNED_BY
}
# Sets SRC to the unpacked package. Until then nothing of it is used, and what a run that stopped left behind is cleared away by the next.
signed_download() {
  local at="${TS_UPDATE_URL:-$RELEASE_URL}" dl rc=0 file url sha bytes version day why d
  mkdir -p "$TS_HOME/downloads"
  for d in "$TS_HOME"/downloads/source.*; do if [[ "${d##*/}" =~ $DOWNLOAD_NAME ]]; then rm_owned "$d" || true; fi; done
  dl="$(mktemp -d "$TS_HOME/downloads/source.XXXXXX")"
  say "Looking for the newest version at $at"
  fetch_one "$at" "$dl/notice.json" 200000 || rc=$?
  [ "$rc" != 2 ] || die "there is no version to download at $at. If you have a copy of TensorSquare, run the install.sh in that folder instead."
  [ "$rc" = 0 ] || die "$at does not answer. Check the internet connection."
  { read -r file && read -r url && read -r sha && read -r bytes && read -r version && read -r day; } < <(read_notice "$dl/notice.json" 2> "$dl/why") || { why="$(head -1 "$dl/why")"; die "the release at $at was not used: ${why:-it could not be read}."; }
  # A notice from another place than GitHub has its package beside it. The checksum in the signed notice decides, not the place.
  [ -z "${TS_UPDATE_URL:-}" ] || url="${at%/*}/$file"
  say "Version $version, made on $day, signed by TensorSquare. Downloading it."
  rc=0; fetch_one "$url" "$dl/src.tar.gz" "$bytes" || rc=$?
  [ "$rc" = 0 ] || die "version $version could not be downloaded from $url. Check the internet connection."
  [ "$(stat -c %s "$dl/src.tar.gz")" = "$bytes" ] && [ "$(sha256sum "$dl/src.tar.gz" | cut -d' ' -f1)" = "$sha" ] || { rm -f "$dl/src.tar.gz"; die "the package of version $version is not the one that was signed. It was deleted and not used."; }
  tar -xzf "$dl/src.tar.gz" -C "$dl" --no-same-owner || die "the package of version $version could not be unpacked. Is the disk full?"
  SRC="$dl/tensorsquare-$version"
  is_ours "$SRC" && ! lacks "$SRC" >/dev/null && [ "$("$NODE" -p "require('$SRC/package.json').version")" = "$version" ] || die "that package is not TensorSquare $version, or not all of it."
  say "It is the one that was signed, and whole."
}

# --- 3. What is already here (looked at, never changed) -----------------------------------------------------------
step "Looking at what is already installed"
T3_FOUND=""
if command -v t3 >/dev/null 2>&1; then T3_FOUND="$(command -v t3)"; elif [ -x "$HOME/.local/bin/t3" ]; then T3_FOUND="$HOME/.local/bin/t3"; elif [ -d "$HOME/.t3" ]; then T3_FOUND="$HOME/.t3"; fi
if [ -n "$T3_FOUND" ]; then say "T3 Code: found ($T3_FOUND). It is left exactly as it is."
else say "T3 Code: not found under this account. It may run under another account or on another machine: docs/connect-t3.md shows how to connect it."; fi
TAILNET_NAME=""
if command -v tailscale >/dev/null 2>&1; then
  say "Tailscale: installed. Its settings are left as they are."
else
  say "Tailscale: not installed. Only this machine will be able to open TensorSquare until you add it."
fi

# --- 4. Node, pinned and checked ----------------------------------------------------------------------------------
step "Node $NODE_VERSION"
NODE_NAME="node-v$NODE_VERSION-linux-$ARCH"
NODE_DIR="$TS_HOME/runtime/$NODE_NAME"
want_sha="NODE_SHA256_$ARCH"; want_sha="${!want_sha}"
if [ -x "$NODE_DIR/bin/node" ] && [ -f "$NODE_DIR/.checked" ] && [ "$("$NODE_DIR/bin/node" --version 2>/dev/null)" = "v$NODE_VERSION" ]; then
  say "Already here and checked."
else
  mkdir -p "$TS_HOME/downloads" "$TS_HOME/runtime"
  tarball="$TS_HOME/downloads/$NODE_NAME.tar.gz"
  if [ -f "$tarball" ] && [ "$(sha256sum "$tarball" | cut -d' ' -f1)" = "$want_sha" ]; then say "Downloaded before; checksum matches."
  else
    say "Downloading from $NODE_MIRROR"
    download "$NODE_MIRROR/v$NODE_VERSION/$NODE_NAME.tar.gz" "$tarball.part" || die "could not download Node. Check the internet connection."
    got="$(sha256sum "$tarball.part" | cut -d' ' -f1)"
    if [ "$got" != "$want_sha" ]; then
      rm -f "$tarball.part"
      die "the Node download does not match its official checksum (got $got). It was deleted and not used."
    fi
    mv "$tarball.part" "$tarball"
    say "Checksum matches the official one."
  fi
  tmp="$(mktemp -d "$TS_HOME/runtime/.unpack.XXXXXX")"
  # Only the program and its licence. npm and the files for building add-ons are 90 MB that nothing here uses.
  tar -xzf "$tarball" -C "$tmp" --no-same-owner "$NODE_NAME/bin/node" "$NODE_NAME/LICENSE"
  [ "$("$tmp/$NODE_NAME/bin/node" --version)" = "v$NODE_VERSION" ] || die "the unpacked Node does not run on this machine."
  touch "$tmp/$NODE_NAME/.checked"
  rm_owned "$NODE_DIR" || die "$NODE_DIR is in the way and holds data, so Node cannot be put there. Move it, then run this again."
  mv "$tmp/$NODE_NAME" "$NODE_DIR"
  rm_owned "$tmp" || true
  say "Installed in $NODE_DIR"
fi
# An installation from before has the rest too, and the archive it came in.
for d in include lib share; do rm_owned "$NODE_DIR/$d" || true; done
rm -f "$NODE_DIR/bin/npm" "$NODE_DIR/bin/npx" "$NODE_DIR/bin/corepack" "$TS_HOME/downloads/$NODE_NAME.tar.gz"
NODE="$NODE_DIR/bin/node"
done_step node

# --- 5. The app ---------------------------------------------------------------------------------------------------
step "TensorSquare"
SRC=""
here="$(dirname "$(readlink -f "${BASH_SOURCE[0]:-}" 2>/dev/null || echo .)")"
# Everything a version cannot do without. A folder that lacks one of these is not a whole copy.
WHOLE="package.json install.sh uninstall.sh bin/cli.ts bin/tensorsquare bin/recover.sh src/main.ts src/control.ts src/backup.ts src/core/db.ts web/index.html web/app.js"
lacks() { local f; for f in $WHOLE; do [ -s "$1/$f" ] || { printf '%s' "$f"; return 0; }; done; return 1; } # <folder>: names the first one missing
is_ours() { [ -f "$1/package.json" ] && [ "$("$NODE" -p "require('$1/package.json').name" 2>/dev/null)" = tensorsquare ]; }
# Going back: the older version is here already, and this copy brings the tools.
TOOLS=""
if [ "$MODE" = back ]; then
  TOOLS="releases/${here##*/}"
  [ "$here" = "$(readlink -f "$TS_HOME")/$TOOLS" ] && [ "$(readlink "$TS_HOME/app")" = "$TOOLS" ] || die "going back is done by the version in use, and this is another copy. Run: tensorsquare go-back"
  [[ "$BACK" =~ $RELEASE_NAME ]] && [ "$BACK" != "${here##*/}" ] && is_ours "$TS_HOME/releases/$BACK" && ! lacks "$TS_HOME/releases/$BACK" >/dev/null || die "that version is not kept here, or not whole. See: tensorsquare versions"
  here="$TS_HOME/releases/$BACK"
fi
if is_ours "$here" && ! lacks "$here" >/dev/null; then
  SRC="$here"
elif [ "$MODE" = upgrade ]; then
  # Never something else in its place: this folder is the one that was checked, or that you chose.
  die "the new version in $here is not whole ($(lacks "$here" || echo 'it does not say that it is TensorSquare')). Nothing was changed."
elif is_ours "$TS_HOME/app" && ! lacks "$TS_HOME/app" >/dev/null; then
  # This file run once more where TensorSquare is already: that version looks after itself, and nothing is downloaded.
  say "Version $("$NODE" -p "require('$TS_HOME/app/package.json').version") is installed here already. It is looked at, and what is missing is finished."
  say "A newer version comes through Settings, or with: tensorsquare update"
  exec env TS_LOCK_FD=9 bash "$TS_HOME/app/install.sh"
else
  signed_download
  # From here on the package's own installer goes on, under the same lock. It begins at the beginning, so nothing "stopped part way".
  rm -f "$STATE"
  exec env TS_LOCK_FD=9 bash "$SRC/install.sh"
fi
VERSION="$("$NODE" -p "require('$SRC/package.json').version")"
[ -z "${TS_UPDATE_TO:-}" ] || [ "$VERSION" = "$TS_UPDATE_TO" ] || die "this is version $VERSION, not $TS_UPDATE_TO, which was signed. Nothing was changed."
mkdir -p "$TS_HOME/releases"
# Working copies a run that stopped left behind, by the names this installer gives them, and only without data inside.
for d in "$TS_HOME"/releases/.copy.* "$TS_HOME"/runtime/.unpack.*; do
  [[ -e "$d" && "${d##*/}" =~ ^\.(copy|unpack)\.[A-Za-z0-9]{6}$ ]] || continue
  rm_owned "$d" || true
done
if [ "$MODE" = back ]; then RELEASE="$BACK"; say "Version $VERSION is kept here ($RELEASE)."; else
part="$(mktemp -d "$TS_HOME/releases/.copy.XXXXXX")"
# Only what runs: no tests, no git history, no data.
tar -C "$SRC" --exclude=.git --exclude=node_modules --exclude=data --exclude=test --exclude=bench --exclude=scripts --exclude=.cache -cf - . | tar -C "$part" -xf - --no-same-owner
# The release is named by its version and its exact files, so the same files are never installed twice.
HASH="$(cd "$part" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12)"
RELEASE="$VERSION-$HASH"
if [ -d "$TS_HOME/releases/$RELEASE" ]; then rm_owned "$part" || true; say "Version $VERSION is already here ($RELEASE)."
else
  chmod -R go-rwx "$part"
  chmod 755 "$part/bin/tensorsquare" "$part/bin/recover.sh" "$part/install.sh" "$part/uninstall.sh"
  mv "$part" "$TS_HOME/releases/$RELEASE"
  say "Version $VERSION copied to $TS_HOME/releases/$RELEASE"
fi
TOOLS="releases/$RELEASE"
fi
done_step app

# --- 6. Settings and data (made once, never replaced) -------------------------------------------------------------
step "Settings and data"
if [ "$FIRST" = no ]; then
  say "Keeping your settings in $CONFIG"
else
  PORT=""
  for p in 7777 7787 7797 7807; do
    if ! port_busy "$p" && ! port_busy "$((p + 1))"; then PORT="$p"; break; fi
  done
  [ -n "$PORT" ] || die "ports 7777 to 7808 are all in use. Free one, or write TS_PORT=<port> into $CONFIG and run this again."
  [ "$PORT" = 7777 ] || say "Port 7777 is taken, so TensorSquare uses $PORT."
  cat > "$CONFIG.tmp" <<EOC
$MARK Yours to edit; read at every start. One NAME=value a line: no spaces, quotes or \$ in a value.
TS_DATA=$DATA
TS_PORT=$PORT
TS_BOT_PORT=$((PORT + 1))
# Listens on this machine only. Tailscale Serve is the way in from your other devices.
TS_HOST=127.0.0.1
EOC
  mv "$CONFIG.tmp" "$CONFIG"
  say "Settings written to $CONFIG"
fi
unset TS_DATA
set -a
# shellcheck source=/dev/null
. "$CONFIG"
set +a
TS_PORT="${TS_PORT:-7777}"
if [ -z "${TS_DATA:-}" ]; then
  # Written down, so the service, the command and this installer read the same folder.
  printf 'TS_DATA=%s\n' "$DATA" >> "$CONFIG"
fi
# The one data folder, worked out once (step 2) and used by every step after this one and by the service and the
# command, which read the same config.env.
export TS_HOME TS_DATA="$DATA"
[ "$DATA" = "$TS_HOME/data" ] || say "Your data folder, from $CONFIG: $DATA"
mkdir -p "$DATA/keys"
chmod 700 "$DATA" "$DATA/keys"
"$NODE" --disable-warning=ExperimentalWarning -e "import('$TS_HOME/$TOOLS/src/backup.ts').then((m) => m.ensureKey(process.argv[1]))" "$DATA/keys/backup.key"
say "Backup key: $DATA/keys/backup.key (only you can read it; keep a copy somewhere safe)."
done_step data

# This release's own command line, used for every check below: it can ask any copy who it is. On the way back it is that of the version in use.
NEWCLI="$TS_HOME/$TOOLS/bin/cli.ts"
newcli() { NODE_COMPILE_CACHE="${NEWCLI%/bin/cli.ts}/.cache" "$NODE" --disable-warning=ExperimentalWarning "$NEWCLI" "$@"; }

# --- 7. The private address (written now, so the app starts once, with everything in place) ----------------------
CONFIG_CHANGED=no
ADDRESS_LINES=()
now="$(sed -n 's/^TS_PUBLIC_ORIGIN=//p' "$CONFIG" | tail -1)"
# An address of another kind, or of another name, was set by hand. The app answers to that one only, so it stays, and nothing is said about it that nobody here can check.
by_hand() { [ -n "$now" ] && [[ ! "$now" =~ ^https://${TAILNET_NAME//./\\.}(:[0-9]+)?$ ]] && { [ -n "$TAILNET_NAME" ] || [[ ! "$now" =~ \.ts\.net(:[0-9]+)?$ ]]; }; }
OWN_WAY="It answers at $now, an address you set yourself in $CONFIG. Whether it leads here, and who reaches it, cannot be checked from here."
if command -v tailscale >/dev/null 2>&1; then
  # The app's own words about it, so that the installer, the setup and the screen never say different things (src/t3look.ts).
  about="$(newcli address "$TS_PORT" 2>/dev/null || true)"
  told() { sed -n "s/^$1=//p" <<< "$about"; }
  TAILNET_NAME="$(told name)"
  # Only a plain name goes into config.env (see bad_config_line); anything else is shown, never written.
  [[ "$TAILNET_NAME" =~ ^[A-Za-z0-9.-]+$ ]] || TAILNET_NAME=""
  # Set up before (a second run, or an upgrade): keep that address, and there is nothing left to run.
  mine="$(told mine)" is="$(told is)"
  # No port until one is known to be free (or already ours): a port in use is never suggested.
  HTTPS_PORT="$mine"; [ -n "$HTTPS_PORT" ] || HTTPS_PORT="$(told free)"
  suffix=""; [ -z "$HTTPS_PORT" ] || [ "$HTTPS_PORT" = 443 ] || suffix=":$HTTPS_PORT"
  # Kept out of ${...:-...}: an apostrophe in there pairs up with the next one and swallows the lines between.
  shown="$TAILNET_NAME"; [ -n "$shown" ] || shown="<this machine's Tailscale name>"
  if by_hand; then
    ADDRESS_LINES+=("$OWN_WAY"); HTTPS_PORT=""
    [[ ! "$now" =~ \.ts\.net(:[0-9]+)?$ ]] || ADDRESS_LINES+=("In Tailscale this machine is called $TAILNET_NAME. To use that name, take the line TS_PUBLIC_ORIGIN out of $CONFIG and run this installer again.")
  elif [ "$is" = public ]; then
    ADDRESS_LINES+=("Everybody on the internet can reach its sign-in page at https://$shown$suffix, because Tailscale Funnel is on for it."
      "To keep it to your own devices: sudo tailscale funnel --https=$HTTPS_PORT off")
  elif [ "$is" = private ]; then
    ADDRESS_LINES+=("Your phone and laptop already reach it through Tailscale at https://$shown$suffix")
  elif [ -n "$mine" ]; then
    ADDRESS_LINES+=("Tailscale is switched off or not signed in here. When it runs again, your phone and laptop reach it at https://$shown$suffix")
  elif [ -n "$(told unread)" ] || [ -z "$about" ]; then
    ADDRESS_LINES+=("Tailscale does not say what it serves on this machine, so no command is suggested and no address was set."
      "Look with: tailscale serve status. Then run this installer again: it will print the one command to run.")
  elif [ -z "$HTTPS_PORT" ]; then
    ADDRESS_LINES+=("To open it from your phone or laptop, Tailscale needs a free https port on this machine, and 443, 8444, 8445 and 8446"
      "are all in use already. So no command is suggested and no address was set. Free one of them (see: tailscale serve status),"
      "then run this installer again: it will print the one command to run.")
  else
    ADDRESS_LINES+=("To open it from your phone or laptop (both need Tailscale, signed in to the same account), run this once:" ""
      "  sudo tailscale serve --bg --https=$HTTPS_PORT http://127.0.0.1:$TS_PORT" ""
      "Then open https://$shown$suffix on that device and type the pairing code.")
    [ "$HTTPS_PORT" = 443 ] || ADDRESS_LINES+=("(It is port $HTTPS_PORT and not the usual 443, because something else you serve uses that one, or because you had this one before.)")
  fi
  if [ -n "$TAILNET_NAME" ] && [ -n "$HTTPS_PORT" ]; then
    # The app answers only to the address it is told, so the two must be the same.
    want="https://$TAILNET_NAME$suffix"
    if [ "$now" != "$want" ]; then
      { grep -v '^TS_PUBLIC_ORIGIN=' "$CONFIG" || true; printf 'TS_PUBLIC_ORIGIN=%s\n' "$want"; } > "$CONFIG.new"
      chmod 600 "$CONFIG.new"; mv "$CONFIG.new" "$CONFIG"
      export TS_PUBLIC_ORIGIN="$want"
      CONFIG_CHANGED=yes
    fi
  fi
  # Not of one that is open to everybody, or that Tailscale cannot say anything about now.
  [ -z "$HTTPS_PORT" ] || [[ "$is" =~ ^(public|off)$ ]] || ADDRESS_LINES+=("It stays private to your own devices. To undo it: sudo tailscale serve --https=$HTTPS_PORT off")
elif TAILNET_NAME="" by_hand; then ADDRESS_LINES+=("$OWN_WAY")
else
  ADDRESS_LINES+=("To open it from your phone or laptop, install Tailscale on this machine and on that device (https://tailscale.com/download),"
    "then run this installer again: it will print the one command to run.")
fi
# Someone who came in over SSH sits at another computer. One line there opens it without anything else.
if [ -n "${SSH_CONNECTION:-}" ] && [ -z "${mine:-}" ]; then
  read -r _ _ ssh_at ssh_port <<< "$SSH_CONNECTION"
  ADDRESS_LINES+=("" "Right now, without any of that: run this on the computer you sit at, leave it open, and open http://127.0.0.1:$TS_PORT there:" ""
    "  ssh -L $TS_PORT:127.0.0.1:$TS_PORT$([ -z "$T3_FOUND" ] || printf ' -L 3773:127.0.0.1:3773')$([ "$ssh_port" = 22 ] || printf ' -p %s' "$ssh_port") $(id -un)@$ssh_at" ""
    "(If that address does not answer, use the one you signed in with.)")
fi

# --- 8. Background service (written now, before the start; all the files or none) ------------------------------
HAVE_SYSTEMD=no
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then HAVE_SYSTEMD=yes; fi

write_unit() { # <name>: the whole set was checked in step 2, so each one here is this copy's or not there yet
  local f="$UNIT_DIR/$1"
  cat > "$f.tmp"
  if [ -f "$f" ] && cmp -s "$f" "$f.tmp"; then rm -f "$f.tmp"; return 0; fi
  mv "$f.tmp" "$f"
  UNITS_CHANGED=yes
}

# The one file that belongs to no version: it finishes or undoes a change of version that was cut off (see bin/recover.sh).
# Put there before the first change, by the service files and the command below called at every start.
RECOVER="$TS_HOME/recover.sh"
JOURNAL="$TS_HOME/upgrade.journal"
if ! cmp -s "$TS_HOME/$TOOLS/bin/recover.sh" "$RECOVER"; then
  cp "$TS_HOME/$TOOLS/bin/recover.sh" "$RECOVER.tmp"
  chmod 700 "$RECOVER.tmp"
  sync "$RECOVER.tmp"
  mv "$RECOVER.tmp" "$RECOVER"
fi

UNITS_CHANGED=no
SERVICE=no
if [ "$HAVE_SYSTEMD" = yes ] && [ "$UNITS_OK" = yes ]; then
  mkdir -p "$UNIT_DIR"
  write_unit tensorsquare.service <<EOU
$MARK
# Installation: $TS_HOME
[Unit]
Description=TensorSquare (this machine only)
After=network.target

[Service]
Type=simple
Environment=TS_HOME=$TS_HOME
# What Node works out of the app's files, so that the next start is quicker. It lies in the version's own folder and goes with it.
Environment=NODE_COMPILE_CACHE=$TS_HOME/app/.cache
# After an hour of work Node keeps up to 100 MB that it does not need. This, and the limit for the youngest part of its memory below, bound that.
Environment=MALLOC_ARENA_MAX=2
EnvironmentFile=$TS_HOME/config.env
WorkingDirectory=-$TS_HOME/app
# A change of version that was cut off is finished or undone first. Without one these two do nothing.
ExecStartPre=-/bin/sh -c "test ! -e $JOURNAL || exec $RECOVER before"
ExecStart=$TS_HOME/node/bin/node --disable-warning=ExperimentalWarning --max-semi-space-size=4 $TS_HOME/app/src/main.ts
ExecStartPost=/bin/sh -c "test ! -e $JOURNAL || exec $RECOVER after"
Restart=on-failure
RestartSec=5
TimeoutStartSec=15min
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
EOU
  write_unit tensorsquare-backup.service <<EOU
$MARK
# Installation: $TS_HOME
[Unit]
Description=TensorSquare daily backup

[Service]
Type=oneshot
Environment=TS_HOME=$TS_HOME
ExecStart=$TS_HOME/app/bin/tensorsquare backup --quiet
EOU
  write_unit tensorsquare-backup.timer <<EOU
$MARK
# Installation: $TS_HOME
[Unit]
Description=TensorSquare daily backup

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOU
  # Runs only when it is asked to: by the app, after a press or at night. A service of its own, because an update stops the app.
  write_unit tensorsquare-update.service <<EOU
$MARK
# Installation: $TS_HOME
[Unit]
Description=TensorSquare update

[Service]
Type=oneshot
Environment=TS_HOME=$TS_HOME
ExecStart=$TS_HOME/app/bin/tensorsquare update --wanted
UMask=0077
EOU
  SERVICE=yes
  [ "$UNITS_CHANGED" = no ] || systemctl --user daemon-reload
fi

link_to() { # <link> <target>: points a link at a target in one step
  ln -sfn "$2" "$1.new"
  mv -T "$1.new" "$1"
}

# The version that ran before the one now in use, kept so you can go back. Written by recover.sh when a change is over.
PREVIOUS="$TS_HOME/previous.release"
# Since when which version was in use, the last one last (recover.sh). Older versions only know the file above.
LIST="$TS_HOME/versions.list"
node_of() { # <releases/...>: the Node it ran with
  local n; n="$(sed -n "s|^$1 \(runtime/[^ ]*\) .*|\1|p" "$LIST" 2>/dev/null | tail -1)"
  if [ -z "$n" ] && grep -qxF "app=$1" "$PREVIOUS" 2>/dev/null; then n="$(sed -n 's/^node=//p' "$PREVIOUS")"; fi
  printf '%s' "$n"
}
# The version a copy must answer with to count as started.
version_of() { "$NODE" -p "require('$TS_HOME/$1/package.json').version" 2>/dev/null || echo unknown; } # <releases/...>

# --- 9. Start, and switch to this version (an upgrade goes back by itself if the new copy does not answer) ---------
prev_app="$(readlink "$TS_HOME/app" 2>/dev/null || true)"
prev_node="$(readlink "$TS_HOME/node" 2>/dev/null || true)"
new_app="releases/$RELEASE"
new_node="runtime/$NODE_NAME"
if [ "$MODE" = back ]; then n="$(node_of "$new_app")"; [ -n "$n" ] && [ -x "$TS_HOME/$n/bin/node" ] && new_node="$n"; fi

# 0 when a copy answers on this data folder's socket, whoever started it.
socket_busy() { local rc=0; newcli running >/dev/null 2>&1 || rc=$?; [ "$rc" != 3 ]; }
service_active() { [ "$SERVICE" = yes ] && systemctl --user is-active --quiet tensorsquare.service; }
start_app() {
  # A restore that was cut off must be finished before the app may start on that data.
  if [ -f "$DATA/.restore/journal.json" ]; then say "A restore in $DATA was cut off. Finish it first: tensorsquare restore <the same backup file>"; return 1; fi
  # With its status named: a bare return would give the one from before the trap, when this runs on the way out (leave).
  if [ "$SERVICE" = yes ]; then systemctl --user restart tensorsquare.service 9>&-; return $?; fi
  # No service: a trial run in the background, only to see that it answers.
  (cd "$TS_HOME/app" && MALLOC_ARENA_MAX=2 NODE_COMPILE_CACHE="$TS_HOME/app/.cache" exec "$TS_HOME/node/bin/node" --disable-warning=ExperimentalWarning --max-semi-space-size=4 src/main.ts >> "$TS_HOME/trial.log" 2>&1 9>&-) &
  TRIAL_PID=$!
}
# Ready means: this data folder's copy answers on its socket, is the version expected (- for any), and its port answers.
wait_ready() { # <version or -> <seconds>
  local end=$((SECONDS + $2))
  # Asked five times a second: nobody can open TensorSquare meanwhile.
  until newcli ready "$1" "$TS_PORT"; do [ "$SECONDS" -lt "$end" ] || return 1; sleep 0.2; done
}
# Started and ready, as one condition: either failing counts as not running, and the caller goes back.
start_ok() { start_app && wait_ready "$1" 60; } # <version or ->
stop_app() {
  if [ "$SERVICE" = yes ]; then systemctl --user stop tensorsquare.service || true; fi
  if [ -n "${TRIAL_PID:-}" ]; then kill "$TRIAL_PID" 2>/dev/null || true; wait "$TRIAL_PID" 2>/dev/null || true; TRIAL_PID=""; fi
}
stop_trial() { if [ -n "${TRIAL_PID:-}" ]; then stop_app; fi; }
# Nothing may hold this data folder while the copy in use is changed. A copy started by hand is not stopped from here.
not_by_hand() {
  if socket_busy && ! service_active; then
    die "TensorSquare is running by hand with this data folder ($DATA). Stop it (tensorsquare stop), then run this again."
  fi
}
make_idle() {
  stop_app
  local i
  for ((i = 0; i < 30; i++)); do socket_busy || return 0; sleep 1; done
  return 1
}
cli() { "$TS_HOME/node/bin/node" --disable-warning=ExperimentalWarning "$TS_HOME/app/bin/cli.ts" "$@"; }
recover() { TS_IN_SWITCH=1 "$RECOVER" "$@"; }

# The last step of every way through: the service switched on for the next login and the daily backup started. Only
# after this does an upgrade's journal go, so a failure before here still goes back.
finish_service() {
  [ "$SERVICE" = yes ] || return 0
  systemctl --user enable --quiet tensorsquare.service tensorsquare-backup.timer || warn "the service could not be switched on for the next login. See: systemctl --user status tensorsquare.service"
  systemctl --user start tensorsquare-backup.timer || warn "the daily backup timer did not start. See: systemctl --user status tensorsquare-backup.timer"
}

# Writes down what is needed to go back, on the disk, before anything is stopped or changed. Everything new is on the disk by then too.
begin_switch() {
  sync -f "$TS_HOME" || return 1
  printf '%s\n' "app=$prev_app" "node=$prev_node" "version=$prev_version" "to_app=$new_app" "to_node=$new_node" "to_version=$VERSION" "backup=-" "pins=$(paste -sd, "$DATA/backups/.pinned" 2>/dev/null)" "kind=$MODE" "step=stopping" > "$JOURNAL.tmp" \
    && sync "$JOURNAL.tmp" && mv "$JOURNAL.tmp" "$JOURNAL" && sync "$TS_HOME"
}
# Puts the version before back in place, and starts it unless it was not running in the first place. Fails when nothing answers after that.
# BECAME: what became of the data, in the words of recover.sh. Every message about a switch that did not work ends with it, and nothing here says more than that.
BECAME="Nothing was changed."
undo_switch() {
  SWITCHING=no
  local said rc=0
  local started; started="$(sed -n 's/^step=//p' "$JOURNAL" 2>/dev/null | tail -1)"
  say "Going back to the version that was running ($prev_app)."
  stop_app
  said="$(recover back)" || rc=$?
  [ -z "$said" ] || { say "$said"; BECAME="$(tail -1 <<< "$said")"; }
  if [ "$rc" != 0 ]; then [ "$SERVICE" = no ] || start_app || true; return 1; fi
  if [ "$started" != starting ] && [ "$WAS_RUNNING" = no ]; then recover keep; return 0; fi
  if start_ok "$prev_version"; then stop_trial; recover keep; say "Version $prev_version is running again."; return 0; fi
  stop_trial
  return 1
}
# Every way out while a switch is under way leads through here: a full disk, a killed process, a mistake in this script.
SWITCHING=no WAS_RUNNING=no
leave() {
  local rc=$?
  trap - EXIT
  [ "$SWITCHING" = no ] || { local why="it was stopped half way, and undone."; undo_switch || why="it was stopped half way, and nothing answers now. Run: tensorsquare doctor."; printf '\nStopped: %s %s\n' "$why" "$BECAME" >&2; }
  exit "$rc"
}
trap leave EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
fail() { # <why>: undoes the switch, then says why and what became of the data
  undo_switch || { ENDS=1; die "$1. Neither version answers now. Run: tensorsquare doctor. $BECAME"; }
  die "$1. $BECAME"
}

# On the way back: is what goes still what the owner read (TS_BACK_SEEN, from `cli.ts ways`)? A yes to one list is no yes to another.
OTHER="something was written since you read what goes, and that would go too. Read the list once more"
as_read() { [ "$MODE" != back ] || newcli ways "$BACK" --seen "${TS_BACK_SEEN:-}" >/dev/null 2>&1; }
# A copy that did not get in goes, so the next try starts clean. One that ran well before stays, as does the version it was meant to follow.
drop_new() {
  [ "$new_app" = "$prev_app" ] || grep -qs "^$new_app " "$LIST" || grep -qsxF "app=$new_app" "$PREVIOUS" || rm_owned "${TS_HOME:?}/$new_app" || true
  [ "$new_node" = "$prev_node" ] || grep -qs " $new_node " "$LIST" || grep -qsxF "node=$new_node" "$PREVIOUS" || rm_owned "${TS_HOME:?}/$new_node" || true
}
switch_to_new() {
  step "Switching from $prev_app to $new_app"
  not_by_hand
  # Looked at here once more, because nobody else can change it any more.
  local backup="-" rc=0 try
  if [ "$MODE" = back ]; then
    [ "$prev_app" = "$TOOLS" ] || die "the version in use is $prev_version now. Look again, then go back."
    as_read || { ENDS=5; die "$OTHER. Nothing was changed."; }
  else
    newcli can-read "$TS_HOME/$new_app" >/dev/null 2>&1 || rc=$?
    [ "$rc" != 4 ] || die "version $VERSION cannot read your data as version $prev_version keeps it. Nothing was changed."
  fi
  # First on a copy of the data, there and back, while TensorSquare goes on. What does not work there is never tried on the data itself. (3: no room for a copy.)
  rc=0
  if [ "$MODE" = back ]; then try="$(newcli rehearse "$TS_HOME/$new_app" --back 2>&1)" || rc=$?; else try="$(newcli rehearse "$TS_HOME/$prev_app" 2>&1)" || rc=$?; fi
  # Killed, for want of memory say: then it said nothing, and the owner hears that.
  [ "$rc" = 0 ] || [ -n "${try//[[:space:]]/}" ] || try="It was tried on a copy of your data first, and that trial stopped without saying why."
  [ "$rc" = 0 ] || [ "$rc" = 3 ] || { drop_new; die "$(tail -1 <<< "$try") Nothing was changed."; }
  say "$try"
  service_active && WAS_RUNNING=yes
  begin_switch || { rm -f "$JOURNAL.tmp" "$JOURNAL"; die "it could not be written down how to go back (is the disk full?), so nothing was changed."; }
  # The last moment before the app stops.
  if [ "${TS_BY_ITSELF:-}" = 1 ] && ! newcli quiet; then
    rm -f "$JOURNAL"
    say "An agent is at work, or the night is over. Nothing was changed."
    exit 75
  fi
  SWITCHING=yes
  make_idle || fail "TensorSquare did not stop"
  # Nothing writes any more. What goes now has to be what was said yes to, or it is read once more.
  as_read || { ENDS=5; fail "$OTHER"; }
  if [ -f "$DATA/square.db" ]; then
    say "Backing up first, with TensorSquare stopped so nothing changes after the backup."
    # This very file is the one to go back to, whatever the clock says, and it is kept until the change is over.
    backup="$(cli backup --pin --path)" && [ -f "$backup" ] || fail "the backup before the change failed"
  fi
  if [ "$MODE" = back ]; then
    recover put "backup=$backup" step=undoing undone=yes || fail "it could not be written down which backup belongs to this (is the disk full?)"
    newcli step-back "$TS_HOME/$new_app" || fail "what came after version $VERSION could not be undone in your data"
  fi
  recover put "backup=$backup" step=linking || fail "it could not be written down which backup belongs to this (is the disk full?)"
  link_to "$TS_HOME/node" "$new_node" && link_to "$TS_HOME/app" "$new_app" && sync "$TS_HOME" || fail "the other version could not be put in place"
  recover put step=starting || fail "it could not be written down that the other version starts (is the disk full?)"
  # Twice, a moment apart: one that falls over right after its start does not count.
  if start_ok "$VERSION" && sleep 3 && wait_ready "$VERSION" 5; then
    finish_service
    # It answers, so from here on there is nothing to undo. Whatever is left to write down, the next start or the app itself does.
    SWITCHING=no
    recover keep
    stop_trial
    say "Version $VERSION answers for $DATA. The previous one ($prev_app) is kept, so you can go back."
    return 0
  fi
  say "Version $VERSION did not start, or did not answer for $DATA within a minute."
  undo_switch || die "version $VERSION did not start, and version $prev_version does not answer now either. The backup is $backup. Run: tensorsquare doctor. $BECAME"
  [ "$MODE" != back ] || die "version $VERSION did not start, or did not answer within a minute, so version $prev_version stays. $BECAME"
  drop_new
  die "the upgrade did not work, and was undone: version $VERSION did not start, or did not answer within a minute. $BECAME"
}

step "Starting"
whole_data() { [ ! -f "$DATA/.restore/journal.json" ] || die "a restore in $DATA was cut off, and TensorSquare must not start on half of it. Finish it: tensorsquare restore <the same backup file>"; }
[ -f "$JOURNAL" ] || whole_data
# An upgrade that was cut off is finished first: kept if it answers, undone if not.
if [ -f "$JOURNAL" ]; then
  step "Finishing an upgrade that was cut off"
  not_by_hand
  make_idle || die "TensorSquare did not stop. Run: tensorsquare doctor"
  recover before
  if [ -f "$JOURNAL" ]; then
    if start_ok "$(version_of "$(readlink "$TS_HOME/app")")" || { stop_app; recover back && start_ok "$(version_of "$(readlink "$TS_HOME/app")")"; }; then
      stop_trial; finish_service; recover keep
      # It has just started with every setting and service file in place: no second start below.
      RAN=yes
    # With another version at hand that one may be the way out, and going back from it leads here again.
    elif stop_app; [ "$new_app" != "$(readlink "$TS_HOME/app")" ]; then warn "the version in place does not answer. Going on to version $VERSION."
    else die "neither version answers. Your data is in $DATA. Run: tensorsquare doctor"; fi
  fi
  say "In place now: $(readlink "$TS_HOME/app")"
fi
whole_data
prev_app="$(readlink "$TS_HOME/app" 2>/dev/null || true)"; prev_node="$(readlink "$TS_HOME/node" 2>/dev/null || true)"
prev_version="$([ -z "$prev_app" ] || version_of "$prev_app")"

if [ -n "$prev_app" ] && { [ "$prev_app" != "$new_app" ] || [ "$prev_node" != "$new_node" ]; }; then
  switch_to_new
else
  if [ -z "$prev_app" ]; then
    link_to "$TS_HOME/node" "$new_node"
    link_to "$TS_HOME/app" "$new_app"
  else
    say "Version $VERSION is the one in use."
  fi
  # One start, after every setting and service file is in place; only when something changed or it is not running.
  if [ "$SERVICE" = yes ] && [ "${RAN:-no}" = no ] && { [ "$UNITS_CHANGED" = yes ] || [ "$CONFIG_CHANGED" = yes ] || ! service_active; }; then
    if socket_busy && ! service_active; then
      die "TensorSquare is running by hand with this data folder ($DATA). Stop it (tensorsquare stop), then run this again."
    fi
    start_ok "$VERSION" || die "TensorSquare started but does not answer for $DATA at http://127.0.0.1:$TS_PORT. See why with: journalctl --user -u tensorsquare -n 40 --no-pager"
  elif [ "$SERVICE" = yes ]; then
    # Nothing changed, so no restart; it must still be this version, answering for this data folder.
    wait_ready "$VERSION" 30 || die "TensorSquare is running but does not answer for $DATA at http://127.0.0.1:$TS_PORT as version $VERSION. See: tensorsquare doctor"
  fi
  finish_service
fi
done_step started
if [ "$SERVICE" = yes ]; then
  say "Running in the background, and it starts again by itself after a restart."
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || true)" != yes ]; then
    say "It stops when you log out of this machine. To keep it on (once, needs admin): sudo loginctl enable-linger $(account)"
  fi
fi

# Keep the version in use and the last three others that ran well (on record in versions.list and previous.release, so running
# the installer again for the version in use keeps them too); older copies go. Only the installer's own names are looked at.
in_use="$(readlink "$TS_HOME/app")"
since() { local s; s="$(stat -c %W "$1" 2>/dev/null || echo 0)"; [[ "$s" =~ ^[1-9] ]] || s="$(stat -c %Z "$1" 2>/dev/null || date +%s)"; printf '%s' "$s"; } # <folder>: when it was made, in seconds
grep -q "^$in_use " "$LIST" 2>/dev/null || printf '%s %s %s\n' "$in_use" "$(readlink "$TS_HOME/node")" "$(since "$TS_HOME/$in_use")" >> "$LIST"
keep_app=" $(sed -n 's/^app=//p' "$PREVIOUS" 2>/dev/null || true) $(sed 's/ .*//' "$LIST" | { grep -vxF "$in_use" || true; } | tail -3 | tr '\n' ' ') " # on a first install there is no other
keep_node=" $(sed -n 's/^node=//p' "$PREVIOUS" 2>/dev/null || true) "; for r in $keep_app; do keep_node="$keep_node$(node_of "$r") "; done
for d in "$TS_HOME"/releases/*/; do
  [ -d "$d" ] && [ ! -L "${d%/}" ] || continue
  r="releases/$(basename "$d")"
  [[ "$(basename "$d")" =~ $RELEASE_NAME ]] || continue
  [ "$r" = "$in_use" ] || [[ "$keep_app" == *" $r "* ]] && continue
  rm_owned "$d" || true
done
for d in "$TS_HOME"/runtime/node-*/; do
  [ -d "$d" ] && [ ! -L "${d%/}" ] || continue
  r="runtime/$(basename "$d")"
  [[ "$(basename "$d")" =~ $RUNTIME_NAME ]] || continue
  [ "$r" = "$(readlink "$TS_HOME/node")" ] || [[ "$keep_node" == *" $r "* ]] && continue
  rm_owned "$d" || true
done
for d in "$TS_HOME"/downloads/source.* "$TS_HOME"/downloads/upgrade.*; do
  [[ -d "$d" && ! -L "$d" && "$(basename "$d")" =~ $DOWNLOAD_NAME ]] || continue
  rm_owned "$d" || true
done

# --- 10. The command ----------------------------------------------------------------------------------------------
BIN="$HOME/.local/bin"
mkdir -p "$BIN"
CMD="$BIN/tensorsquare"
if [ -L "$CMD" ] && [[ "$(readlink "$CMD")" == "$TS_HOME/"* ]] || [ ! -e "$CMD" ]; then
  link_to "$CMD" "$TS_HOME/app/bin/tensorsquare"
else
  warn "$CMD already exists and is not ours, so it was left alone. Use $TS_HOME/app/bin/tensorsquare instead."
  CMD="$TS_HOME/app/bin/tensorsquare"
fi
case ":$PATH:" in *":$BIN:"*) TS_CMD=tensorsquare ;; *) TS_CMD="$CMD" ;; esac
done_step command

if [ "$SERVICE" != yes ]; then
  if [ "$HAVE_SYSTEMD" = yes ]; then say "The background service could not be set up (see the note above), so it cannot run in the background by itself."
  elif [ -d /run/systemd/system ]; then
    say "This user has no background services here yet (usual for an account that was reached with su or sudo, and not by signing in)."
    say "With admin rights, once: sudo loginctl enable-linger $(account)"
    say "Then run this installer again: it sets the service up, and TensorSquare starts by itself from then on."
  else say "This machine has no systemd (common in containers and some servers), so it cannot run in the background by itself."; fi
  say "Start it by hand when you want it:"
  say "  $TS_CMD start                      (runs in this window)"
  say "  $TS_CMD start --background         (keeps running after you close the window)"
fi

# --- 11. How to reach it ------------------------------------------------------------------------------------------
step "Done"
say "TensorSquare $VERSION is installed in $TS_HOME"
say ""
say "  On this machine:  http://127.0.0.1:$TS_PORT"
# Only for whoever just installed it. A new version, or an older one, is opened by the browsers that are in already, and what is said here goes into a log then.
if [ "$MODE" != install ]; then :
elif [ "$SERVICE" = yes ] && code="$("$CMD" pair --code-only 2>/dev/null)"; then
  say "  Pairing code:     $code   (works once, for 10 minutes; make another with: $TS_CMD pair)"
  # The private address only once Tailscale really leads here: on a first install the line for that is still to be run.
  at="http://127.0.0.1:$TS_PORT"; [ "${is:-}" != private ] || at="${TS_PUBLIC_ORIGIN:-$at}"
  say "  In one click:     $at/#pair=$code&t3=1   (and on to T3 Code)"
else
  say "  Pairing code:     once it is running, run: $TS_CMD pair"
fi
# The first one is made now, so there is something to go back to from the first day.
if [ "$SERVICE" = yes ] && ! compgen -G "$DATA/backups/*.tsbk" >/dev/null && "$CMD" backup --quiet >/dev/null 2>&1; then say "  First backup:     made, and one follows every day"; fi
say ""
for l in "${ADDRESS_LINES[@]}"; do say "$l"; done
say ""
say "Next: $TS_CMD setup    (what is done and the one next step; an agent can walk you through it)"
rm -f "$STATE"
