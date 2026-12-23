#!/usr/bin/env bash
# Finishes or undoes a change of version that was cut off: by a power cut, a full disk, a killed process.
# The installer puts a copy of this into TensorSquare's own folder, beside the versions and part of none of them, so it
# works whichever of them is broken. It goes by upgrade.journal, which is written before anything is stopped or changed.
#   recover.sh before   before the app starts: sees to it that one whole version is in place
#   recover.sh after    once it was started: if it answers, the change is over; if not, this fails, and the next start goes back
# and for the installer, while it works itself:
#   recover.sh put NAME=value ...    writes into the journal
#   recover.sh back     puts the version before in place again. Its last line says, for the owner, what became of the data
#   recover.sh keep     the version in place answered, so the change is over
# Your data is never put back to an earlier state by itself once somebody used the new version.
# Going back to an older version is a change like any other (kind=back): "the version before" is then the newer one, which does the work.
# undone=yes: the steps the older one does not know may have been undone in the data already.
# used=yes: somebody did something with the version that started (src/use.ts in it). became: same, restored or kept, once the version before is in place again.
set -uo pipefail
umask 077

TS_HOME="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
J="$TS_HOME/upgrade.journal"
[ -f "$J" ] || exit 0
conf() { sed -n "s/^$1=//p" "$TS_HOME/config.env" 2>/dev/null | tail -1; }
TS_DATA="$(conf TS_DATA)"; TS_DATA="${TS_DATA:-$TS_HOME/data}"
TS_PORT="$(conf TS_PORT)"; TS_PORT="${TS_PORT:-7777}"
export TS_HOME TS_DATA TS_PORT

# One change at a time. While the installer works it holds this lock and looks after everything itself.
if [ "${TS_IN_SWITCH:-}" != 1 ]; then
  exec 9> "$TS_HOME/.install.lock" || exit 0
  flock -n 9 || exit 0
fi

say() { printf '%s\n' "$*"; }
BECAME=""
of() { sed -n "s/^$1=//p" "$J" 2>/dev/null | tail -1; }
# Whole or not at all, and on the disk before it counts. Fails when that is not possible.
put() { # NAME=value ...
  local all k
  all="$(cat "$J")" || return 1
  for k; do all="$(grep -v "^${k%%=*}=" <<< "$all"; printf '%s\n' "$k")"; done
  printf '%s\n' "$all" > "$J.tmp" && sync "$J.tmp" && mv "$J.tmp" "$J" && sync "$TS_HOME"
}
cli() { # <releases/...> <runtime/...> <command ...>
  local a="$1" n="$2"; shift 2
  "$TS_HOME/$n/bin/node" --disable-warning=ExperimentalWarning "$TS_HOME/$a/bin/cli.ts" "$@"
}
old() { cli "$(of app)" "$(of node)" "$@"; }
link_to() { ln -sfn "$2" "$1.new" && mv -T "$1.new" "$1"; }
point() { link_to "$TS_HOME/node" "$2" && link_to "$TS_HOME/app" "$1" && { sync "$TS_HOME" || true; }; } # <app> <node>
# Everything that is said about a change that did not work ends with one of these. It is the only thing an owner may ever read of it, so it has to be so.
became() { # same | restored | kept | bare: writes it down, and says it. With no room to write it down, the backup simply stays.
  put "became=$1" 2>/dev/null || true
  case "$1" in
    same) BECAME="Nothing was done to your data." ;;
    restored) BECAME="Your data was put back from the backup made just before, $(of backup). What works by itself is off now, as after every restore$([ ! -f "$TS_HOME/$(of app)/src/agents.ts" ] || echo ', and your agents may only look'), until you switch it on again in Settings." ;;
    kept) BECAME="Somebody had used version $(of to_version) by then, so nothing was put back and what was written there stays. What it had no place for is only in the backup $(of backup), which is kept until your next update is over." ;;
    bare) BECAME="The backup from before is not there any more, so nothing was put back and your data stays as it is now. What version $(of to_version) had no place for is gone." ;;
  esac
}
finish_restore() { # <backup>: a restore of this very backup that was cut off is finished first, by running it again
  local cut
  cut="$(old restore-cut 2>/dev/null)" || return 0
  [ "$cut" = "$1" ] || { say "A restore was cut off. Finish it first: tensorsquare restore ${cut:-<the same backup file>}"; return 1; }
  old restore "$1" && RESTORED=yes
}
# For the owner's screen, when no installer is there to say it.
remember() { local b=(); [ "$(of kind)" != back ] || b=(--back); [ "${TS_IN_SWITCH:-}" = 1 ] || old update-said "$(of version)" "$(of to_version)" "$1" "${b[@]}" >/dev/null 2>&1 || true; }
# Since when which version was in use, the last one last. The installer keeps the last few of them, so there is more than one way back.
LIST="$TS_HOME/versions.list"
since() { local s; s="$(stat -c %W "$1" 2>/dev/null || echo 0)"; [[ "$s" =~ ^[1-9] ]] || s="$(stat -c %Z "$1" 2>/dev/null || date +%s)"; printf '%s' "$s"; } # <folder>: when it was made, in seconds
used_now() { # <releases/...> <runtime/...> [since, in seconds]
  { grep -v "^$1 " "$LIST" 2>/dev/null; printf '%s %s %s\n' "$1" "$2" "${3:-$(date +%s)}"; } | tail -n 12 > "$LIST.tmp" && mv "$LIST.tmp" "$LIST" || say "Which versions were in use could not be written down."
}

back() {
  local app node b rc=0 what=same RESTORED=no
  app="$(of app)"; node="$(of node)"; b="$(of backup)"
  [ -f "$TS_HOME/$app/src/main.ts" ] && [ -x "$TS_HOME/$node/bin/node" ] || { say "The version before ($app) is not here any more, so there is nothing to go back to."; return 1; }
  if [ "$(of undone)" = yes ]; then
    # The one before is the newer one here. It can read the data either way, but what the older one had no place for is only in the backup.
    [ "${b:--}" = - ] || finish_restore "$b" || return 1
    if ! old all-steps >/dev/null 2>&1; then
      if [ ! -f "$b" ]; then what=bare
      elif [ "$(of used)" = yes ]; then what=kept
      else
        say "Putting your data back as it was before the way back began."
        old restore "$b" || return 1
        RESTORED=yes
      fi
    fi
  elif [[ "$(of step)" =~ ^(starting|stuck)$ ]]; then
    [ "${b:--}" = - ] || finish_restore "$b" || return 1
    old can-read "$TS_HOME/$app" >/dev/null 2>&1 || rc=$?
    # 4: the new version has changed how the data is kept, and the one before cannot read it like that.
    if [ "$rc" = 4 ]; then
      if [ "$(of used)" = yes ] || [ ! -f "$b" ]; then
        put step=stuck || true
        BECAME="Version $(of to_version) does not run, and version $(of version) cannot read the data any more as version $(of to_version) keeps it. $([ "$(of used)" = yes ] && echo 'Something was written since' || echo 'The backup from before the update is not there any more'), so nothing was put back by itself. Everything you have is in $TS_DATA.$([ ! -f "$b" ] || printf ' %s' "How it was just before the update is in $b. To go back to that, without what was written since: tensorsquare restore $b")"
        say "$BECAME"
        return 1
      fi
      say "Version $(of to_version) had begun to change how your data is kept, and nobody has used it. Your data is put back as it was just before."
      old restore "$b" || return 1
      RESTORED=yes
    fi
  fi
  put step=back || true
  point "$app" "$node" || return 1
  [ "$RESTORED" = no ] || what=restored
  became "$what"
  say "$BECAME"
}

PINS="$TS_DATA/backups/.pinned"
pins_before() { # the backups that were kept when this change began, and no others: the journal does not always get to say which one was made for it
  if [ -z "$1" ]; then rm -f "$PINS"; else tr ',' '\n' <<< "$1" > "$PINS.tmp" && mv "$PINS.tmp" "$PINS"; fi
}
# The change is over: the version in place stays. The one before it stays too, so you can go back.
keep() {
  local step kind became pins; step="$(of step)" kind="$(of kind)" became="$(of became)" pins="$(of pins)"
  # With a full disk it may not have been written down that it went back. What is in place says it as well.
  [ "$step" != starting ] || { [ "$(readlink "$TS_HOME/app")" = "$(of to_app)" ] && [ "$(readlink "$TS_HOME/node")" = "$(of to_node)" ]; } || step=back
  if [ "$step" = starting ] && [ "$(of app)" != "$(of to_app)" ]; then
    grep -q "^$(of app) " "$LIST" 2>/dev/null || used_now "$(of app)" "$(of node)" "$(since "$TS_HOME/$(of app)")"
    used_now "$(of to_app)" "$(of to_node)"
    printf 'app=%s\nnode=%s\n' "$(of app)" "$(of node)" > "$TS_HOME/previous.release.tmp" && mv "$TS_HOME/previous.release.tmp" "$TS_HOME/previous.release" \
      || say "Which version was there before could not be written down, so 'tensorsquare go-back' does not know it."
  fi
  rm -f "$J" "$J.tmp"
  # After an update that went well every backup is cleared away in its turn again. Until then two kinds stay: the one from before going back, because something may be in it that is nowhere else now,
  # and one whose change did not work and whose contents were not put back. A change that left nothing behind lets go of its own.
  if [ "$step" = starting ]; then [ "$kind" = back ] || rm -f "$PINS"
  elif [ "$step" != back ] || [ "$became" = same ] || [ "$became" = restored ]; then pins_before "$pins"; fi
}

before() {
  local to tries
  to="$(of to_version)"
  case "$(of step)" in
    starting)
      tries="$(of tries)"; tries=$((${tries:-0} + 1))
      # It may only have been switched off while it started. It gets two tries, and then the one before comes back.
      if [ "$tries" -le 2 ] && [ ! -f "$TS_DATA/.restore/journal.json" ] && put "tries=$tries" && point "$(of to_app)" "$(of to_node)"; then
        say "The change to version $to was cut off. Starting it, to see whether it answers."
      elif back; then
        say "Version $to did not answer, so version $(of version) is back in place."
        remember "It was cut off while it started, and did not answer after that. $BECAME"
      else
        point "$(of to_app)" "$(of to_node)" || true
        remember "${BECAME:-It does not run, and the version before could not be put in its place. Everything you have is in $TS_DATA. See: tensorsquare doctor}"
      fi ;;
    back) point "$(of app)" "$(of node)" ;;
    # You may have put the backup back yourself meanwhile. Then the version before can go on.
    stuck) if old can-read "$TS_HOME/$(of app)" >/dev/null 2>&1; then back; fi ;;
    *) # The new version never ran, so there is nothing to look at: the one before goes on.
      if back; then
        say "The change to version $to was cut off before that version ran, and undone."
        remember "It was cut off before it ran, and undone. $BECAME"
        keep
      fi ;;
  esac
  return 0
}

after() {
  local step a n v i
  step="$(of step)"
  case "$step" in
    starting) a="$(of to_app)"; n="$(of to_node)"; v="$(of to_version)" ;;
    back) a="$(of app)"; n="$(of node)"; v="$(of version)" ;;
    *) return 0 ;;
  esac
  for ((i = 0; i < 60; i++)); do
    # The service manager says who was started. When that one is gone already, there is nothing to wait for.
    [ -z "${MAINPID:-}" ] || kill -0 "$MAINPID" 2>/dev/null || break
    if cli "$a" "$n" ready "$v" "$TS_PORT" >/dev/null 2>&1; then
      # Whoever led the way back died before it could write that it went well. Without this the screen would say for a while that it is still under way.
      [ "$step $(of kind)" != "starting back" ] || old update-said "$(of to_version)" "$(of version)" 'You went back from it.' >/dev/null 2>&1 || true
      keep; say "Version $v answers. It stays."; return 0
    fi
    sleep 1
  done
  say "Version $v does not answer."
  # The version before is the last one there is, so it is left running. Only the new one makes room.
  [ "$step" = back ]
}

case "${1:-}" in
  before|after|back|keep) "$1" ;;
  put) shift; put "$@" ;;
  *) echo "recover.sh before|after|back|keep|put" >&2; exit 2 ;;
esac
