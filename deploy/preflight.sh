#!/bin/sh
# The release check every run sheet starts with (I2: one release identity). The release is named once, in a
# release.env kept outside the tree (RELEASE_COMMIT=<full commit>; the image, localhost/tensorsquare:<commit>, follows).
#   sh deploy/preflight.sh <release.env>              this checkout is that commit, with nothing else in it
#   <ssh or exec> tensorsquare version | sh deploy/preflight.sh <release.env> --running
#                                                     a running Square was built from that commit
# Nothing here writes. Exit 0 only on a match.
set -u
no() { echo "preflight: $*" >&2; exit 1; }
[ $# -ge 1 ] && [ $# -le 2 ] || no "usage: preflight.sh <release.env> [--running]"
[ -f "$1" ] || no "no release file at $1"
rel=$(tr -d '\r' < "$1")
[ "$(printf '%s\n' "$rel" | grep -c '^RELEASE_COMMIT=')" -le 1 ] || no "$1 names more than one RELEASE_COMMIT"
commit=$(printf '%s\n' "$rel" | sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p')
[ -n "$commit" ] || no "$1 names no RELEASE_COMMIT (a full 40-character commit id)"
if [ "${2:-}" = --running ]; then
  got=$(tr -d '\r' | sed -n 's/^commit \([0-9a-f]\{40\}\)$/\1/p')
  [ "$got" = "$commit" ] || no "the running Square (${got:-no commit reported}) is not the release $commit"
  echo "preflight: the running Square is the release $commit"
  exit 0
fi
[ -z "${2:-}" ] || no "usage: preflight.sh <release.env> [--running]"
# QC-j1-r9-27: git is the checkout's own: no inherited variable points it at another repository, index or object
# store, and the checkout is the one this runs at the top of.
# QC-j1-r10-9: every GIT_* setting from the caller dropped (GIT_CONFIG_COUNT and its keys too: core.fileMode=false would
# hide a lost executable bit), then only the one this script sets.
for v in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
top=$(git rev-parse --show-toplevel 2>/dev/null) || no "not in a git checkout"
[ "$(cd "$top" && pwd -P)" = "$(pwd -P)" ] || no "run this from the top of the release's checkout ($top), not from $(pwd -P)"
# QC-j1-r3-23: git reads the commit's own objects; a local replacement (refs/replace) would show another tree under it.
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS
replaced=$(git for-each-ref refs/replace 2>/dev/null) || no "not in a git checkout"
[ -z "$replaced" ] || no "this clone holds replaced objects (refs/replace), so a commit could build another tree: use a fresh clone of the release"
head=$(git rev-parse HEAD 2>/dev/null) || no "not in a git checkout"
# QC-j1-r7-o2: a shallow clone lacks the history the deploy asks of it (which release is older): refused, with the way on.
[ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] || no "this clone is shallow (cloned with --depth): run git fetch --unshallow, or use a full clone of the release"
[ "$head" = "$commit" ] || no "this checkout ($head) is not the release $commit"
# QC-j1-r8-26: git status takes the index's word for files it marks: assume-unchanged (a lower-case tag in
# git ls-files -v) and skip-worktree (S) files are never compared, so a change to one would pass unseen. Refused.
flags=$(git ls-files -v 2>/dev/null) || no "git ls-files failed"
marked=$(printf '%s\n' "$flags" | grep -E '^([a-z]|S) ' | head -5)
[ -z "$marked" ] || no "this checkout tells git not to check some files for changes (a lower-case tag: assume-unchanged; S: skip-worktree), so a change to them would pass unseen: run git update-index --no-assume-unchanged <file> or git update-index --no-skip-worktree <file> for each, then run this again
$marked"
# QC-j1-r11-10: executable bits compared whatever the clone's own core.fileMode says.
state=$(git -c core.fileMode=true status --porcelain --ignored --untracked-files=all 2>/dev/null) || no "git status failed"
[ -z "$state" ] || no "this checkout holds changed, untracked or ignored files (a build would see them): use a fresh clone of the release
$(printf '%s\n' "$state" | head -5)"
echo "preflight: this checkout is the release $commit, with nothing else in it"
