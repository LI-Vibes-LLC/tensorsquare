# TensorBank collector package for Linux and macOS: shared settings and helpers. Sourced by the other scripts; defines
# variables and functions only.
#
# Files:
#   ~/.local/share/tensorbank/          the collector and these scripts (TB_HOME; the pair command the server shows uses it)
#   <config dir>/TensorBank/            state, log, device token, backup key, ssh.env (TB_STATE): ~/.config/TensorBank on
#                                       Linux ($XDG_CONFIG_HOME if set), ~/Library/Application Support/TensorBank on macOS,
#                                       the same folder the collector itself uses
#   <TB_STATE>/ssh.env                  the pinned SSH settings the backup pull, the AI worker and admin access use

TB_HOME="${TB_HOME:-$HOME/.local/share/tensorbank}"
# TB_TEST_OS=macos|linux: the other platform's layout and schedules, for packaging/unix/test.sh on a Linux machine.
if [ "${TB_TEST_OS:-}" = macos ] || { [ -z "${TB_TEST_OS:-}" ] && [ "$(uname -s)" = Darwin ]; }; then
  TB_OS=macos
  TB_STATE="${TB_STATE:-$HOME/Library/Application Support/TensorBank}"
else
  TB_OS=linux
  TB_STATE="${TB_STATE:-${XDG_CONFIG_HOME:-$HOME/.config}/TensorBank}"
fi
TB_SSH_ENV="$TB_STATE/ssh.env"

# The pinned SSH settings (ssh.env, written by install.sh): target, port, key and known_hosts file. Host keys are
# checked strictly against that file, never learned or updated.
tb_load_ssh() {
  if [ ! -f "$TB_SSH_ENV" ]; then
    echo "No SSH settings at $TB_SSH_ENV; run install.sh with --ssh-target, --ssh-key and --ssh-known-hosts." >&2
    return 1
  fi
  TB_SSH_TARGET=$(tb_env_value TB_SSH_TARGET)
  TB_SSH_PORT=$(tb_env_value TB_SSH_PORT)
  TB_SSH_KEY=$(tb_env_value TB_SSH_KEY)
  TB_SSH_KNOWN_HOSTS=$(tb_env_value TB_SSH_KNOWN_HOSTS)
  TB_ADMIN_URL=$(tb_env_value TB_ADMIN_URL)
  TB_SSH_PORT=${TB_SSH_PORT:-22}
  if [ -z "$TB_SSH_TARGET" ] || [ -z "$TB_SSH_KEY" ] || [ -z "$TB_SSH_KNOWN_HOSTS" ]; then
    echo "$TB_SSH_ENV is missing TB_SSH_TARGET, TB_SSH_KEY or TB_SSH_KNOWN_HOSTS." >&2
    return 1
  fi
  # The known_hosts path is quoted for OpenSSH's own option parser (it splits an unquoted value at spaces).
  # Only the pinned file vouches for the server: no system-wide known hosts (or a CA there), no DNS fingerprints.
  TB_SSH_OPTS=(-o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no
    -o "UserKnownHostsFile=\"$TB_SSH_KNOWN_HOSTS\"" -o GlobalKnownHostsFile=none -o VerifyHostKeyDNS=no -o ConnectTimeout=10 -i "$TB_SSH_KEY")
}

# A value from ssh.env: the last KEY=value line, the value taken literally (no shell evaluation).
tb_env_value() {
  sed -n "s/^$1=//p" "$TB_SSH_ENV" | tail -1
}

# The target as scp needs it: an IPv6 host in brackets (user@[2001:db8::1]:path), since scp splits host:path at the
# first colon.
tb_scp_target() {
  case "${TB_SSH_TARGET#*@}" in
    *:*) echo "${TB_SSH_TARGET%%@*}@[${TB_SSH_TARGET#*@}]" ;;
    *) echo "$TB_SSH_TARGET" ;;
  esac
}

# A command on the server over the pinned SSH connection.
tb_ssh() {
  ssh -p "$TB_SSH_PORT" "${TB_SSH_OPTS[@]}" "$TB_SSH_TARGET" "$@"
}

# One run at a time per lock file: an advisory lock (flock, taken through Perl: macOS has no flock command) on this
# shell's file descriptor 9. The lock belongs to that open file, so it holds while this shell (or anything it started
# that inherited the descriptor) keeps it open, and the OS releases it however the process ends: nothing goes stale.
# Returns 1 if another run holds it.
#   tb_lock FILE [FD] [wait]   (FD: 9 unless given, for a second lock held alongside; wait: block until it's free)
tb_lock() {
  local fd="${2:-9}" how=nb
  case "$fd" in [3-9]) ;; *) return 1 ;; esac
  [ "${3:-}" = wait ] && how=wait
  eval "exec $fd>>\"\$1\"" || return 1
  TB_LOCK_FD=$fd TB_LOCK_HOW=$how perl -MFcntl=:flock -e '
    open(my $fh, ">&=", $ENV{TB_LOCK_FD}) or exit 2;
    exit(flock($fh, LOCK_EX | ($ENV{TB_LOCK_HOW} eq "wait" ? 0 : LOCK_NB)) ? 0 : 1)'
}

#   tb_unlock [FD]
tb_unlock() {
  local fd="${1:-9}"
  case "$fd" in [3-9]) eval "exec $fd>&-" 2>/dev/null || true ;; esac
}

# Runs the calling script in a process group of its own, re-executing it once through Perl's setpgrp (macOS has no
# setsid), so a deadline can stop it with everything it started. Call first: tb_own_group "$0" "$@".
tb_own_group() {
  [ "${TB_OWN_GROUP:-}" = "$$" ] && return 0
  export TB_OWN_GROUP=$$
  exec perl -e 'setpgrp(0, 0); exec { $ARGV[0] } @ARGV or exit 127' bash "$@"
}

# A deadline for the whole run: after SECONDS, everything in this process group is stopped (TERM), however it hangs (an
# SSH command that never returns); whatever is still there after a grace period (one ignoring TERM, holding the lock) is
# killed. The watchdog ignores the TERM it sends, so it is there to do that. launchd has no run limit of its own;
# systemd's TimeoutStartSec is a second one.
tb_deadline() {
  # Once it fires, a process of its own (the run's cleanup may stop the first) sends TERM, waits until only it is left or
  # the grace is over, then sends KILL. It holds none of the run's locks (7-9), so it never keeps one after the run.
  perl -e '$g = getpgrp(); sleep $ARGV[0]; exit if fork; $SIG{TERM} = "IGNORE"; kill "TERM", -$g;
    for (1 .. $ARGV[1]) { sleep 1; exit unless grep { $_ != $$ } split " ", `pgrep -g $g` } kill "KILL", -$g' "$1" "${TB_DEADLINE_GRACE:-30}" </dev/null >/dev/null 2>&1 7>&- 8>&- 9>&- &
  TB_DEADLINE_PID=$!
}

# The run finished in time: its watchdog goes (KILL: it may be past ignoring TERM).
tb_end_deadline() {
  if [ -n "${TB_DEADLINE_PID:-}" ]; then kill -KILL "$TB_DEADLINE_PID" 2>/dev/null || true; fi
}

# Whether a folder is private to this user: a real folder (not a symlink), owned by them, writable by no one else. Files
# written there by name (logs, temporary files) can't then be swapped for links by another account.
tb_private_dir() {
  [ -d "$1" ] && [ ! -L "$1" ] && perl -e '@s = lstat($ARGV[0]) or exit 1; exit(($s[4] == $< && !($s[2] & 022)) ? 0 : 1)' "$1"
}
# A UTC-stamped line to a log file and to stdout.
tb_log_to() {
  local file="$1"
  shift
  local line
  line="$(date -u '+%Y-%m-%d %H:%M:%SZ')  $*"
  echo "$line"
  echo "$line" >>"$file"
}

# The integrity check (as the server's backup:verify makes it): "TBBK1\n" | header JSON | "\n" | IV(16) | ciphertext |
# HMAC-SHA256(32), the MAC keyed with HMAC(master, "tensorbank-backup-mac-v1") over everything before it. Perl (core
# modules only, on macOS and Linux alike) reads the key from its file, so it never appears in a process listing.
# Prints the header's record count; exits non-zero if the file isn't intact.
#   tb_verify_backup FILE KEY_FILE
tb_verify_backup() {
  perl -e '
    use strict; use warnings; use Digest::SHA; use MIME::Base64;
    my ($path, $keyfile) = @ARGV;
    open(my $k, "<", $keyfile) or die "no key\n"; local $/; my $b64 = <$k>; close $k; $b64 =~ s/\s+//g;
    my $master = decode_base64($b64); die "key is not 32 bytes\n" unless length($master) == 32;
    sub hmac { my ($key, $fh, $len, $data) = @_;
      $key = Digest::SHA::sha256($key) if length($key) > 64; $key .= "\0" x (64 - length $key);
      my $inner = Digest::SHA->new(256); $inner->add($key ^ ("\x36" x 64));
      if (defined $fh) { my $left = $len; while ($left > 0) { my $n = read($fh, my $buf, $left < 1048576 ? $left : 1048576);
        die "ended early\n" unless $n; $inner->add($buf); $left -= $n } } else { $inner->add($data) }
      return Digest::SHA::sha256(($key ^ ("\x5c" x 64)) . $inner->digest) }
    my $mackey = hmac($master, undef, 0, "tensorbank-backup-mac-v1");
    open(my $f, "<:raw", $path) or die "cannot open\n"; my $size = -s $f;
    read($f, my $probe, $size < 4096 ? $size : 4096); die "not a TensorBank backup\n" unless substr($probe, 0, 6) eq "TBBK1\n";
    my $end = index($probe, "\n", 6); die "damaged header\n" if $end < 0;
    die "truncated\n" if $size < $end + 1 + 16 + 16 + 32;
    my $header = substr($probe, 6, $end - 6);
    seek($f, 0, 0); my $actual = hmac($mackey, $f, $size - 32);
    read($f, my $expected, 32) == 32 or die "truncated\n";
    my $diff = 0; $diff |= ord(substr($actual, $_, 1)) ^ ord(substr($expected, $_, 1)) for 0 .. 31;
    die "failed its integrity check\n" if $diff;
    my ($records) = $header =~ /"records"\s*:\s*(\d+)/; print defined $records ? $records : "?", "\n";
  ' "$1" "$2"
}
