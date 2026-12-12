#!/usr/bin/env bash
# Copies new encrypted TensorBank backups from the VPS to this machine (the off-VPS copy), checks each one with the key,
# and tells the server it was copied. Runs daily from the systemd user timer / LaunchAgent install.sh sets up; safe to
# run by hand, over the pinned SSH settings in ssh.env.
#
# First run: fetches the backup key once into <state dir>/backup.key (mode 0600, readable only by you). The key is never
# printed or put on a command line. Keep a second copy in your password manager.
#   tb-pull-backups.sh [--dest DIR] [--keep N]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tb-common.sh
. "$here/tb-common.sh"
tb_own_group "$0" "$@"

dest="$HOME/TensorBankBackup"
keep=30
while [ $# -gt 0 ]; do
  case "$1" in
    --dest) dest="$2"; shift 2 ;;
    --keep) keep="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ "$keep" =~ ^[0-9]+$ ]] && [ "$keep" -ge 1 ] || { echo "--keep must be a positive number." >&2; exit 2; }
umask 077
mkdir -p "$dest" "$TB_STATE"
# The backup folder must be this user's alone: the log, the downloads and their temporary files are written there by name.
if ! tb_private_dir "$dest"; then
  echo "$dest must be a folder of your own that no one else can write to (not a link; chmod go-w)." >&2
  exit 1
fi
log_file="$dest/pull.log"
if [ -L "$log_file" ] || { [ -e "$log_file" ] && [ ! -f "$log_file" ]; }; then
  echo "$log_file must be a plain file." >&2
  exit 1
fi
log() { tb_log_to "$log_file" "$@"; }
key_file="$TB_STATE/backup.key"

verify() { tb_verify_backup "$1" "$key_file"; }

if ! tb_lock "$dest/pull.lock"; then
  log "Another backup pull is running for this folder; leaving it to finish."
  exit 0
fi
stage=""
partial=""
cleanup() {
  [ -n "$partial" ] && rm -f "$partial"
  tb_end_deadline
  tb_unlock
}
trap cleanup EXIT
# The whole run within two hours (as the Windows task's limit), whatever hangs.
tb_deadline "${TB_TEST_DEADLINE:-7200}"

run() {
  # (set -e doesn't reach inside a function called from if: every step that can fail is checked.)
  tb_load_ssh || return 1
  local list
  list=$(tb_ssh 'sudo -n -u tensorbank /srv/tensorbank/bin/tensorbank backup:list --json') || { log "ERROR: could not list the server's backups"; return 1; }
  # The list as lines of "file<TAB>bytes<TAB>pulled<TAB>known_good" (perl's core JSON::PP).
  local rows
  rows=$(printf '%s' "$list" | perl -MJSON::PP -e '
    local $/; my $l = decode_json(<STDIN>); $l = [] unless ref $l eq "ARRAY";
    for my $b (@$l) { printf "%s\t%s\t%s\t%s\n", $b->{file} // "", $b->{bytes} // 0, ($b->{pulled_at} ? 1 : 0), ($b->{known_good} ? 1 : 0) }')
  if [ -z "$rows" ]; then log "No backups on the server yet."; return 0; fi

  if [ ! -s "$key_file" ]; then
    # One fetch at a time for every destination (pulls to different folders share the key): a lock in the state folder
    # on a second descriptor, the key looked for again once it's held, and a temporary file of this run's own.
    tb_lock "$TB_STATE/backup-key.lock" 8 wait || { log "ERROR: could not lock the backup key"; return 1; }
    if [ ! -s "$key_file" ]; then
      local key_tmp
      key_tmp=$(mktemp "$TB_STATE/backup.key.XXXXXX") || { tb_unlock 8; log "ERROR: could not create a file for the key"; return 1; }
      # Straight from the SSH session into a 0600 file; never echoed.
      if ! tb_ssh 'sudo -n cat /srv/tensorbank/secrets/backup.key' >"$key_tmp" || [ ! -s "$key_tmp" ]; then
        rm -f "$key_tmp"
        tb_unlock 8
        log "ERROR: could not fetch the backup key"
        return 1
      fi
      if ! mv "$key_tmp" "$key_file"; then
        rm -f "$key_tmp"
        tb_unlock 8
        log "ERROR: could not store the backup key"
        return 1
      fi
      log "Stored the backup key at $key_file (readable only by you)."
    fi
    tb_unlock 8
  fi

  local copied=0 protect="" file bytes pulled known local records
  while IFS=$'\t' read -r file bytes pulled known; do
    [[ "$file" =~ ^tensorbank-[0-9]{8}T[0-9]{6}Z\.tbbk$ ]] || continue
    [[ "$bytes" =~ ^[0-9]+$ ]] || continue
    [ "$known" = 1 ] && protect="$protect $file"
    local="$dest/$file"
    # The backup's own name must be a plain file or nothing: a directory or a symlink there is someone else's.
    if [ -L "$local" ] || { [ -e "$local" ] && [ ! -f "$local" ]; }; then
      log "ERROR: $local exists and isn't a plain file; move it away and run again"
      return 1
    fi
    if [ -f "$local" ]; then
      # A local copy counts only if it verifies; a damaged one is replaced while the server still has it.
      if [ "$(wc -c <"$local" | tr -d ' ')" = "$bytes" ] && verify "$local" >/dev/null 2>&1; then
        [ "$pulled" = 1 ] || tb_ssh "sudo -n -u tensorbank /srv/tensorbank/bin/tensorbank backup:mark-pulled $file" >/dev/null || { log "ERROR: could not mark $file copied"; return 1; }
        continue
      fi
      log "Local copy of $file failed verification; copying it again."
      rm -f "$local" || { log "ERROR: could not remove the damaged copy of $file"; return 1; }
    fi
    # Stage a copy readable by the SSH user, copy it down, then remove the staging copy.
    stage=$(tb_ssh "d=\$(mktemp -d /tmp/tbbk-XXXXXX) && sudo -n install -m 600 -o \$(id -un) /srv/tensorbank/backups/nightly/$file \$d/ && echo \$d" | tr -d '\r\n') || true
    [[ "$stage" =~ ^/tmp/tbbk-[A-Za-z0-9]+$ ]] || { log "ERROR: unexpected staging path"; return 1; }
    # This run's own download file: nothing another run writes can be what this one checks and publishes.
    partial="$local.$$.$RANDOM.partial"
    local ok=1
    scp -P "$TB_SSH_PORT" "${TB_SSH_OPTS[@]}" -q "$(tb_scp_target):$stage/$file" "$partial" || ok=0
    tb_ssh "rm -rf $stage" >/dev/null || true
    stage=""
    [ "$ok" = 1 ] || { log "ERROR: copying $file failed"; return 1; }
    [ "$(wc -c <"$partial" | tr -d ' ')" = "$bytes" ] || { log "ERROR: size mismatch for $file"; return 1; }
    records=$(verify "$partial") || { log "ERROR: $file failed its integrity check"; return 1; }
    # Published only once in place: a failed move leaves the download for cleanup, nothing marked.
    # rename(2), not mv: it replaces exactly that name and fails rather than moving the file into a directory there.
    perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' "$partial" "$local" && [ -f "$local" ] && [ ! -L "$local" ] ||
      { log "ERROR: could not put $file in place"; return 1; }
    partial=""
    tb_ssh "sudo -n -u tensorbank /srv/tensorbank/bin/tensorbank backup:mark-pulled $file" >/dev/null || { log "ERROR: could not mark $file copied"; return 1; }
    log "Copied and verified $file ($((bytes / 1048576)) MB, $records records)."
    copied=$((copied + 1))
  done <<<"$rows"

  # The newest backup a restore drill proved good (known_good) is kept however many newer ones arrive.
  local all count drop name
  all=$(cd "$dest" && ls -1 | grep -E '^tensorbank-[0-9]{8}T[0-9]{6}Z\.tbbk$' | sort || true)
  count=$(printf '%s\n' "$all" | grep -c . || true)
  if [ "$count" -gt "$keep" ]; then
    drop=$((count - keep))
    while IFS= read -r name; do
      case " $protect " in *" $name "*) continue ;; esac
      rm -f "$dest/$name" || { log "ERROR: could not prune $name"; return 1; }
      log "Pruned $name."
    done <<<"$(printf '%s\n' "$all" | head -n "$drop")"
  fi
  [ "$copied" -gt 0 ] || log "Up to date."
  # Keep the log short.
  if [ "$(wc -l <"$log_file")" -gt 500 ]; then
    # Through a temporary file of this run's own (mktemp: created new, never an existing name or link), then renamed.
    local rot
    rot=$(mktemp "$dest/.pull.log.XXXXXX") && tail -n 400 "$log_file" >"$rot" && mv -f "$rot" "$log_file" || rm -f "${rot:-}"
  fi
}

if ! run; then
  log "ERROR: the backup pull did not finish."
  exit 1
fi
