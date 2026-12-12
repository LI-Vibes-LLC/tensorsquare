#!/bin/sh
# The one way to build the image (I1; consult 2 J1, J2): from one commit's tracked files (git archive), never a working
# tree. The commit rides in the build folder itself, as RELEASE (the commit, then the image's name), never as an
# argument; the image's /app/RELEASE is that file. One tag per build, by commit; nothing is tagged :latest.
#   sh deploy/container/build.sh <full commit>                  localhost/tensorsquare:<commit> (podman, or ENGINE=docker)
#   sh deploy/container/build.sh --drill <full commit>          the drill's own image, localhost/tensorsquare-drill:<commit>
#   sh deploy/container/build.sh --export <full commit> <dir>   the same files and RELEASE in a new folder, for a host
#                                                               that builds a folder
#   sh deploy/container/build.sh --check <full commit> <dir>    the folder holds exactly the commit's tree (RELEASE
#                                                               aside), checked as an export is; nothing is written
# Nothing else is taken: no build arguments, no other tags.
set -eu
no() { echo "build: $*" >&2; exit 1; }
# QC-j1-r3-23: the commit's own objects, never a local replacement of them (refs/replace).
# QC-j1-r10-9: every GIT_* setting from the caller dropped (GIT_CONFIG_COUNT and its keys too: core.fileMode=false would
# hide a lost executable bit), then only the one this script sets.
for v in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS
# QC-j1-r9-27: git is the clone's own (no inherited variable points it elsewhere), run at the top of the clone.
top=$(git rev-parse --show-toplevel 2>/dev/null) || no "run build.sh at the top of the release's clone"
[ "$(cd "$top" && pwd -P)" = "$(pwd -P)" ] || no "run build.sh at the top of the release's clone ($top), not from $(pwd -P)"
[ -z "$(git for-each-ref refs/replace)" ] || no "this clone holds replaced objects (refs/replace): use a fresh clone"
mode=build
case "${1:-}" in --export) mode=export; shift ;; --drill) mode=drill; shift ;; --check) mode=check; shift ;; esac
commit=${1:-}
case "$commit" in *[!0-9a-f]* | '') no "give the full commit id (40 characters)" ;; esac
[ "${#commit}" = 40 ] || no "give the full commit id (40 characters)"
[ "$(git cat-file -t "$commit" 2>/dev/null)" = commit ] || no "$commit is not a commit in this clone (a tag's own id is not one)"
shift
case "$mode" in
  export) [ $# = 1 ] || no "usage: build.sh --export <commit> <new folder>" ;;
  check) [ $# = 1 ] && [ -d "$1" ] && [ ! -L "$1" ] || no "usage: build.sh --check <commit> <folder>" ;;
  *) [ $# = 0 ] || no "nothing is taken after the commit" ;;
esac
name=localhost/tensorsquare
[ "$mode" != drill ] || name=localhost/tensorsquare-drill
image=$name:$commit
if [ "$mode" = export ]; then
  dest=$1
  [ ! -e "$dest" ] && [ -d "$(dirname "$dest")" ] || no "give a new folder whose parent exists: $dest"
fi
tmp=$(mktemp -d)
made_dest= done_dest=
trap 'rm -rf "$tmp"; if [ -n "$made_dest" ] && [ -z "$done_dest" ]; then rm -rf "$dest"; fi' EXIT
git archive --format=tar -o "$tmp/src.tar" "$commit"
src=$tmp/src
mkdir "$src"
tar -x -f "$tmp/src.tar" -C "$src" || no "couldn't unpack the commit's archive: nothing built"

# QC-j1-r4-29: the folder holds exactly the commit's tree, byte for byte. git archive also follows attributes kept
# outside the commit (info/attributes: export-ignore, export-subst) and the clone's settings (filters, line-end
# conversion); whatever they changed is refused here, before anything is built or exported. Paths, each file's raw
# bytes (hashed as the blob it must be), its executable bit, and each link's target.
# QC-j1-r5-14 = o9: the executable bits and the links are read from the archive's own listing (tar -tv), never from
# the folder: a Windows checkout under Git Bash guesses a file's executable bit from its first bytes.
tab=$(printf '\t')
git -c core.quotePath=false ls-tree -r --full-tree "$commit" | awk -F'\t' '{ split($1, a, " "); if (a[2] != "commit") print a[1] "\t" a[3] "\t" $2 }' > "$tmp/want"
cut -f3 "$tmp/want" | LC_ALL=C sort > "$tmp/want-paths"
# The commit's directories too: every parent of a path it holds.
awk -F/ '{ p = ""; for (i = 1; i < NF; i++) { p = (p == "" ? $i : p "/" $i); print p } }' "$tmp/want-paths" | LC_ALL=C sort -u > "$tmp/want-dirs"
if LC_ALL=C grep -v '^[A-Za-z0-9._@+/,=~-]*$' "$tmp/want-paths" > "$tmp/odd"; then no "the commit holds a path this build can't check from its listing ($(head -n 1 "$tmp/odd")): nothing built"; fi
if awk -F'\t' '$1 != "100644" && $1 != "100755" && $1 != "120000" { bad = 1 } END { exit !bad }' "$tmp/want"; then no "the commit holds a mode this build doesn't take: nothing built"; fi
awk -F'\t' '$1 != "120000" { print $3 }' "$tmp/want" > "$tmp/reg-paths"
awk -F'\t' '$1 != "120000" { print $2 }' "$tmp/want" > "$tmp/reg-want"
while IFS="$tab" read -r fmode oid p; do
  case "$fmode" in
    100755) printf 'x\t%s\t\n' "$p" ;;
    100644) printf -- '-\t%s\t\n' "$p" ;;
    120000) printf 'l\t%s\t%s\n' "$p" "$(git cat-file -p "$oid")" ;;
  esac
done < "$tmp/want" | LC_ALL=C sort > "$tmp/want-modes"
listing() { # listing <archive> <out>: "<x|-|l> <path> <link target>" for each file and link, from tar's own listing
  tar -tvf "$1" > "$tmp/listing" || no "couldn't list $1: nothing built"
  awk '
    { t = substr($1, 1, 1) }
    t == "d" { next }
    t != "l" && t != "-" { bad = 1; next }
    t == "l" { i = index($0, " -> "); if (!i) { bad = 1; next } n = split(substr($0, 1, i - 1), f, " "); p = f[n]; tgt = substr($0, i + 4) }
    t == "-" { p = $NF; tgt = "" }
    { sub(/^\.\//, "", p); print (t == "l" ? "l" : (substr($1, 4, 1) == "x" ? "x" : "-")) "\t" p "\t" tgt }
    END { exit bad }
  ' "$tmp/listing" > "$2" || no "the archive holds an entry this build doesn't take: nothing built"
}
check_tree() { # check_tree <folder> <its archive>: the commit's tree exactly; RELEASE and DRILL aside
  (cd "$1" && find . \( -type f -o -type l \) -print | sed 's#^\./##' | LC_ALL=C grep -vxE 'RELEASE|DRILL' | LC_ALL=C sort) > "$tmp/have-paths"
  cmp -s "$tmp/want-paths" "$tmp/have-paths" || no "git archive wrote other files than the commit holds (an attribute or a setting outside the commit): nothing built"
  (cd "$1" && find . -mindepth 1 -type d -print | sed 's#^\./##' | LC_ALL=C sort) > "$tmp/have-dirs"
  cmp -s "$tmp/want-dirs" "$tmp/have-dirs" || no "the folder holds other directories than the commit's ($(diff "$tmp/want-dirs" "$tmp/have-dirs" | sed -n '2p')): nothing built"
  (cd "$1" && git hash-object --no-filters --stdin-paths < "$tmp/reg-paths") > "$tmp/reg-have"
  cmp -s "$tmp/reg-want" "$tmp/reg-have" || no "git archive wrote other bytes than the commit holds (an attribute or a setting outside the commit): nothing built"
  listing "$2" "$tmp/have-modes.all"
  LC_ALL=C grep -vE "^[x-]${tab}(RELEASE|DRILL)${tab}" "$tmp/have-modes.all" | LC_ALL=C sort > "$tmp/have-modes"
  cmp -s "$tmp/want-modes" "$tmp/have-modes" || no "the archive's executable bits or links aren't the commit's ($(diff "$tmp/want-modes" "$tmp/have-modes" | sed -n '2p')): nothing built"
}
check_tree "$src" "$tmp/src.tar"
if [ "$mode" = check ]; then
  # QC-j1-r10-7: the export's own RELEASE (the commit, then the image's name) and no DRILL marker.
  { [ ! -e "$1/DRILL" ] && [ ! -L "$1/DRILL" ]; } || no "$1 holds a DRILL marker, which an export never has: nothing checked"
  printf '%s\n%s\n' "$commit" "$image" > "$tmp/release.want"
  { [ -f "$1/RELEASE" ] && [ ! -L "$1/RELEASE" ] && cmp -s "$tmp/release.want" "$1/RELEASE"; } || no "$1/RELEASE isn't the export's (the commit, then the image's name): nothing checked"
  # QC-j1-r9-18: a folder made from an export and handed on (the systemd trial's copy, once root's) is the commit's tree
  # where it now is: the same paths, bytes, executable bits and links, from its own listing.
  tar -C "$1" -cf "$tmp/dir.tar" . || no "couldn't list $1: nothing checked"
  check_tree "$1" "$tmp/dir.tar"
  echo "build: $1 holds exactly the files of $commit"
  exit 0
fi

printf '%s\n%s\n' "$commit" "$image" > "$src/RELEASE"
[ "$mode" != drill ] || : > "$src/DRILL"
if [ "$mode" = export ]; then
  # QC-j1-r5-16: the folder handed over is the one checked: the commit's own archive with RELEASE added (the bits stay
  # the archive's, never the folder's), unpacked with each step's status, then checked again where it lands; a failure
  # leaves no folder.
  cp "$tmp/src.tar" "$tmp/out.tar" && (cd "$src" && tar -rf "$tmp/out.tar" RELEASE) || no "couldn't pack the checked folder: nothing exported"
  mkdir "$dest" || no "couldn't make $dest"
  made_dest=1
  tar -xf "$tmp/out.tar" -C "$dest" || no "couldn't unpack into $dest: nothing exported"
  check_tree "$dest" "$tmp/out.tar"
  cmp -s "$src/RELEASE" "$dest/RELEASE" || no "RELEASE didn't arrive in $dest: nothing exported"
  done_dest=1
  echo "build: the files of $commit, and RELEASE, are in $dest"
  exit 0
fi
engine=${ENGINE:-podman}
fmt=
# QC-j1-r7-32: Podman by its name (a path to it too): the docker format keeps the Dockerfile's HEALTHCHECK.
case "$(basename "${engine%% *}")" in podman*) fmt="--format docker" ;; esac
# ENGINE may carry its own options (podman --cgroup-manager=...): split on purpose.
# shellcheck disable=SC2086
$engine build $fmt -t "$image" "$src"
# shellcheck disable=SC2086
id=$($engine image inspect --format '{{.Id}}' "$image") || no "the engine can't show the image it just built: $image"
echo "build: $image ($id)"
