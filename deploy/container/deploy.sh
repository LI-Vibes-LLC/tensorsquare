#!/bin/sh
# The one way to deploy (consult 2 J3; consult 3 J10-J16): each verb takes release.env first, runs the preflight in this
# clone of `stable` (which moves only after a release passes review), and stops at the first step that fails. The image
# is only ever localhost/tensorsquare:<the release's commit>, and its own RELEASE is read before any volume is mounted.
# The interface, frozen from the first release (J16):
#   sh deploy/container/deploy.sh vps <release.env> <settings file> [--first] [--move] [--points DIR]
#   sh deploy/container/deploy.sh compose <release.env> <settings file> [--first] [--move] [--points DIR]
#   sh deploy/container/deploy.sh fly <release.env> <app> [--region R] [--first] [--points DIR]
#   sh deploy/container/deploy.sh restore <release.env> <settings file> <point> [--points DIR]   (the key: pasted, unseen)
# J10: the Square's names are lines of its settings file: TS_VOLUME (required) and TS_CONTAINER (tensorsquare unless
#   set). The file is read once, into this run's own copy; so is the commit's own compose.yaml. Compose's project is the
#   container's name.
# J11, J12: the volume says which release last ran on it (/data/RELEASE, read with the new image, mounted read only: a
#   mark, no mark, or "couldn't read the volume", never folded together), and one table decides, before anything is
#   stopped, removed, made or started:
#     the volume absent: only with --first, and only where no container of that name exists (made, labelled as this
#       run's); present with --first: refused;
#     its release this one: started on it, replacing whatever holds the container's name;
#     its release an older one (an ancestor of this commit): an upgrade, only if the Square running on it takes the
#       pin and its copy checks; else refused;
#     its release a later one, or one this clone doesn't know: refused (a deploy never goes back on a volume: the way
#       back is the pin's copy restored with the release that made it, onto a new volume);
#     no release on it, or unreadable: refused.
#   A container of that name on another volume is replaced only with --move (its volume is kept, and named); --move
#   never goes with --first.
#   The plan is printed (`plan: ...`), then the image checks the new settings (its `settings` verb), the port is checked
#   (the one Compose publishes; free unless the Square being replaced holds it), then the pin.
# J13: only --first and restore make a volume, labelled tensorsquare.run=<this run>; each removes only its own, and only
#   while no Square has finished a first start on it (a --first run that fails takes back the volume it made while it
#   holds no record, and the container only when it is on that volume).
#   Absence is an empty result of a listing that succeeded; no error text is read.
# J14: a pin's copy goes into <points>/<container>/ (../points beside the clone unless --points): a temporary file there,
#   checked against the Square's own sha256, flushed, then linked to its name, never replacing another file.
# J15: on Fly, the app is found in a listing of your apps; the export's own fly.toml with --app and --primary-region (the
#   running Machine's region unless --region); no file of the owner's is read.
# J8: success is healthy at /healthz on the published port (on Fly, the app's address), the same container (Machine)
#   still running, never restarted, on the settings file's volume, the release, and still the same after.
# deploy.sh runs on the engine's own machine (vps, compose, restore): it checks the port and the Square's health on this
# machine, so an engine reached elsewhere is refused before anything is read: the engine is asked (Podman's
# ServiceIsRemote, Docker's current context's endpoint), and CONTAINER_HOST, CONTAINER_CONNECTION, a DOCKER_HOST other
# than a local socket, a DOCKER_CONTEXT other than default, and ENGINE options other than --cgroup-manager and
# --events-backend are refused before it is asked.
# ENGINE runs the image (podman, the default, or docker); FLY is Fly's CLI; CURL asks the published port; DEPLOY_LOCKS
# is where the per-engine locks live.
set -eu
no() { echo "deploy: $*" >&2; exit 1; }
say() { echo "deploy: $*" >&2; }
usage="usage: deploy.sh vps|compose|fly|restore <release.env> ... (the header of deploy/container/deploy.sh)"
verb=${1:-}
[ -n "$verb" ] && [ $# -ge 2 ] && [ -f "$2" ] || no "$usage"
here=$(cd "$(dirname "$0")/../.." && pwd -P)
# QC-j1-r3-23: the commit's own objects, never a local replacement of them.
# QC-j1-r10-9: every GIT_* setting from the caller dropped (GIT_CONFIG_COUNT and its keys too: core.fileMode=false would
# hide a lost executable bit), then only the one this script sets.
for v in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS
tmp=$(mktemp -d)
keydir=
lockd=
lockd2=
lockd3=
echo_off=
made_vol=
ok=
done_up() {
  set +e
  if [ -n "$echo_off" ]; then stty echo 2> /dev/null; fi
  if [ -n "$made_vol" ] && [ -z "$ok" ]; then if [ "$verb" = restore ]; then undo_restore; else undo_first; fi; fi
  rm -rf "$tmp" ${keydir:+"$keydir"} ${lockd:+"$lockd"} ${lockd2:+"$lockd2"} ${lockd3:+"$lockd3"}
}
trap done_up EXIT
trap 'exit 130' INT TERM HUP
# QC-j1-r3-22: release.env is read once; the preflight checks this copy and everything after uses it.
tr -d '\r' < "$2" > "$tmp/release.env"
rel=$tmp/release.env
shift 2
cd "$here"
sh deploy/preflight.sh "$rel" >&2
commit=$(sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p' "$rel")
image=localhost/tensorsquare:$commit
engine=${ENGINE:-podman}
fly=${FLY:-fly}
curl=${CURL:-curl}
tries=${DEPLOY_TRIES:-60}
token=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
# QC-j1-r13-17: the run's token is 12 hex characters, or nothing is done (an empty one could equal a label read as empty).
case "$token" in *[!0-9a-f]*) token= ;; esac
[ "${#token}" = 12 ] || no "couldn't make this run's token: nothing changed"
# o5: one capability per --cap-add (Docker refuses a comma-joined list).
caps="--cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID --cap-add SETGID --cap-add KILL --security-opt no-new-privileges"
# J11, QC-j1-r5-o2, QC-j1-r6-1 = o5, -2, QC-j1-r7-5: what the volume holds, as the release's own image says (its
# `volume-state` verb, the volume mounted read only, no product code run on it): the mark (0, `mark <commit>`); a mark
# that isn't a plain file (4); no mark and empty by the supervisor's own definition (3: nothing but keys and empty
# folders); no mark and anything else (5); couldn't read (9, or the engine's own failure). `volume-state record`: the
# first start's record there (5) or not (3).
state_of() { $engine run --rm -v "$vol:/data:ro" "$image" volume-state "$@"; }

# ---- the inputs, read once ----
first= move= points= region=
args() { # the flags after a verb's own arguments
  while [ $# -gt 0 ]; do
    case "$1" in
      --first) [ "$verb" != restore ] || no "$usage"; first=1; shift ;;
      --move) [ "$verb" = vps ] || [ "$verb" = compose ] || no "$usage"; move=1; shift ;;
      --region) [ $# -ge 2 ] && [ "$verb" = fly ] || no "$usage"; region=$2; shift 2 ;;
      --points) [ $# -ge 2 ] || no "$usage"; points=$2; shift 2 ;;
      *) no "$usage" ;;
    esac
  done
}
first_alone() { # the owner's decision (round j1-r6): a first deploy starts a new Square only where no container of the name is
  [ -z "$move" ] || no "--move doesn't go with --first: a first deploy starts a new Square only where no container named $name exists. Nothing changed: see docs/container.md (Starting over)"
  [ "$ctr" = absent ] || no "--first, but a container named $name is here (on ${ctr_vol:-no volume}): a first deploy starts a new Square only where no container of that name exists. Nothing changed: see docs/container.md (Starting over), or name another TS_CONTAINER"
}
local_engine() { # minor 8 (round j1-r6), QC-j1-r7-2 = o1, -3: the engine on this machine, where the port and the health
  # are checked. The engine is asked itself (its configuration can point it elsewhere with no variable set); the
  # variables and options that would send it elsewhere are refused first; a refusal names the variable, never its value.
  e1=${engine%% *}
  for o in ${engine#"$e1"}; do
    # QC-j1-r8-6 = o5: the option's name only (its value can be a URL with a password in it).
    # QC-j1-r9-8 = o4: a long option up to its '=', a short one as its two characters, nothing else of it.
    case "$o" in --*) on=${o%%=*} ;; -?*) on=$(printf '%.2s' "$o") ;; *) on="a word that isn't an option" ;; esac
    case "$o" in --cgroup-manager=* | --events-backend=*) ;; *) no "ENGINE carries an option this script doesn't take ($on): only --cgroup-manager=... and --events-backend=... (deploy.sh runs on the engine's own machine). Nothing changed" ;; esac
  done
  [ -z "${CONTAINER_HOST:-}" ] || no "CONTAINER_HOST points the engine at another machine: deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, without CONTAINER_HOST. Nothing changed"
  case "${DOCKER_HOST:-}" in '' | unix://*) ;; *) no "DOCKER_HOST points the engine at another machine: deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, without DOCKER_HOST. Nothing changed" ;; esac
  [ -z "${CONTAINER_CONNECTION:-}" ] || no "CONTAINER_CONNECTION names a Podman connection: deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, without CONTAINER_CONNECTION. Nothing changed"
  case "${DOCKER_CONTEXT:-default}" in default) ;; *) no "DOCKER_CONTEXT names a Docker context other than default, and deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, with the default context. Nothing changed" ;; esac
}
engine_here() { # QC-j1-r7-2 = o1: then the engine itself, before its first look at anything
  case "$(basename "$e1")" in
    docker*)
      ep=$($engine context inspect --format '{{.Endpoints.docker.Host}}' 2> /dev/null) || no "couldn't ask Docker which daemon it reaches: nothing changed"
      case "$ep" in unix://*) ;; *) no "Docker's current context reaches a daemon that isn't on this machine: deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there (docker context use default). Nothing changed" ;; esac
      # QC-j1-r8-7: a socket can be forwarded from another machine, or handed to a container: the daemon's own host name.
      dn=$($engine info --format '{{.Name}}' 2> /dev/null) || no "couldn't ask Docker which host its daemon runs on: nothing changed"
      [ "$dn" = "$(uname -n)" ] || no "Docker's daemon says it runs on another host than this one (docker info: its Name): deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there. Nothing changed" ;;
    *)
      rem=$($engine info --format '{{.Host.ServiceIsRemote}}' 2> /dev/null) || no "couldn't ask Podman whether its engine is on this machine: nothing changed"
      [ "$rem" = false ] || no "Podman is set to reach an engine on another machine (its remote setting or connection): deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there, without the remote setting. Nothing changed"
      # QC-j1-r8-7: and the engine's own host name is this machine's.
      hn=$($engine info --format '{{.Host.Hostname}}' 2> /dev/null) || no "couldn't ask Podman which host its engine runs on: nothing changed"
      [ "$hn" = "$(uname -n)" ] || no "Podman says its engine runs on another host than this one (podman info: Host.Hostname): deploy.sh runs on the engine's own machine, where it can check the port and the Square's health. Run it there. Nothing changed" ;;
  esac
}
way_back() { # QC-j1-r7-15 = o3: the way back, as each verb has it
  if [ "$verb" = fly ]; then
    echo "To go back on Fly (no rollback in place there): restore the pin's copy ($sq_points/) with the release that made it onto a fresh Square on a machine of your own (docs/container.md, Rolling back an upgrade, the Fly column)"
  elif [ "$ctr" != absent ]; then
    echo "To go back, restore the pin's copy (../points/<container>/) with the release that made it, onto a new volume, then deploy that release with --move (docs/container.md, Rolling back an upgrade, step 4; the copies of this Square: $sq_points/; the new volume: a new TS_VOLUME)"
  else
    # QC-j1-r8-10: --move only when a container of this name is here (as the restore's last line says it).
    echo "To go back, restore the pin's copy (../points/<container>/) with the release that made it, onto a new volume, then deploy that release without --move (no container named $name is here) (docs/container.md, Rolling back an upgrade, step 4; the copies of this Square: $sq_points/; the new volume: a new TS_VOLUME)"
  fi
}
older_than() { # older_than <mark>: 0 when <mark> is an ancestor of this release in this clone's history; refuses
  # otherwise, before any pin or stop (QC-j1-r6-o2: a deploy never goes back on a volume)
  git cat-file -e "$1^{commit}" 2> /dev/null || no "$2 last ran the release $1, which this clone doesn't know: nothing changed (git fetch brings it if it is a later release of stable). $(way_back)"
  set +e
  git merge-base --is-ancestor "$1" "$commit"
  anc=$?
  set -e
  case $anc in
    0) return 0 ;;
    1) no "$2 last ran the release $1, which is not older than this one ($commit): a deploy never goes back on a volume. Nothing changed. $(way_back)" ;;
    *) no "couldn't compare the release $1 with this one: nothing changed" ;;
  esac
}
a_name() { case "$1" in [a-z0-9]*) case "$1" in *[!a-z0-9_.-]*) return 1 ;; esac ;; *) return 1 ;; esac; }
settings_in() { # J10: the settings file, copied once; its two names
  [ -f "$1" ] || no "no settings file at $1"
  tr -d '\r' < "$1" > "$tmp/settings.env"
  sf=$tmp/settings.env
  vol=$(sed -n 's/^TS_VOLUME=//p' "$sf" | tail -n 1)
  name=$(sed -n 's/^TS_CONTAINER=//p' "$sf" | tail -n 1)
  name=${name:-tensorsquare}
  [ -n "$vol" ] || no "$1 names no TS_VOLUME: the volume this Square's data lives on is a line of its settings file (TS_VOLUME=tensorsquare-data for a first deploy, say)"
  a_name "$vol" || no "TS_VOLUME isn't a volume's name (lower-case letters, digits, . _ -)"
  a_name "$name" || no "TS_CONTAINER isn't a container's name (lower-case letters, digits, . _ -)"
  # QC-j1-r5-19 = o4: Compose's project is the container's name, and a project name takes no dot.
  if [ "$verb" = compose ]; then case "$name" in *.*) no "TS_CONTAINER is Compose's project name too, which takes no dot (lower-case letters, digits, _ -): nothing changed" ;; esac; fi
}
points_in() { # J14: <points>/<square>/, outside the clone; QC-j1-r4-11, QC-j1-r5-6: each part resolved physically,
  # checked before it is made
  [ -n "$points" ] || points=$(dirname "$here")/points
  case "$points" in /*) ;; *) points=$here/$points ;; esac
  anc=$points
  while [ ! -d "$anc" ]; do anc=$(dirname "$anc"); done
  real=$(cd "$anc" && pwd -P)${points#"$anc"}
  case "$real/" in "$here"/*) no "keep the pinned points outside this clone ($points is inside it)" ;; esac
  # QC-j1-r6-11: the folders made here are flushed with the first copy, each with its parent.
  anc_real=$(cd "$anc" && pwd -P)
  made_pts=
  [ -d "$points" ] || made_pts=1
  (umask 077 && mkdir -p "$points") || no "can't make the folder for the pinned points' copies: $points"
  points=$(cd "$points" && pwd -P)
  case "$points/" in "$here"/*) no "keep the pinned points outside this clone ($points is inside it)" ;; esac
  [ ! -L "$points/$1" ] || no "$points/$1 is a link: each Square's copies go into a folder of its own under $points"
  made_sq=
  [ -d "$points/$1" ] || made_sq=1
  (umask 077 && mkdir -p "$points/$1") || no "can't make the folder for the pinned points' copies: $points/$1"
  # QC-j1-r8-5: the Square's own folder too, physically (the clone's parent as --points, the clone's name as the
  # container's, would be the clone itself): checked before anything is made in it.
  if [ -d "$points/$1" ]; then
    case "$(cd "$points/$1" && pwd -P)/" in "$here"/*) no "keep the pinned points outside this clone ($points/$1 is inside it): name another --points folder. Nothing changed" ;; esac
  fi
  sq_points=$(cd "$points/$1" && pwd -P)
  [ "$sq_points" = "$points/$1" ] || no "$points/$1 isn't a folder of its own under $points"
  case "$sq_points/" in "$here"/*) no "keep the pinned points outside this clone ($sq_points is inside it): name another --points folder. Nothing changed" ;; esac
}
sum256() { if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | sed -n '1s/^\([0-9a-f]\{64\}\).*/\1/p'; }
lock_in() { # lock_in <folder>: one deploy or restore at a time; the folder is the lock, with its owner's process id
  if mkdir "$1" 2> /dev/null; then
    echo $$ > "$1/pid"
    return 0
  fi
  p=$(cat "$1/pid" 2> /dev/null || true)
  if [ -n "$p" ] && kill -0 "$p" 2> /dev/null; then no "another deploy of this Square is running (process $p): nothing changed"; fi
  no "a deploy of this Square ended without removing its lock ($1), and none is running now: see docs/container.md (One deploy at a time) before running again"
}
take_lock() { # QC-j1-r3-32, QC-j1-r4-7: beside the Square's points; QC-j1-r5-2: and by the engine and the name, so two
  # runs given different points folders (or two clones) still meet
  lock_in "$sq_points/.deploy.lock"
  lockd=$sq_points/.deploy.lock
  locks=${DEPLOY_LOCKS:-${XDG_RUNTIME_DIR:-${HOME:-/tmp}/.cache}/tensorsquare-deploy}
  (umask 077 && mkdir -p "$locks") || no "can't make the folder for the deploy locks: $locks"
  # QC-j1-r6-7: the engine by its resolved path (podman and /usr/bin/podman are one engine), with its own options.
  # QC-j1-r7-4: the engine on this machine (local_engine), so its resolved path is the key: one daemon, one lock.
  e1=${engine%% *}
  ebin=$(command -v "$e1" 2> /dev/null) || ebin=$e1
  ebin=$(readlink -f "$ebin" 2> /dev/null) || ebin=$e1
  ekey=$(printf '%s' "$ebin" > "$tmp/ekey" && sum256 "$tmp/ekey" | cut -c1-16)
  [ "$verb" != fly ] || ekey=fly
  # (J-r22 item 7, QC-j1-r22-11: the container's and the volume's locks in two namespaces, so no name meets a volume)
  lock_in "$locks/$ekey.ctr.$name.lock"
  lockd2=$locks/$ekey.ctr.$name.lock
  # J-r21 item 8 (QC-j1-r21-13): and by the volume, so two deploys of two names (TS_CONTAINER) on one volume meet too
  if [ "$verb" != fly ] && [ -n "${vol:-}" ]; then lock_in "$locks/$ekey.vol.$vol.lock"; lockd3=$locks/$ekey.vol.$vol.lock; fi
}
flush() { # J14, QC-j1-r5-8: each file and folder flushed with its own status (GNU sync); else the whole system's
  if sync --version > /dev/null 2>&1; then sync "$@" || no "couldn't flush $*: nothing replaced"; else sync; fi
}

# ---- what is there (J13: listings whose own status is checked; nothing else is read) ----
vol_id() { $engine volume inspect --format '{{index .Labels "tensorsquare.run"}}|{{.CreatedAt}}' "$vol"; }
observe() { # vol_there (and vid, the volume as it is now), ctr (absent or its state), ctr_vol (its /data volume),
  # ctr_id (QC-j1-r8-4: the container by its id, which every later step acts on)
  $engine volume ls -q --filter "name=$vol" > "$tmp/vols" || no "couldn't list the engine's volumes: nothing changed"
  vol_there= vid=
  if grep -qxF "$vol" "$tmp/vols"; then
    vol_there=1
    vid=$(vol_id) || no "couldn't ask the engine about the volume $vol: nothing changed"
  fi
  $engine ps -a --filter "name=$name" --format '{{.Names}}' > "$tmp/ctrs" || no "couldn't list the engine's containers: nothing changed"
  ctr=absent ctr_vol= ctr_id=
  if grep -qxF "$name" "$tmp/ctrs"; then
    $engine container inspect --format '{{.Id}} {{.State.Status}} {{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$name" > "$tmp/ctr" || no "couldn't ask the engine about the container $name: nothing changed"
    read -r ctr_id ctr ctr_vol < "$tmp/ctr" || true
    [ -n "$ctr_id" ] && [ -n "$ctr" ] || no "the engine said nothing of the container $name: nothing changed"
  fi
  # QC-j1-r6-5: Compose reconciles by its project's labels, so the project may hold no container but the Square's own.
  if [ "$verb" = compose ]; then
    $engine ps -a --filter "label=com.docker.compose.project=$name" --format '{{.Names}}' > "$tmp/proj" || no "couldn't list the containers of the Compose project $name: nothing changed"
    others=$(grep -vxF "$name" "$tmp/proj" | grep . | tr '\n' ' ' || true)
    [ -z "$others" ] || no "the Compose project $name holds other containers ($others), which Compose could replace under this plan: nothing changed. Move them to a project of their own first"
  fi
}
still_seen() { # QC-j1-r8-4: <what is so far>: the container about to be pinned or stopped is the one observe saw: asked
  # by its id, the same name and /data volume, and running if it was. Else refused: two runs, or a hand, moved it.
  $engine container inspect --format '{{.Id}} {{.Name}} {{.State.Status}} {{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$ctr_id" > "$tmp/again" 2> /dev/null || : > "$tmp/again"
  a_id= a_nm= a_st= a_vol=
  read -r a_id a_nm a_st a_vol < "$tmp/again" || true
  if [ "$a_id" != "$ctr_id" ] || [ "${a_nm#/}" != "$name" ] || [ "$a_vol" != "$ctr_vol" ] || { [ "$ctr" = running ] && [ "$a_st" != running ]; }; then
    no "the container $name isn't the one this run looked at (it was $ctr on ${ctr_vol:-no volume}; that container is now ${a_st:-gone}${a_vol:+ on $a_vol}${a_nm:+ as ${a_nm#/}}): $1. Run the same command again"
  fi
}
project_same() { # QC-j1-r9-5: <the project as it should be> <what is so far>: Compose reconciles the whole project,
  # so a container of it made since the look (another run, from another clone) is refused, never recreated
  $engine ps -a --filter "label=com.docker.compose.project=$name" --format '{{.Names}}' > "$tmp/proj-now" || no "couldn't list the containers of the Compose project $name again: $2"
  sort "$1" | grep . > "$tmp/proj-want" || true
  sort "$tmp/proj-now" | grep . > "$tmp/proj-have" || true
  cmp -s "$tmp/proj-want" "$tmp/proj-have" || no "the Compose project $name changed since this run looked (it now holds: $(tr '\n' ' ' < "$tmp/proj-have")): $2. Run the same command again"
}
built() {
  sh deploy/container/build.sh "$commit" >&2
  # (QC-j1-r20-14: the engine's read in a checked assignment, then compared)
  _r=$($engine run --rm --entrypoint head "$image" -n 1 /app/RELEASE) || no "couldn't read the release from the image built"
  [ "$_r" = "$commit" ] || no "the image built is not the release"
}
marker() { # J11, QC-j1-r5-o2: the release that last ran on the volume, by the new image, the volume read only
  set +e
  state_of > "$tmp/mark" 2> "$tmp/mark.err"
  rc=$?
  set -e
  mclass=
  case $rc in
    0) mark=$(sed -n '1s/^mark //p' "$tmp/mark")
       case "$mark" in *[!0-9a-f]* | '') no "the volume $vol's mark (/data/RELEASE) isn't a release: nothing changed" ;; esac
       [ "${#mark}" = 40 ] || no "the volume $vol's mark (/data/RELEASE) isn't a release: nothing changed" ;;
    3) mark= mclass=empty ;;
    5) mark= mclass=data ;;
    4) no "the volume $vol's mark (/data/RELEASE) isn't a plain file: nothing changed. Check the volume" ;;
    *) cat "$tmp/mark.err" >&2; no "couldn't read the volume $vol (the engine's message is above): nothing changed. This says nothing about the volume's data" ;;
  esac
  # QC-j1-r5-17, QC-j1-r6-3: a volume removed while this run looked is made again, empty, by the engine's -v: never
  # taken for it, and never removed by this run (it isn't this run's).
  # QC-j1-r10-12: a second look that fails is said as such, never as a removal.
  vnow=$(vol_id 2> /dev/null) || no "couldn't ask the engine again about the volume $vol: nothing changed"
  # QC-j1-r11-14: what changed isn't guessed at.
  # QC-j1-r12-11: and if it had gone, the engine's own -v has made it again, empty: said so, as a possibility.
  [ "$vnow" = "$vid" ] || no "the volume $vol changed while this run looked (its label or its creation time): nothing of this run's changed; if the volume had gone, the engine's own -v has made it again, empty. Check it ($engine volume inspect $vol)"
}
decide() { # J12: the one table; prints the plan or refuses. Nothing has been changed yet.
  moving=
  if [ "$ctr" != absent ] && [ "$ctr_vol" != "$vol" ]; then
    [ -n "$move" ] || no "the container $name runs on the volume ${ctr_vol:-none}, and the settings file names $vol: to move this Square to $vol, run the same command with --move (${ctr_vol:-its volume} is kept). Nothing changed"
    moving=1
  elif [ -n "$move" ]; then
    no "--move, but nothing moves: the container $name is ${ctr_vol:+on }${ctr_vol:-absent}. Run the same command without --move. Nothing changed"
  fi
  if [ -z "$vol_there" ]; then
    [ -n "$first" ] || no "the volume $vol doesn't exist: a first deploy takes --first; otherwise correct TS_VOLUME in the settings file. Nothing changed"
    plan="first deploy: the volume $vol made, $name started on it"
    pin=
  else
    [ -z "$first" ] || no "--first, but the volume $vol exists: deploy without --first to run the Square on it; for a new Square, new names: docs/container.md (Starting over). Nothing changed"
    marker
    if [ -z "$mark" ]; then
      # QC-j1-r6-1 = o5: a label says who made a volume, never what is on it; only an empty volume may be named for removal.
      [ "$mclass" = empty ] || no "the volume $vol holds a Square's data (a record, a restore's folder or a database) but says no release (no /data/RELEASE): a restore stopped part way, or its mark was lost. Nothing changed. Run the restore again onto a new volume (name it in TS_VOLUME), or check this one; nothing here says it may be removed"
      case "$vid" in
        ?*'|'*) no "the volume $vol says no release and holds none of a Square's data (no record, no database), and a deploy made it (its label): a first deploy that stopped before its start finished. Nothing changed. Check it against docs/container.md (Volumes a deploy refuses) before running again" ;;
        *) no "the volume $vol says no release and holds none of a Square's data: nothing changed. Name the right volume in TS_VOLUME, or restore a recovery point onto a new one" ;;
      esac
    fi
    if [ "$mark" = "$commit" ]; then
      # QC-j1-r7-8 = o8, QC-j1-r8-1, -o7: a volume a deploy made, marked, and no record: a first start stopped before it
      # finished, or a used Square whose record was lost. One file can't tell them apart, so the refusal names no
      # removal; the guide's row says when it may go. The container is named only when it is on this volume.
      case "$vid" in
        ?*'|'*)
          set +e; state_of record > /dev/null 2> "$tmp/rec.err"; rr=$?; set -e
          case $rr in
            5) ;;
            3) on=; [ "$ctr_vol" != "$vol" ] || on=" (the container $name is on it)"
               no "the volume $vol says this release but holds no record, and a deploy made it (its label): a first start that stopped before it finished, or a volume whose record was lost$on. Nothing changed. Check it against docs/container.md (Volumes a deploy refuses) before running again" ;;
            *) cat "$tmp/rec.err" >&2; no "couldn't read the volume $vol (the engine's message is above): nothing changed" ;;
          esac ;;
      esac
      plan="this release again on $vol: $name replaced, no pin"
      pin=
    else
      older_than "$mark" "the volume $vol"
      [ "$ctr" = running ] && [ -z "$moving" ] || no "the volume $vol last ran the release $mark, and no Square is running on it to take the pinned point: nothing changed. Either bring that release up first (its release.env, the same command), or go back (docs/container.md, Rolling back an upgrade)"
      plan="upgrade on $vol from $mark: pinned point and its copy, then $name replaced"
      pin=1
    fi
  fi
  [ -z "$moving" ] || plan="$plan (moved from ${ctr_vol:-none}, which is kept)"
  echo "plan: $plan" >&2
}
settings_ok() { # J12, QC-j1-r4-35: the release checks the new settings before anything is stopped; its port
  # shellcheck disable=SC2086
  $engine run --rm $caps --env-file "$sf" "$image" settings > "$tmp/settings.out" 2> "$tmp/settings.err" || { cat "$tmp/settings.out" "$tmp/settings.err" >&2; no "the release refused the settings file: nothing changed"; }
  port=$(sed -n 's/^port \([0-9][0-9]*\)$/\1/p' "$tmp/settings.out" | tail -n 1)
  [ -n "$port" ] || no "the release's settings check named no port: nothing changed"
  # QC-j1-r5-5 = o3: Compose publishes and passes PORT (else 8080), never TS_PORT: the two must agree.
  if [ "$verb" = compose ]; then
    cport=$(sed -n 's/^PORT=//p' "$sf" | tail -n 1)
    [ "$port" = "${cport:-8080}" ] || no "the Square would listen on $port, and Compose publishes PORT (${cport:-8080} here): set PORT=$port in the settings file (Compose passes PORT, not TS_PORT). Nothing changed"
  fi
}
port_free() { # QC-j1-r5-32: the port is free, or the Square being replaced holds it; never "free" on a failed look
  held=
  if [ "$ctr" = running ]; then
    $engine port "$ctr_id" > "$tmp/ports" 2> /dev/null || : > "$tmp/ports"
    held=$(sed -n 's/^.* -> \(.*\)$/\1/p' "$tmp/ports" | head -n 1)
  fi
  # QC-j1-r6-9: the address and the port the Square is published on, both.
  [ "$held" != "127.0.0.1:$port" ] || return 0
  command -v ss > /dev/null 2>&1 || no "couldn't check that port $port is free (no ss on this host): nothing changed"
  ss -Hltn "sport = :$port" > "$tmp/ss" || no "couldn't check that port $port is free (ss failed): nothing changed"
  # QC-j1-r7-9: a listener on 127.0.0.1 or on every address meets the publish; one bound to another address only doesn't.
  awk '$4 ~ /^(127\.0\.0\.1|0\.0\.0\.0|\*|\[::\]|\[::ffff:127\.0\.0\.1\]):[0-9]+$/' "$tmp/ss" > "$tmp/ss.here" || no "couldn't check that port $port is free: nothing changed"
  [ ! -s "$tmp/ss.here" ] || no "port $port is already in use on this host: the Square can't be published there. Free it, or set another PORT. Nothing changed"
}
pin_copy() { # J14: <ask> <fetch>: the pin with the running release, its copy in <points>/<square>/, before any stop
  "$1" tensorsquare recovery:now --pin > "$tmp/pin" 2>&1 || { cat "$tmp/pin" >&2; no "the pinned point failed: the running Square is left as it is"; }
  cat "$tmp/pin" >&2
  p=$(tr -d '\r' < "$tmp/pin" | sed -n 's/^recovery point made and pinned.*: \(\/data\/recovery\/[A-Za-z0-9._-]*\.pinned\.tar\.gpg\)$/\1/p' | tail -n 1)
  [ -n "$p" ] || no "the pinned point's file wasn't named: nothing replaced"
  b=$(basename "$p")
  # QC-j1-r5-7: a folder or a link under the name would take the link inside it: refused before the copy.
  [ ! -d "$sq_points/$b" ] && [ ! -L "$sq_points/$b" ] || no "$sq_points/$b is there and isn't a plain file: nothing replaced (move it aside and run again)"
  part=$sq_points/.$b.$token.part
  (umask 077 && "$2" "$p" "$part") || { rm -f "$part"; no "couldn't copy $p off the Square: nothing replaced"; }
  # QC-j1-r19-18: the remote read in a checked assignment first (sh has no pipefail), then parsed.
  want=$("$1" sha256sum "$p") || want=
  want=$(printf '%s\n' "$want" | tr -d '\r' | sed -n '1s/^\([0-9a-f]\{64\}\).*/\1/p')
  [ -n "$want" ] && [ "$want" = "$(sum256 "$part")" ] || { rm -f "$part"; no "the copy of $p doesn't match the Square's own file: nothing replaced"; }
  flush "$part"
  if ! ln "$part" "$sq_points/$b" 2> /dev/null; then
    cmp -s "$part" "$sq_points/$b" || { rm -f "$part"; no "$sq_points/$b is there and isn't this point: nothing replaced (move it aside and run again)"; }
  fi
  [ -f "$sq_points/$b" ] && [ ! -L "$sq_points/$b" ] && cmp -s "$part" "$sq_points/$b" || { rm -f "$part"; no "the copy didn't land as $sq_points/$b: nothing replaced"; }
  rm -f "$part"
  flush "$sq_points"
  # QC-j1-r10-13: the chain is flushed on every pin, not only when this run made it (an earlier run, refused after it
  # made the folders, never flushed them): the points folder, its parent, and on up to the first folder that was there
  # before this run. QC-j1-r7-11: one folder at a time, each quoted (a path may hold a space).
  # QC-j1-r11-2: every folder from the points folder up to / (an earlier run may have made any number of them).
  flush "$points"
  d=$points
  until [ "$d" = / ]; do d=$(dirname "$d"); flush "$d"; done
  say "the pinned point (release $mark), copied off the volume: $sq_points/$b. Keep it apart from the recovery key"
}
make_volume() { # J13: made labelled as this run's; read back, or the run stops with nothing removed
  # From here a failure takes the volume back, but only after reading its label itself (QC-j1-r7-33: armed before the
  # create, so a stop between the create and its reply is taken back too).
  made_vol=1
  $engine volume create --label "tensorsquare.run=$token" "$vol" > /dev/null
  vid=$(vol_id) || no "couldn't ask the engine about the volume $vol it was to make: nothing started"
  case "$vid" in "$token|"*) ;; *) no "the volume $vol isn't the one this run made (its label): nothing removed, nothing started" ;; esac
}
undo_first() { # QC-j1-r5-20 = o1, QC-j1-r6-32 = o1, -4 = o7: a --first run that fails takes back what it made: the
  # volume when its label is this run's and it holds no record (no Square finished its first start there, so no owner
  # can exist on it, marked or not); the container only when its /data is that volume. Each decided apart. --first ran
  # only where no container of the name was, so a container of the name on this volume is this run's.
  set +e
  $engine volume ls -q --filter "name=$vol" > "$tmp/undo-vols" 2> /dev/null || { say "the first deploy failed, and the volume $vol couldn't be listed: check it ($engine volume inspect $vol) before running again"; return 0; }
  grep -qxF "$vol" "$tmp/undo-vols" || return 0
  # QC-j1-r8-2: the volume's label first; another's volume (and whatever runs on it) is never touched.
  # QC-j1-r13-17: the label read's status checked: one that can't be read leaves the volume as it is.
  ulab=$($engine volume inspect --format '{{index .Labels "tensorsquare.run"}}' "$vol" 2> /dev/null) || {
    say "the first deploy failed, and the label of the volume $vol couldn't be read: it and the container $name are left as they are: check them ($engine volume inspect $vol) before running again"
    return 0
  }
  if [ "$ulab" != "$token" ]; then
    say "the first deploy failed; the volume $vol isn't this run's (its label), so it and the container $name are left as they are: check them ($engine volume inspect $vol) before running again"
    return 0
  fi
  ucvol= ucid= cgone= stopped=
  # QC-j1-r9-6: only the container this run made, by the id the engine gave it (--cidfile, written at the create even
  # when the start fails); the name is never resolved again. With no such id, a container of the name keeps both.
  [ -n "${cid_run:-}" ] || cid_run=$( { tr -d '[:space:]' < "$tmp/cid"; } 2> /dev/null) || cid_run=
  # Compose: its own answer (QC-j1-r7-13), the project having held nothing right before its up (QC-j1-r9-5).
  # QC-j1-r10-2: only once this run's up ran; before it, the project is another's to answer for.
  # QC-j1-r11-5, -7: and only a container carrying this run's own token (compose.yaml's tensorsquare.run label, from
  # TS_RUN), from an answer whose status was checked.
  if [ -z "$cid_run" ] && [ "$verb" = compose ] && [ -n "${upped:-}" ]; then
    cargs="ps -q"
    if compose_cmd > "$tmp/undo-cps" 2> /dev/null && [ "$(grep -c . "$tmp/undo-cps")" = 1 ]; then
      cid_run=$(grep . "$tmp/undo-cps")
      clab=$($engine container inspect --format '{{index .Config.Labels "tensorsquare.run"}}' "$cid_run" 2> /dev/null) || clab=
      [ -n "$clab" ] && [ "$clab" = "$token" ] || cid_run=
    fi
  fi
  if [ -n "$cid_run" ]; then
    if $engine container inspect --format '{{.Id}} {{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$cid_run" > "$tmp/undo-ctr" 2> /dev/null; then
      read -r ucid ucvol < "$tmp/undo-ctr" || true
      [ -n "$ucid" ] || ucvol=unknown
    elif $engine ps -aq --no-trunc --filter "id=$cid_run" > "$tmp/undo-ctrs" 2> /dev/null && ! grep -q . "$tmp/undo-ctrs"; then
      cgone=1
    else
      ucvol=unknown
    fi
  elif $engine ps -a --filter "name=$name" --format '{{.Names}}' > "$tmp/undo-ctrs" 2> /dev/null; then
    if grep -qxF "$name" "$tmp/undo-ctrs"; then
      say "the first deploy failed, and a container named $name is here that this run can't show it made (no id from the engine): it and the volume $vol are kept; check them before running again"
      return 0
    fi
    cgone=1
  else
    ucvol=unknown
  fi
  # QC-j1-r7-7: the run's own container stopped first, so no first start finishes while the take-back looks;
  # QC-j1-r8-3: a stop that fails keeps both.
  if [ "$ucvol" = "$vol" ]; then
    $engine stop -t 30 "$ucid" > /dev/null 2>&1 || { say "the first deploy failed, and the container $name on its new volume $vol couldn't be stopped: both are kept; check them before running again"; return 0; }
    stopped=" (stopped by this run)"
  fi
  state_of record > /dev/null 2>&1
  ur=$?
  if [ "$ur" = 5 ]; then
    say "the first deploy failed after the Square finished its first start on $vol (it has a record): the volume and the container $name$stopped are kept. See its log ($engine logs $name); once the cause is put right, run the same command without --first"
    return 0
  fi
  if [ "$ur" != 3 ]; then
    say "the first deploy failed; the volume $vol it was to make and the container $name are kept: they couldn't be checked as this run's, with no record (above). Check them ($engine volume inspect $vol; $engine container inspect $name) before running again"
    return 0
  fi
  if [ "$ucvol" = "$vol" ]; then $engine rm -f "$ucid" > /dev/null 2>&1 && cgone=1; fi
  $engine volume rm "$vol" > /dev/null 2>&1
  if $engine volume ls -q --filter "name=$vol" > "$tmp/undo-vols" 2> /dev/null && ! grep -qxF "$vol" "$tmp/undo-vols"; then
    if [ -n "$cgone" ]; then
      say "the first deploy failed before the Square finished its first start: the volume $vol and the container $name it made are removed. Put the cause right and run the same command again (with --first)"
    else
      say "the first deploy failed before the Square finished its first start: the volume $vol it made is removed; the container $name (on ${ucvol:-no volume}) isn't this run's and is left as it is"
    fi
  else
    say "the first deploy failed, and the volume $vol it made couldn't be removed: check it ($engine volume inspect $vol) before running again"
  fi
}
undo_restore() { # QC-j1-r6-1, QC-j1-r7-6 = o6: a restore that fails or is stopped takes back its own volume: the label
  # first (another's volume is left as it is), then what it holds ("finished" only for this release's mark; a look
  # that fails keeps it)
  set +e
  $engine volume ls -q --filter "name=$vol" > "$tmp/undo-vols" 2> /dev/null || { say "the restore stopped; the volume $vol couldn't be listed: check it ($engine volume inspect $vol) before running again"; return 0; }
  grep -qxF "$vol" "$tmp/undo-vols" || return 0
  ulab=$($engine volume inspect --format '{{index .Labels "tensorsquare.run"}}' "$vol" 2> /dev/null) || {
    say "the restore stopped; the volume $vol's label couldn't be read, so it is left as it is: check it ($engine volume inspect $vol) before running again"
    return 0
  }
  if [ "$ulab" != "$token" ]; then
    say "the restore stopped; the volume $vol isn't this run's (its label), so it is left as it is: check it ($engine volume inspect $vol) before running again"
    return 0
  fi
  state_of > "$tmp/undo-mark" 2> /dev/null
  um=$?
  case $um in
    0)
      if [ "$(sed -n '1s/^mark //p' "$tmp/undo-mark")" = "$commit" ]; then
        say "the restore finished (the volume $vol says release $commit) before the run ended: deploy on it with this release's vps or compose command"
      else
        say "the restore stopped; the volume $vol it made says another release: it is kept; check it before running again"
      fi
      return 0 ;;
    3 | 5) ;;
    *) say "the restore stopped, and the volume $vol it made couldn't be read: it is kept (the point is untouched); check it ($engine volume inspect $vol) before running again"; return 0 ;;
  esac
  if $engine volume rm "$vol" > /dev/null 2>&1; then
    say "the restore stopped before it finished; the volume $vol it made is removed (the point is untouched): put the cause right and run the same command again"
  else
    say "the restore stopped before it finished, and the volume $vol it made couldn't be removed: check it ($engine volume inspect $vol) before running again"
  fi
}
in_engine() { $engine exec "$on" "$@"; } # QC-j1-r8-4: by id (the one seen, then the one started)
fetch_engine() { $engine exec "$on" cat "$1" > "$2"; }
started() { # the container started by this run: never restarted yet; QC-j1-r5-12: its start time kept too
  $engine container inspect --format '{{.Id}} {{.RestartCount}} {{.State.StartedAt}}' "$name" > "$tmp/new" || no "the container $name didn't start"
  cid_new= rst_new= at_new=
  read -r cid_new rst_new at_new < "$tmp/new" || true
  [ -n "$cid_new" ] && [ -n "$at_new" ] || no "the container $name didn't start"
  [ "$rst_new" = 0 ] || no "the container $name restarted right after it started: see its log ($engine logs $name)"
  # QC-j1-r6-28: the container started is the one the engine said it made.
  [ -z "${cid_run:-}" ] || case "$cid_new" in "$cid_run"*) true ;; *) false ;; esac || no "the container named $name isn't the one this run started ($cid_run): nothing else changed; check it"
  on=$cid_new
}
mounted_right() { # QC-j1-r5-35, -17: the started container's /data is the settings file's volume, the one this run saw
  $engine container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$name" > "$tmp/mnt" || no "couldn't ask the engine which volume $name is on"
  got=$(cat "$tmp/mnt")
  # (a volume read that fails is said as such, apart from a volume that isn't the one this run saw)
  vr=0; now=$(vol_id 2> /dev/null) || vr=$?
  if [ "$vr" != 0 ]; then
    $engine stop -t 30 "$cid_new" > /dev/null 2>&1 || true
    no "couldn't read the volume $vol after the container $name started on it: the container is stopped. Nothing else changed; check the volumes before anything else ($engine volume inspect $vol)"
  fi
  if [ "$got" != "$vol" ] || [ "$now" != "$vid" ]; then
    $engine stop -t 30 "$cid_new" > /dev/null 2>&1 || true
    no "the container $name started on ${got:-no volume}${now:+ ($now)}, not on the volume $vol this run saw (${vid}): it is stopped. Nothing else changed; check the volumes before anything else"
  fi
}
created_right() { # J-r21 item 8 (QC-j1-r21-22): the container made (not started) is on the volume this run saw, by its
  # name, label and creation time: else it is removed, never started (the engine makes an empty volume of a name gone).
  # J-r22 item 7 (QC-j1-r22-5, -17): asked by the id the engine said it made (an empty one refuses), and started by
  # it; a volume read that fails is said as such, and the removal's own result too.
  [ -n "${cid_run:-}" ] || no "the engine named no container it made for $name: nothing started; check it ($engine ps -a)"
  $engine container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$cid_run" > "$tmp/mnt0" || no "couldn't ask the engine about the container it said it made ($cid_run): nothing started; check it ($engine ps -a)"
  got=$(cat "$tmp/mnt0")
  vr=0; now=$(vol_id 2> /dev/null) || vr=$?
  if [ "$got" != "$vol" ] || [ "$vr" != 0 ] || [ "$now" != "$vid" ]; then
    if $engine rm "$cid_run" > /dev/null 2>&1; then rmd="is removed, never started"; else rmd="was never started, and couldn't be removed ($engine rm $cid_run)"; fi
    [ "$vr" = 0 ] || no "couldn't read the volume $vol to check the container made on it: the container $rmd. Check the volumes before anything else ($engine volume inspect $vol)"
    no "the volume $vol isn't the one this run saw (now ${now:-none}; it saw $vid): the container made on ${got:-no volume} $rmd. Check the volumes before anything else ($engine volume inspect $vol)"
  fi
}
probe() { # QC-j1-r10-11: the loopback address never through a proxy the caller's variables name
  # (-q first, so no .curlrc of the caller's adds options; no redirect followed)
  case "$1" in
    http://127.0.0.1:*) $curl -q --noproxy '*' -fsS --max-redirs 0 --max-time 5 "$1/healthz" ;;
    *) $curl -q -fsS --max-redirs 0 --max-time 5 "$1/healthz" ;;
  esac
}
healthy() { # J8: healthy at <address>/healthz
  i=0
  # QC-j1-r18-13: the probe's output in a checked assignment, then matched: a probe that fails after printing part of
  # the body (a connection cut) is never healthy.
  while :; do
    # (J-r22 item 7, QC-j1-r22-19: the Square's own answer exactly, never one nested in another body)
    if body=$(probe "$1" 2> /dev/null); then case "$body" in '{"ok":true}') break ;; esac; fi
    i=$((i + 1))
    [ "$i" -lt "$tries" ] || no "the Square didn't answer healthy at $1/healthz"
    sleep 2
  done
}
same_container() { # J8: the container that answered is the one started, still running, never restarted
  $engine container inspect --format '{{.Id}} {{.State.Running}} {{.RestartCount}} {{.State.StartedAt}}' "$name" > "$tmp/now" || no "the container $name is gone"
  nid= nrun= nrst= nat=
  read -r nid nrun nrst nat < "$tmp/now" || true
  [ "$nid" = "$cid_new" ] && [ "$nrun" = true ] && [ "$nrst" = "$rst_new" ] && [ "$nat" = "$at_new" ] || no "the container $name restarted or was replaced after it started: see its log ($engine logs $name)"
}
is_release() { # the Square answering is the release
  "$1" tensorsquare version > "$tmp/version" 2> /dev/null || no "the Square didn't say its release"
  sh deploy/preflight.sh "$rel" --running < "$tmp/version"
}
compose_cmd() { # QC-j1-r4-18: Compose under an empty environment, apart from the engine's own variables (TMPDIR among
  # them: rootless Podman keeps its runtime folder there; QC-j1-r5-37: Podman's connection settings too), the commit
  # and the two names; QC-j1-r5-35: the commit's own compose.yaml, read when the run began
  keep=
  for v in $(env | grep -E '^(PATH|HOME|USER|LOGNAME|XDG_RUNTIME_DIR|TMPDIR|CONTAINER_HOST|CONTAINER_CONNECTION|CONTAINER_SSHKEY|CONTAINERS_[A-Z_]*|DOCKER_[A-Z_]*|BUILDAH_[A-Z_]*)=' | cut -d= -f1); do
    keep="$keep $v"
  done
  # shellcheck disable=SC2086
  (
    set --
    for v in $keep; do eval "set -- \"\$@\" \"$v=\${$v}\""; done
    env -i "$@" TS_COMMIT="$commit" TS_CONTAINER="$name" TS_VOLUME="$vol" TS_RUN="$token" $engine compose -p "$name" -f "$tmp/compose.yaml" --env-file "$sf" $cargs
  )
}
compose_up() { cargs="up -d"; compose_cmd >&2; }
compose_renders() { # QC-j1-r6-6: Compose reads the settings file itself (interpolating ${...} and $); it must take it
  # before anything is pinned or stopped
  cargs=config
  compose_cmd > "$tmp/compose.rendered" 2> "$tmp/compose.err" || { cat "$tmp/compose.err" >&2; no "Compose couldn't read the settings file with the release's compose.yaml: nothing changed"; }
}

case "$verb" in
vps | compose)
  [ $# -ge 1 ] || no "$usage"
  local_engine
  settings_in "$1"
  shift
  args "$@"
  if [ "$verb" = compose ]; then git cat-file -p "$commit:deploy/container/compose.yaml" > "$tmp/compose.yaml" || no "couldn't read the release's compose.yaml"; fi
  points_in "$name"
  take_lock
  engine_here
  observe
  # The refusals that need no image, before the build.
  [ -z "$first" ] || first_alone
  if [ -z "$vol_there" ] && [ -z "$first" ]; then no "the volume $vol doesn't exist: a first deploy takes --first; otherwise correct TS_VOLUME in the settings file. Nothing changed"; fi
  if [ -n "$vol_there" ] && [ -n "$first" ]; then no "--first, but the volume $vol exists: deploy without --first to run the Square on it; for a new Square, new names: docs/container.md (Starting over). Nothing changed"; fi
  built
  decide
  settings_ok
  port_free
  [ "$verb" != compose ] || compose_renders
  [ -z "$pin" ] || { still_seen "nothing changed"; on=$ctr_id; pin_copy in_engine fetch_engine; }
  [ -n "$vol_there" ] || make_volume
  # The replace step, the one part the two verbs don't share; QC-j1-r8-4: the container seen, by its id, checked again.
  [ "$verb" != compose ] || project_same "$tmp/proj" "${pin:+the pinned point and its copy are kept; }nothing replaced"
  if [ "$ctr" != absent ]; then
    still_seen "${pin:+the pinned point and its copy are kept; }nothing replaced"
    # QC-j1-r20-23: --move: the volume it moves to is looked at once more, right before the stop: the one this run
    # checked (its label and creation time), else refused with nothing stopped.
    if [ -n "$moving" ]; then
      vnow=$(vol_id 2> /dev/null) || no "couldn't ask the engine again about the volume $vol: nothing stopped"
      [ "$vnow" = "$vid" ] || no "the volume $vol changed since this run checked it (its label or its creation time): nothing stopped. Check it ($engine volume inspect $vol)"
    fi
    $engine stop -t 30 "$ctr_id" > /dev/null
    $engine rm "$ctr_id" > /dev/null
  fi
  if [ "$verb" = vps ]; then
    # shellcheck disable=SC2086
    # QC-j1-r9-6: the engine's own answer of the id, written even when the start fails after the create.
    rm -f "$tmp/cid"
    # J-r21 item 8 (QC-j1-r21-22): made, not started; its /data checked to be the volume this run saw; then started.
    cid_run=$($engine create --name "$name" --cidfile "$tmp/cid" --restart always --stop-timeout 30 -v "$vol:/data" -p "127.0.0.1:$port:$port" $caps --env-file "$sf" "$image")
    created_right
    $engine start "$cid_run" > /dev/null   # (J-r22 item 7: by the id the engine said it made, the one just checked)
  else
    # QC-j1-r9-5: right before up, the project holds nothing (its one container, if any, was this Square's, just removed).
    : > "$tmp/proj-empty"
    project_same "$tmp/proj-empty" "${ctr_id:+the old container is removed (its volume $ctr_vol is kept); }nothing started"
    upped=1
    compose_up
    # QC-j1-r7-13: the container Compose started, by its own answer (its id, short or whole).
    cargs="ps -q"
    # QC-j1-r11-7: the answer kept, its status checked, then read.
    compose_cmd > "$tmp/cps" 2> /dev/null || no "couldn't ask Compose which container it started"
    cid_run=$(grep . "$tmp/cps") || no "couldn't ask Compose which container it started (it named none)"
    # QC-j1-r12-9: and it is this run's own (its tensorsquare.run label), else nothing more is done with it.
    clab=$($engine container inspect --format '{{index .Config.Labels "tensorsquare.run"}}' "$cid_run" 2> /dev/null) || { o=$cid_run; cid_run=; no "couldn't read the label of the container Compose names ($o): nothing else changed; check it"; }
    [ "$clab" = "$token" ] || { o=$cid_run; cid_run=; no "the container Compose names ($o) isn't this run's (its tensorsquare.run label): nothing else changed; check it"; }
    [ "$(printf '%s\n' "$cid_run" | wc -l | tr -d ' ')" = 1 ] || no "Compose says the project runs more than one container ($(printf '%s' "$cid_run" | tr '\n' ' '))"
  fi
  started
  mounted_right
  healthy "http://127.0.0.1:$port"
  same_container
  is_release in_engine
  same_container
  ok=1
  ;;
fly)
  [ $# -ge 1 ] || no "$usage"
  app=$1
  shift
  args "$@"
  # J15: the app by its name only; no file of the owner's is read.
  case "$app" in tensorsquare-example) no "tensorsquare-example is the example's name: give your app's" ;; esac
  a_name "$app" && [ -z "$(printf '%s' "$app" | tr -d 'a-z0-9-')" ] || no "not a Fly app's name (lower-case letters, digits, dashes): $app"
  if [ -n "$region" ]; then [ -z "$(printf '%s' "$region" | tr -d 'a-z')" ] || no "not a Fly region: $region"; fi
  name=$app
  points_in "$app"
  take_lock
  in_fly() { $fly ssh console -a "$app" -C "$*"; }
  # QC-j1-r5-15 = o10: Git Bash rewrites an argument starting with / for a Windows program (fly.exe); the Square's own
  # path is kept as it is, and only it (the local one is still turned into a Windows path).
  fetch_fly() { MSYS2_ARG_CONV_EXCL=/data/ $fly ssh sftp get -a "$app" "$1" "$2" > /dev/null; }
  machines() { $fly machines list -a "$app" -q > "$tmp/machines" || no "couldn't list the app's Machines: nothing changed"; grep '[^[:space:]]' "$tmp/machines" || true; }
  # An app with no Machine and volumes: they may hold a Square (a first start, or a Square whose Machine is gone) whose
  # release this run can't read: refused, named, nothing advised but the guide.
  no_machine_volumes() {
    $fly volumes list -a "$app" > "$tmp/fvols" || no "couldn't list the app's volumes: nothing changed"
    fv=$(grep -o 'vol_[A-Za-z0-9]*' "$tmp/fvols" | tr '\n' ' ' || true)
    [ -z "$fv" ] || no "the app $app has no Machine but holds volumes ($fv): a Square's data may be on them. Nothing changed: see docs/hosting.md (A Fly app with volumes and no Machine)"
  }
  boot() { # (QC-j1-r19-18: a read that fails is no boot id, whatever it printed)
    _b=$(in_fly cat /proc/sys/kernel/random/boot_id 2> /dev/null) || return 1
    printf '%s\n' "$_b" | tr -d '\r' | sed -n '1{/^[0-9a-f-]\{36\}$/p;}'
  }
  # J15, QC-j1-r5-9, -o6: the app found in a listing of your apps (absent = a listing that succeeded without it); then
  # its Machines: none, or exactly one.
  $fly apps list > "$tmp/apps" || no "couldn't list your Fly apps: nothing changed"
  app_there=
  if awk -v a="$app" '$1 == a { f = 1 } END { exit !f }' "$tmp/apps"; then app_there=1; fi
  before=
  if [ -z "$app_there" ]; then
    [ -n "$first" ] || no "no app named $app in your Fly account: a first deploy takes --first. Nothing changed"
    launch=1
  else
    before=$(machines)
    launch=
    if [ -n "$first" ]; then
      [ -z "$before" ] || no "--first, but the app $app has a Machine: deploy without --first to run the Square on it; for a new Square, new names: docs/container.md (Starting over). Nothing changed"
      no_machine_volumes
    else
      # QC-j1-r9-2 = o3: an app with no Machine is sent to --first only when it holds no volume (one with volumes may
      # hold a Square whose Machine is gone: it is never pointed at a first deploy).
      if [ -z "$before" ]; then
        no_machine_volumes
        no "the app $app has no Machine and no volume: if a first deploy of yours stopped after making the app, run the same command with --first. Nothing changed"
      fi
      # QC-j1-r9-3: a refusal names no scale (nor any removal).
      [ "$(printf '%s\n' "$before" | wc -l | tr -d ' ')" = 1 ] || no "the app $app has more than one Machine, and a Square is one Machine: nothing changed. See docs/hosting.md"
      in_fly tensorsquare version > "$tmp/rv" 2> /dev/null || no "the running Square didn't say its release: nothing changed"
      mark=$(tr -d '\r' < "$tmp/rv" | sed -n 's/^commit \([0-9a-f]\{40\}\)$/\1/p' | head -n 1)
      [ -n "$mark" ] || no "the running Square didn't say its release: nothing changed"
      [ "$mark" = "$commit" ] || older_than "$mark" "the app $app"
      # QC-j1-r5-39: a redeploy keeps the running Machine's region unless --region names one.
      if [ -z "$region" ]; then
        region=$(in_fly printenv FLY_REGION 2> /dev/null) || region=
        region=$(printf '%s\n' "$region" | tr -d '\r' | sed -n '1{/^[a-z][a-z]*$/p;}')
        [ -n "$region" ] || no "couldn't read the running Machine's region (FLY_REGION): give it with --region. Nothing changed"
      fi
    fi
  fi
  sh deploy/container/build.sh --export "$commit" "$tmp/export" >&2
  if [ -n "$launch" ]; then
    echo "plan: first deploy of the app $app" >&2
    (cd "$tmp/export" && $fly launch --copy-config --no-deploy --ha=false --name "$app" ${region:+--region "$region"} >&2)
  elif [ -n "$first" ]; then
    echo "plan: first deploy onto the app $app, which has no Machine yet (no launch)" >&2
  elif [ "$mark" = "$commit" ]; then
    echo "plan: this release again on the app $app, no pin" >&2
  else
    echo "plan: upgrade of the app $app from $mark: pinned point and its copy, then the deploy" >&2
    pin_copy in_fly fetch_fly
  fi
  # The export's own fly.toml, byte for byte (launch may have written the app's name into it): the app and the region
  # come from the command line.
  git cat-file -p "$commit:fly.toml" > "$tmp/export/fly.toml"
  # QC-j1-r13-13: on a first deploy, the app's volumes read again right before it (and, after a launch, for the first
  # time): one another made since the look is refused before anything is deployed.
  [ -z "$first" ] || no_machine_volumes
  # QC-j1-r12-10: the app's Machines read again right before the deploy: one replaced (or one added to an empty app on
  # --first) since the look is refused before anything is deployed. QC-j1-r13-12: its own assignment, so a listing that
  # fails stops here (inside a test, its failure would be lost and two empty answers would match).
  mnow=$(machines) || exit 1
  [ "$mnow" = "$before" ] || no "the app $app's Machines changed while this run looked: nothing deployed. Check them (fly machines list -a $app), then run the same command again"
  $fly deploy "$tmp/export" --config "$tmp/export/fly.toml" --app "$app" ${region:+--primary-region "$region"} --ha=false >&2
  # J-r21 item 8 (QC-j1-r21-o4): after the deploy a listing that fails says the deploy ran (never "nothing changed"), in
  # a checked assignment
  machines_after() { $fly machines list -a "$app" -q > "$tmp/machines" || no "the deploy ran; couldn't list the app's Machines: check them (fly machines list -a $app) and the app's volume before anything else"; grep '[^[:space:]]' "$tmp/machines" || true; }
  after=$(machines_after) || exit 1
  [ "$(printf '%s\n' "$after" | grep -c .)" = 1 ] || no "after the deploy the app $app has $(printf '%s\n' "$after" | grep -c .) Machines, and a Square is one Machine: see docs/hosting.md"
  [ -n "$first" ] || [ "$after" = "$before" ] || no "the deploy replaced the app's Machine ($before became $after): check its volume before anything else"
  # QC-j1-r5-10 = o5: the Machine that answers is the one deployed, and it hasn't restarted (a restart boots it again).
  b0=$(boot) || b0=   # (a read that fails is no boot id: refused below, never set -e's silent exit)
  [ -n "$b0" ] || no "couldn't read the Machine's boot id after the deploy"
  same_machine() {
    m=$(machines_after) || exit 1
    [ "$m" = "$after" ] || no "the app's Machine changed after the deploy: check its volume before anything else"
    b1=$(boot) || b1=   # (QC-j1-r20-o2: a read that fails is said as such, never as a restart)
    [ -n "$b1" ] || no "couldn't read the Machine's boot id again after the deploy: see fly logs -a $app"
    [ "$b1" = "$b0" ] || no "the app's Machine restarted after the deploy: see fly logs -a $app"
  }
  healthy "https://$app.fly.dev"
  same_machine
  is_release in_fly
  same_machine
  ok=1
  ;;
restore)
  [ $# -ge 2 ] || no "usage: deploy.sh restore <release.env> <settings file> <point> [--points DIR] (the key: pasted when asked)"
  local_engine
  settings_in "$1"
  point=$2
  shift 2
  args "$@"
  [ -f "$point" ] || no "no point at $point"
  point=$(cd "$(dirname "$point")" && pwd -P)/$(basename "$point")
  points_in "$name"
  take_lock
  engine_here
  observe
  [ -z "$vol_there" ] || no "the volume $vol exists: a restore goes onto a new volume (name one in TS_VOLUME). Nothing changed"
  built
  settings_ok
  # The key in a private folder of its own in /dev/shm (a writable tmpfs, or refused), never beside the point; removed
  # however this ends. QC-j1-r3-19: pasted at a terminal, it isn't shown.
  # QC-j1-r11-8: in memory only; with no writable /dev/shm (no TMPDIR fallback, which could sit beside the points),
  # refused.
  [ -d /dev/shm ] && [ -w /dev/shm ] || no "there is no writable /dev/shm to hold the recovery key while it restores (it is never put in a folder on disk): nothing changed"
  # QC-j1-r12-14: and it is memory (a tmpfs), not a folder of the disk at that path.
  [ "$(stat -f -c %T /dev/shm 2> /dev/null)" = tmpfs ] || no "/dev/shm isn't a tmpfs here, so the recovery key would sit on the disk while it restores: nothing changed"
  keydir=$(mktemp -d /dev/shm/tensorsquare-key.XXXXXX) || no "couldn't make a folder for the key in /dev/shm: nothing changed"
  chmod 700 "$keydir"
  if [ -t 0 ]; then
    printf 'Paste the recovery key, then Enter (it is not shown): ' >&2
    echo_off=1
    stty -echo
    k=
    IFS= read -r k || true
    stty echo
    echo_off=
    echo >&2
    (umask 077 && printf '%s\n' "$k" > "$keydir/recovery.key")
    k=
  else
    (umask 077 && cat > "$keydir/recovery.key")
  fi
  [ -s "$keydir/recovery.key" ] || no "no key given"
  echo "plan: restore onto the new volume $vol" >&2
  make_volume
  # J13, QC-j1-r3-18b, QC-j1-r6-1: from here a failure or a stop takes back the volume (undo_restore), only when its
  # label is this run's and it doesn't say the release.
  # shellcheck disable=SC2086
  $engine run --rm -v "$vol:/data" -v "$point:/restore/bundle:ro" -v "$keydir/recovery.key":/restore/key:ro $caps --env-file "$sf" "$image" restore || no "the restore failed (its message is above)"
  # QC-j1-r6-3: the volume restored is the one this run made.
  [ "$(vol_id 2> /dev/null)" = "$vid" ] || no "the volume $vol isn't the one this run made and restored onto: check it ($engine volume inspect $vol)"

  # QC-j1-r5-13 = o7: --move only when a container of this name is on another volume.
  then_cmd="this release's vps or compose command"
  if $engine ps -a --filter "name=$name" --format '{{.Names}}' > "$tmp/ctrs" 2> /dev/null; then
    if grep -qxF "$name" "$tmp/ctrs"; then
      cv=$($engine container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$name" 2> /dev/null) || cv=unknown
      if [ "$cv" = unknown ]; then
        say "restored onto $vol (it says release $commit): deploy on it with $then_cmd; add --move if the container $name is on another volume (it couldn't be asked)"
      elif [ "$cv" = "$vol" ]; then
        say "restored onto $vol (it says release $commit): deploy on it with $then_cmd, without --move (the container $name is on $vol)"
      else
        say "restored onto $vol (it says release $commit): deploy on it with $then_cmd and --move (the container $name is on ${cv:-another volume}, which is kept)"
      fi
    else
      say "restored onto $vol (it says release $commit): deploy on it with $then_cmd, without --move (no container named $name is here)"
    fi
  else
    say "restored onto $vol (it says release $commit): deploy on it with $then_cmd; add --move if a container named $name is on another volume"
  fi
  ok=1
  ;;
*) no "$usage" ;;
esac
