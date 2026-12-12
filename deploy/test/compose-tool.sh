#!/usr/bin/env bash
# The Compose trial's tool, podman-compose from Ubuntu's archive (with its one missing dependency, python3-dotenv), put
# on the host and taken off it by this script only (T3, QC-j1-r3-21; round j1-r4: QC-j1-r4-22, -23). As root.
#   bash deploy/test/compose-tool.sh install <record>   refuses if either package is on the host in any state (installed,
#                                                       or left part way by an interrupted apt), if dpkg can't say, or
#                                                       if apt's simulation would install or upgrade anything else;
#                                                       downloads the two into the record's own folder (<record>.d),
#                                                       checks the files, writes the record, and only then installs
#                                                       them by dpkg -i of exactly those, which refuses a missing
#                                                       dependency rather than bring anything else (QC-j1-r9-25,
#                                                       QC-j1-r10-19); remove undoes even an interrupted dpkg
#   bash deploy/test/compose-tool.sh remove <record>    removes only the packages the record names, in any state dpkg
#                                                       has them, and only when apt's own simulation of the removal
#                                                       removes nothing else; then by dpkg -r of exactly those, which
#                                                       refuses while anything depends on them (QC-j1-r8-21, -27); the
#                                                       record goes only once both are gone
# Every query runs in the C locale and its exit status is checked: a query that fails changes nothing.
# Frozen with the trials after round j1-r11 (the owner's coordinator): findings go to the owner-approved trial run.
# TOOL_DPKG_QUERY, TOOL_APT_GET, TOOL_DPKG: stand-ins for the test.
set -euo pipefail
export LC_ALL=C
no() { echo "compose-tool: $*" >&2; exit 1; }
# QC-j1-r7-18: every action line of apt's simulation, never only the verbs expected: allowed <verbs> <packages> <
# simulation; any other action, or one naming another package, refuses. QC-j1-r8-21, -27: a line is an action by its first
# word (Inst, Conf, Remv, Purg), whatever follows it; such a line with no package refuses too.
actions_only() { # actions_only "<verb>..." "<package>..." <what>
  local verb pkg rest
  while read -r verb pkg rest; do
    case "$verb" in Inst | Conf | Remv | Purg) ;; *) continue ;; esac
    [ -n "$pkg" ] || no "$3: apt's simulation has a $verb line naming no package: nothing changed"
    case " $1 " in *" $verb "*) ;; *) no "$3: apt would also $verb $pkg: nothing changed" ;; esac
    case " $2 " in *" $pkg "*) ;; *) no "$3: apt would also $verb $pkg, which isn't one of ${2}: nothing changed" ;; esac
  done
}
PKGS=(podman-compose python3-dotenv)
DQ=${TOOL_DPKG_QUERY:-dpkg-query}
APT=${TOOL_APT_GET:-apt-get}
DPKG=${TOOL_DPKG:-dpkg}
state() { # state <package>: absent, installed or partial (any other dpkg state); a query that fails stops the script
  local s rc=0
  s=$($DQ -W -f='${Status}' "$1" 2> /dev/null) || rc=$?
  case $rc in
    0) ;;
    1) echo absent; return 0 ;;
    *) no "couldn't ask dpkg about $1 (exit $rc): nothing changed" ;;
  esac
  case "$s" in
    "install ok installed") echo installed ;;
    *" not-installed" | *" config-files") echo absent ;;
    *) echo partial ;;
  esac
}
case "${1:-}" in
install)
  rec=${2:?usage: install <record>}
  [ ! -e "$rec" ] || no "$rec exists: an earlier install isn't undone yet (remove first)"
  [ ! -e "$rec.d" ] || no "$rec.d exists: an earlier install's download is there (remove clears it)"
  for p in "${PKGS[@]}"; do
    st=$(state "$p")
    [ "$st" = absent ] || no "$p is already on this host ($st): nothing changed"
  done
  # QC-j1-r5-30: apt's own simulation of exactly this install, before the record: it may install the two and nothing
  # else (no other dependency, no upgrade, no recommended extra), or nothing changes.
  sim=$($APT -s install --no-install-recommends "${PKGS[@]}") || no "apt couldn't simulate the install: nothing changed"
  # QC-j1-r6-15 = o6, QC-j1-r10-o5: and it may remove nothing (a conflict apt would settle by removing a host package).
  actions_only "Inst Conf" "${PKGS[*]}" "installing ${PKGS[*]}" <<< "$sim"
  # QC-j1-r9-25: apt's solver runs again at an install, so a dependency removed since the simulation would come back
  # unrecorded. The two are downloaded and installed by dpkg -i of exactly those: dpkg installs nothing else and refuses
  # what a missing dependency leaves unconfigured. QC-j1-r10-19, -16: the download goes in the record's own folder
  # (<record>.d, which remove clears too), and the record is written only once the files are checked, right before
  # dpkg: a download that fails leaves no record, so remove never takes off a package this script didn't install.
  dl=$rec.d
  mkdir -m 0700 "$dl" || no "couldn't make $dl: nothing installed"
  # QC-j1-r11-17: marked as this tool's at once (the record it serves), so remove clears only a folder it made.
  printf '%s\n' "$rec" > "$dl/.made-by" || { rmdir "$dl"; no "couldn't mark $dl: nothing installed"; }
  fail() { rm -rf "$dl"; no "$1: nothing installed, no record"; }
  ( cd "$dl" && $APT download "${PKGS[@]}" ) || fail "apt couldn't download ${PKGS[*]}"
  debs=()
  for p in "${PKGS[@]}"; do
    f=("$dl/${p}"_*.deb)
    [ "${#f[@]}" = 1 ] && [ -f "${f[0]}" ] || fail "apt's download of $p isn't one package file"
    debs+=("${f[0]}")
  done
  [ "$(find "$dl" -mindepth 1 ! -name .made-by | wc -l | tr -d ' ')" = "${#PKGS[@]}" ] || fail "apt downloaded more than ${PKGS[*]}"
  # QC-j1-r11-25: absence checked again right before dpkg, so the record names only packages this run installs: one
  # another job put on the host meanwhile is kept, and said.
  for p in "${PKGS[@]}"; do
    st=$(state "$p")
    [ "$st" = absent ] || fail "$p came onto this host since the check ($st; it is kept)"
  done
  printf '%s\n' "${PKGS[@]}" > "$rec"
  refused=
  $DPKG -i "${debs[@]}" || refused=1
  rm -rf "$dl"
  for p in "${PKGS[@]}"; do
    st=$(state "$p")
    [ "$st" = installed ] || no "$p didn't install ($st${refused:+; dpkg refused, its message is above}; the record stays for remove)"
  done
  [ -z "$refused" ] || no "dpkg refused (its message is above): the record stays for remove"
  echo "installed: ${PKGS[*]} (record $rec)"
  ;;
remove)
  rec=${2:?usage: remove <record>}
  # QC-j1-r10-16, QC-j1-r11-17: an install's download folder goes whatever else happens, but only one this tool marked
  # for this record (the packages' files, nothing installed); any other is kept, and said.
  if [ -e "$rec.d" ]; then
    mark=; [ -d "$rec.d" ] && [ ! -L "$rec.d" ] && { IFS= read -r mark < "$rec.d/.made-by"; } 2> /dev/null || mark=
    if [ "$mark" = "$rec" ]; then
      rm -rf "$rec.d" || no "couldn't remove $rec.d"
    else
      echo "compose-tool: $rec.d isn't this tool's (no mark naming $rec): kept" >&2
    fi
  fi
  [ -f "$rec" ] || no "no record at $rec: nothing removed"
  mapfile -t want < "$rec"
  for p in "${want[@]}"; do
    case " ${PKGS[*]} " in *" $p "*) ;; *) no "the record names a package this script never installs ($p): nothing removed" ;; esac
  done
  gone=() say_kept=
  for p in "${want[@]}"; do
    st=$(state "$p")
    if [ "$st" != absent ]; then gone+=("$p"); fi
  done
  if [ "${#gone[@]}" -gt 0 ]; then
    # apt's own simulation of exactly this removal: every package it would remove must be one the record names.
    sim=$($APT -s remove "${gone[@]}") || no "apt couldn't simulate the removal: nothing removed"
    actions_only "Remv Purg" "${want[*]}" "removing ${gone[*]}" <<< "$sim"
    # QC-j1-r8-21, -27: dpkg's own removal of exactly these: it refuses while anything depends on them (a dependent added
    # after the simulation included), and removes nothing else.
    $DPKG -r "${gone[@]}" || say_kept=1
  fi
  for p in "${want[@]}"; do
    st=$(state "$p")
    # QC-j1-r9-o5: dpkg's own message says why (a dependent, or its lock held by another job).
    [ "$st" = absent ] || no "$p is still on this host ($st${say_kept:+; dpkg refused, its message is above}): the record stays, run remove again"
  done
  rm -f "$rec"
  # QC-j1-r10-18: dpkg's failure is the run's, even when both are gone (a trigger of another package, say).
  [ -z "$say_kept" ] || no "removed ${gone[*]}, but dpkg refused something (its message is above)"
  echo "removed: ${gone[*]:-nothing (none was on the host)}"
  ;;
*) no "usage: compose-tool.sh install <record> | remove <record>" ;;
esac
