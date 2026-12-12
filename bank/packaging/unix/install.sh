#!/usr/bin/env bash
# Installs the TensorBank collector package on Linux or macOS, for the current user (no sudo). Run it from the unpacked
# package folder (Linux and macOS; on Windows the collector is set up by hand: docs/collectors.md).
#
#   ./install.sh [--ssh-target user@host --ssh-key FILE --ssh-known-hosts FILE [--ssh-port 22]]
#                [--admin-url https://tensorbank.<tailnet>.ts.net]
#                [--worker none|claude|codex [--worker-connection NAME] [--worker-minutes 15]]
#                [--no-collector] [--no-backups] [--no-activate]
#   ./install.sh --uninstall
#
# What it does:
#  - copies the collector and the scripts to ~/.local/share/tensorbank (the path the pair command TensorBank shows uses);
#  - with --ssh-*: writes the pinned SSH settings (<state dir>/ssh.env, 0600) the backup pull, the AI worker and admin
#    access use, and points the collector at them (unless it is paired as a device, which is kept);
#  - schedules, as you: the collector every 5 minutes (each source then runs on its own schedule from Sources), the backup
#    pull daily at 11:00 and after login, and with --worker the AI worker every --worker-minutes. Linux: systemd user
#    timers; macOS: LaunchAgents. --no-activate writes them without loading them.
# Pair the collector afterwards with the command TensorBank shows under Devices. --uninstall removes the schedules and
# keeps the files and settings.
set -euo pipefail
pkg="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tb-common.sh
. "$pkg/tb-common.sh"

ssh_target="" ssh_key="" ssh_known="" ssh_port=22 admin_url=""
worker="" worker_connection="" worker_minutes=15
collector=1 backups=1 activate=1 uninstall=0
while [ $# -gt 0 ]; do
  case "$1" in
    --ssh-target) ssh_target="$2"; shift 2 ;;
    --ssh-key) ssh_key="$2"; shift 2 ;;
    --ssh-known-hosts) ssh_known="$2"; shift 2 ;;
    --ssh-port) ssh_port="$2"; shift 2 ;;
    --admin-url) admin_url="$2"; shift 2 ;;
    --worker) worker="$2"; shift 2 ;;
    --worker-connection) worker_connection="$2"; shift 2 ;;
    --worker-minutes) worker_minutes="$2"; shift 2 ;;
    --no-collector) collector=0; shift ;;
    --no-backups) backups=0; shift ;;
    --no-activate) activate=0; shift ;;
    --uninstall) uninstall=1; shift ;;
    -h | --help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1 (see --help)" >&2; exit 2 ;;
  esac
done

die() { echo "$*" >&2; exit 1; }
# A path made absolute (the schedules run from elsewhere).
abspath() { case "$1" in /*) echo "$1" ;; "~"/*) echo "$HOME/${1#\~/}" ;; *) echo "$PWD/$1" ;; esac; }

# Settings are checked before anything changes.
if [ -n "$ssh_target" ] || [ -n "$ssh_key" ] || [ -n "$ssh_known" ]; then
  [ -n "$ssh_target" ] && [ -n "$ssh_key" ] && [ -n "$ssh_known" ] || die "--ssh-target, --ssh-key and --ssh-known-hosts go together."
  # A host name, an IPv4 address, or an IPv6 one (bare or in [brackets], stored bare: ssh takes it so; scp gets brackets).
  [[ "$ssh_target" =~ ^[A-Za-z0-9._-]+@(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.:_-]+)$ ]] || die "--ssh-target must be user@host."
  ssh_host=${ssh_target#*@}
  ssh_host=${ssh_host#[}
  ssh_host=${ssh_host%]}
  ssh_target="${ssh_target%%@*}@$ssh_host"
  [[ "$ssh_port" =~ ^[0-9]{1,5}$ ]] && [ "$ssh_port" -ge 1 ] && [ "$ssh_port" -le 65535 ] || die "--ssh-port must be a port number."
  ssh_key=$(abspath "$ssh_key")
  ssh_known=$(abspath "$ssh_known")
  [ -f "$ssh_key" ] || die "No SSH key at $ssh_key."
  [ -s "$ssh_known" ] || die "No known_hosts file at $ssh_known (the VPS's pinned host key)."
  # OpenSSH expands % in these paths and reads a double quote as quoting: neither can be part of a name here.
  for v in "$ssh_key" "$ssh_known"; do case "$v" in *$'\n'* | *'"'* | *%*) die "SSH file paths can't hold a line break, a double quote or %." ;; esac; done
fi
if [ -n "$admin_url" ]; then
  [[ "$admin_url" =~ ^https://[a-z0-9-]+(\.[a-z0-9-]+)+\.ts\.net/?$ ]] || die "--admin-url must be the https tailnet address, e.g. https://tensorbank.tail1234.ts.net."
fi
case "$worker" in "" | none | claude | codex) ;; *) die "--worker must be none, claude or codex." ;; esac
if [ -n "$worker" ] && [ "$worker" != none ]; then
  # Each agent's own connection unless one is named.
  if [ -z "$worker_connection" ]; then if [ "$worker" = codex ]; then worker_connection=Codex; else worker_connection="Claude Code"; fi; fi
  printf '%s' "$worker_connection" | perl -ne 'exit(/\A[^"\x00-\x1f]{1,60}\z/ ? 0 : 1)' || die "--worker-connection must be 1-60 characters, with no double quote or control character."
  [[ "$worker_minutes" =~ ^[0-9]+$ ]] && [ "$worker_minutes" -ge 5 ] && [ "$worker_minutes" -le 1440 ] || die "--worker-minutes must be 5 to 1440."
  command -v "$worker" >/dev/null || die "$worker isn't on PATH here; install it first."
fi

umask 077
# Where the user manager looks for units: its own XDG_CONFIG_HOME (which may differ from this shell's), else ~/.config.
mgr_xdg=$(systemctl --user show-environment 2>/dev/null | sed -n 's/^XDG_CONFIG_HOME=//p' || true)
units_dir="${mgr_xdg:-$HOME/.config}/systemd/user"
agents_dir="$HOME/Library/LaunchAgents"
LABELS=(collector backup-pull worker)

# The schedule for one job: its systemd user timer (Linux) or LaunchAgent (macOS) removed.
unschedule() {
  local name="$1"
  if [ "$TB_OS" = linux ]; then
    if [ "$activate" = 1 ] && command -v systemctl >/dev/null; then systemctl --user disable --now "tensorbank-$name.timer" >/dev/null 2>&1 || true; fi
    rm -f "$units_dir/tensorbank-$name.timer" "$units_dir/tensorbank-$name.service"
  else
    local plist="$agents_dir/com.tensorbank.$name.plist"
    if [ "$activate" = 1 ] && [ -f "$plist" ]; then launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true; fi
    rm -f "$plist"
  fi
}

if [ "$uninstall" = 1 ]; then
  for name in "${LABELS[@]}"; do unschedule "$name"; done
  [ "$TB_OS" = linux ] && [ "$activate" = 1 ] && command -v systemctl >/dev/null && systemctl --user daemon-reload >/dev/null 2>&1 || true
  echo "Removed the TensorBank schedules. Files and settings are kept in $TB_HOME and $TB_STATE."
  exit 0
fi

# Files: each copied beside its old self and moved into place, so a run in progress never sees half a file.
[ "$collector" = 0 ] || [ -f "$pkg/tb-collector-claudecode" ] || die "No tb-collector-claudecode in $pkg."
mkdir -p "$TB_HOME" "$TB_STATE"
chmod 700 "$TB_HOME" "$TB_STATE"
# One install at a time (held until this script ends): two at once can't swap each other's half-copied files in.
tb_lock "$TB_STATE/install.lock" 7 wait || die "Couldn't take the install lock ($TB_STATE/install.lock)."
for f in tb-common.sh tb-pull-backups.sh tb-worker.sh tb-admin.sh install.sh tb-collector-claudecode; do
  [ -f "$pkg/$f" ] || continue
  [ "$pkg/$f" -ef "$TB_HOME/$f" ] && continue
  tmp=$(mktemp "$TB_HOME/.$f.XXXXXX")
  cp "$pkg/$f" "$tmp"
  chmod 700 "$tmp"
  mv -f "$tmp" "$TB_HOME/$f"
done
if [ "$TB_OS" = macos ]; then
  # Unsigned (ad-hoc signed) and maybe downloaded through a browser: Gatekeeper's quarantine flag would stop it running.
  xattr -dr com.apple.quarantine "$TB_HOME" 2>/dev/null || true
fi

if [ -n "$ssh_target" ]; then
  {
    echo "# Pinned SSH settings for TensorBank (install.sh). Host keys are checked against TB_SSH_KNOWN_HOSTS only."
    echo "TB_SSH_TARGET=$ssh_target"
    echo "TB_SSH_PORT=$ssh_port"
    echo "TB_SSH_KEY=$ssh_key"
    echo "TB_SSH_KNOWN_HOSTS=$ssh_known"
    [ -z "$admin_url" ] || echo "TB_ADMIN_URL=${admin_url%/}"
  } >"$TB_SSH_ENV.tmp"
  mv -f "$TB_SSH_ENV.tmp" "$TB_SSH_ENV"
elif [ -n "$admin_url" ]; then
  # The admin URL alone (a device paired over the tailnet needs no SSH): kept with whatever SSH settings there are.
  { [ -f "$TB_SSH_ENV" ] && grep -v '^TB_ADMIN_URL=' "$TB_SSH_ENV" || echo "# TensorBank settings (install.sh)."; } >"$TB_SSH_ENV.tmp"
  echo "TB_ADMIN_URL=${admin_url%/}" >>"$TB_SSH_ENV.tmp"
  mv -f "$TB_SSH_ENV.tmp" "$TB_SSH_ENV"
fi

# collector.json beside the collector: SSH mode from ssh.env, unless it is paired as a device (mode, server and token
# kept). Written under the collector's own lock (collector.lock in the state folder, created exclusively), so a run
# never reads it half-written and a pairing in progress isn't overwritten.
if [ "$collector" = 1 ] && [ -n "$ssh_target" ]; then
  lockf="$TB_STATE/collector.lock"
  # The collector's own lock (an OS-held flock on collector.lock, as the collector takes it): waited for up to two minutes.
  got=0
  for _ in $(seq 1 60); do if tb_lock "$lockf" 6; then got=1; break; fi; sleep 2; done
  [ "$got" = 1 ] || die "The collector is busy (its lock is held); try again in a few minutes."
  TB_SSH_PORT_V="$ssh_port" TB_SSH_KEY_V="$ssh_key" TB_SSH_KNOWN_V="$ssh_known" TB_SSH_TARGET_V="$ssh_target" TB_SSH_EXE="$(command -v ssh)" \
    perl -MJSON::PP -e '
      my ($path) = @ARGV; my $old = {};
      # Only a missing file is an empty configuration: one that cannot be read or is not a JSON object stops the
      # install (it may hold the settings of a paired device, which would otherwise be lost). No apostrophes in here:
      # this program is inside a single-quoted shell string.
      if (-e $path || -l $path) {
        open(my $f, "<:raw", $path) or die "Cannot read $path: $!. Fix or move it, then run install.sh again.\n";
        local $/; my $t = <$f>; $t =~ s/\A\xEF\xBB\xBF//;
        $old = eval { decode_json($t) };
        die "$path is not valid JSON settings. Fix or move it, then run install.sh again.\n" unless ref $old eq "HASH";
      }
      my $cfg = { ssh_exe => $ENV{TB_SSH_EXE}, target => $ENV{TB_SSH_TARGET_V},
        ssh_args => ["-p", $ENV{TB_SSH_PORT_V}, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
          "-o", "UpdateHostKeys=no", "-o", "UserKnownHostsFile=\"$ENV{TB_SSH_KNOWN_V}\"", "-o", "GlobalKnownHostsFile=none", "-o", "VerifyHostKeyDNS=no", "-o", "ConnectTimeout=10", "-i", $ENV{TB_SSH_KEY_V}] };
      if (($old->{mode} // "") eq "device") { $cfg->{$_} = $old->{$_} for grep { exists $old->{$_} } qw(mode server_url device_token_file) }
      open(my $o, ">:raw", "$path.tmp") or die "cannot write $path.tmp\n"; print $o JSON::PP->new->canonical->pretty->encode($cfg); close $o or die;
      rename("$path.tmp", $path) or die "cannot replace $path\n";' "$TB_HOME/collector.json"
  tb_unlock 6 # (the lock file itself stays: the OS lock on it is what counts)
fi

# systemd's ExecStart quoting: each argument in double quotes, with \ " % and $ escaped.
sd_quote() { local a="$1"; a=${a//\\/\\\\}; a=${a//\"/\\\"}; a=${a//%/%%}; a=${a//\$/\$\$}; printf '"%s"' "$a"; }
# Environment= quoting: the same, except $ (systemd doesn't expand it there, so it stays as it is).
sd_env_quote() { local a="$1"; a=${a//\\/\\\\}; a=${a//\"/\\\"}; a=${a//%/%%}; printf '"%s"' "$a"; }
# XML text (sed: bash 5.2 reads & in a ${var//.../...} replacement as the match, and macOS has bash 3.2).
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'; }

# One job's schedule. Linux: a oneshot service and its timer (timer lines given); macOS: a LaunchAgent (plist keys
# given). The command is its arguments; `path` adds this shell's PATH (the AI worker finds claude/codex with it).
schedule_linux() {
  local name="$1" what="$2" timer="$3" path="$4"
  shift 4
  local exec="" a
  for a in "$@"; do exec="$exec $(sd_quote "$a")"; done
  mkdir -p "$units_dir"
  {
    echo "[Unit]"
    echo "Description=TensorBank $what"
    echo
    echo "[Service]"
    echo "Type=oneshot"
    echo "ExecStart=${exec# }"
    echo "Nice=10"
    # Longer than the worker's own clean-up (about 30 s to stop an agent, then SIGKILL).
    echo "TimeoutStopSec=60"
    # A whole-run limit too (the scripts keep their own deadlines; this also covers the collector): as the Windows tasks'.
    case "$name" in worker) echo "TimeoutStartSec=75min" ;; backup-pull) echo "TimeoutStartSec=3h" ;; *) echo "TimeoutStartSec=2h" ;; esac
    [ "$path" = 1 ] && echo "Environment=$(sd_env_quote "PATH=$PATH")"
    # The settings folder this installation uses, so a job started without this shell's environment finds ssh.env there.
    echo "Environment=$(sd_env_quote "TB_STATE=$TB_STATE")"
    echo "StandardOutput=null"
  } >"$units_dir/tensorbank-$name.service"
  {
    echo "[Unit]"
    echo "Description=TensorBank $what (schedule)"
    echo
    echo "[Timer]"
    printf '%s\n' "$timer"
    echo
    echo "[Install]"
    echo "WantedBy=timers.target"
  } >"$units_dir/tensorbank-$name.timer"
}

schedule_macos() {
  local name="$1" what="$2" keys="$3" path="$4"
  shift 4
  local plist="$agents_dir/com.tensorbank.$name.plist" a
  mkdir -p "$agents_dir"
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<plist version="1.0"><dict>'
    echo "  <key>Label</key><string>com.tensorbank.$name</string>"
    echo "  <!-- TensorBank $(xml "$what") -->"
    echo '  <key>ProgramArguments</key><array>'
    for a in "$@"; do echo "    <string>$(xml "$a")</string>"; done
    echo '  </array>'
    printf '%s\n' "$keys"
    # The settings folder this installation uses (and PATH where asked), so a job launchd starts finds ssh.env there.
    printf '  <key>EnvironmentVariables</key><dict><key>TB_STATE</key><string>%s</string>' "$(xml "$TB_STATE")"
    [ "$path" = 1 ] && printf '<key>PATH</key><string>%s</string>' "$(xml "$PATH")"
    echo '</dict>'
    # Longer than the worker's own clean-up (about 30 s to stop an agent, then SIGKILL): launchd's default is 20 s.
    echo '  <key>ExitTimeOut</key><integer>60</integer>'
    echo '  <key>ProcessType</key><string>Background</string>'
    echo '  <key>StandardOutPath</key><string>/dev/null</string>'
    echo '  <key>StandardErrorPath</key><string>/dev/null</string>'
    echo '</dict></plist>'
  } >"$plist.tmp"
  mv -f "$plist.tmp" "$plist"
}

scheduled=()
if [ "$collector" = 1 ]; then
  unschedule collector
  if [ "$TB_OS" = linux ]; then
    schedule_linux collector "Claude Code collector" $'OnBootSec=2min\nOnUnitActiveSec=5min\nAccuracySec=30s' 0 "$TB_HOME/tb-collector-claudecode" --state-dir "$TB_STATE"
  else
    schedule_macos collector "Claude Code collector" $'  <key>StartInterval</key><integer>300</integer>\n  <key>RunAtLoad</key><true/>' 0 "$TB_HOME/tb-collector-claudecode" --state-dir "$TB_STATE"
  fi
  scheduled+=(collector)
fi
if [ "$backups" = 1 ] && [ -f "$TB_SSH_ENV" ]; then
  unschedule backup-pull
  if [ "$TB_OS" = linux ]; then
    schedule_linux backup-pull "backup pull" $'OnCalendar=*-*-* 11:00:00\nPersistent=true\nOnStartupSec=10min' 0 "$TB_HOME/tb-pull-backups.sh"
  else
    schedule_macos backup-pull "backup pull" $'  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>11</integer><key>Minute</key><integer>0</integer></dict>\n  <key>RunAtLoad</key><true/>' 0 "$TB_HOME/tb-pull-backups.sh"
  fi
  scheduled+=(backup-pull)
fi
if [ "$worker" = none ]; then
  unschedule worker
elif [ -n "$worker" ]; then
  unschedule worker
  if [ "$TB_OS" = linux ]; then
    schedule_linux worker "AI worker ($worker)" "OnBootSec=3min"$'\n'"OnUnitActiveSec=${worker_minutes}min" 1 "$TB_HOME/tb-worker.sh" --agent "$worker" --connection "$worker_connection"
  else
    schedule_macos worker "AI worker ($worker)" "  <key>StartInterval</key><integer>$((worker_minutes * 60))</integer>" 1 "$TB_HOME/tb-worker.sh" --agent "$worker" --connection "$worker_connection"
  fi
  scheduled+=(worker)
fi

if [ "$activate" = 1 ] && [ ${#scheduled[@]} -gt 0 ]; then
  if [ "$TB_OS" = linux ]; then
    if ! systemctl --user daemon-reload 2>/dev/null; then
      echo "The units are in $units_dir, but systemctl --user isn't reachable from this session. Log in normally and run:"
      units=""; for name in "${scheduled[@]}"; do units="$units tensorbank-$name.timer"; done
      echo "  systemctl --user daemon-reload && systemctl --user enable --now$units"
    else
      for name in "${scheduled[@]}"; do systemctl --user enable --now "tensorbank-$name.timer" >/dev/null; done
      if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo no)" != yes ]; then
        echo "Note: the timers run while you're logged in. To keep them running when you're not: sudo loginctl enable-linger $(id -un)"
      fi
    fi
  else
    for name in "${scheduled[@]}"; do
      launchctl bootstrap "gui/$(id -u)" "$agents_dir/com.tensorbank.$name.plist" 2>/dev/null || launchctl load -w "$agents_dir/com.tensorbank.$name.plist"
    done
  fi
fi

echo "Installed in $TB_HOME (settings and logs in $TB_STATE)."
[ ${#scheduled[@]} -eq 0 ] || echo "Scheduled: ${scheduled[*]}$([ "$activate" = 1 ] || echo ' (written, not loaded: --no-activate)')."
[ -f "$TB_SSH_ENV" ] || echo "No SSH settings yet: the backup pull and the AI worker need --ssh-target, --ssh-key and --ssh-known-hosts."
if [ "$collector" = 1 ]; then
  echo "Next: pair this machine under Devices in TensorBank and run the pair command it shows here:"
  # (with this installation's settings folder, as the scheduled runs use it: one lock, one set of checkpoints)
  printf '  %q pair --state-dir %q --server <address> --code <code>\n' "$TB_HOME/tb-collector-claudecode" "$TB_STATE"
fi
