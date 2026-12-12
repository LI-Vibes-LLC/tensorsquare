#!/usr/bin/env bash
# The container drill, cumulative (a3-qc, class D): every step's cases stay in, A2's first, then A3's. Throwaway
# Squares on new volumes, on 127.0.0.1:$DRILL_PORT only; every container and volume carries this run's label and only
# those are removed (drill-lib.sh). Made-up data only; secrets in the run's private folder, never in an argument.
#   DRILL_PORT (default 7720)   DRILL_PODMAN (default: podman)   DRILL_NO_BUILD=1 (use the release's drill image as built)
#   bash deploy/test/container-drill.sh <release.env>   (in a clean checkout of that release, as the user that runs Podman)
# Consult 2 J6: what is drilled is only the release release.env names. The preflight runs first (this checkout is that
# commit, with nothing else in it), and the first line printed is `release <commit> <tree>`.
# Check names are stable; the drill's last check compares the names it ran with container-drill.checks (drill_names).
set -uo pipefail
# QC-j1-r11-9: the drill's own git lines read this clone only: every GIT_* from the caller dropped.
for v in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
GIT_NO_REPLACE_OBJECTS=1
export GIT_NO_REPLACE_OBJECTS
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$REPO" || exit 2
[ $# -ge 1 ] || { echo "usage: bash deploy/test/container-drill.sh <release.env> (in a clean checkout of that release)"; exit 2; }
# QC-j1-r3-22: release.env is read once; the preflight checks this copy, and the commit drilled comes from it.
RELCOPY=$(mktemp)
tr -d '\r' < "$1" > "$RELCOPY"
sh "$REPO/deploy/preflight.sh" "$RELCOPY" > /dev/null || { rm -f "$RELCOPY"; echo "not drilled: this checkout is not the release $1 names (above)"; exit 2; }
COMMIT=$(sed -n 's/^RELEASE_COMMIT=\([0-9a-f]\{40\}\)$/\1/p' "$RELCOPY")
rm -f "$RELCOPY"
TREE=$(git rev-parse "$COMMIT^{tree}") || { echo "not drilled: couldn't read the release's tree"; exit 2; }
echo "release $COMMIT $TREE"
. "$REPO/deploy/test/drill-lib.sh"
P=${DRILL_PODMAN:-podman}
PORT=${DRILL_PORT:-7720}
URL="http://127.0.0.1:$PORT"
CAPS=(--security-opt no-new-privileges --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add SETUID --cap-add SETGID --cap-add KILL)
drill_init container-drill
DRILL_LAST_LINE=1
# The port, observed into a file (a3-qc2: no pipe in a predicate): 0 free, 1 taken, 2 couldn't look.
port_free() { observe "$W/ss" ss -Hltn "sport = :$PORT" || return 2; [ ! -s "$W/ss" ]; }
port_free || { echo "port $PORT is in use (or couldn't be checked): not starting"; exit 2; }
C="tsqdrill-${RUN_ID}"
# Consult 2 J2: the drill's images have a name of their own, by commit (build.sh --drill); the release's commit is the
# one the image must report (`tensorsquare version`, each point's manifest).
TAG=localhost/tensorsquare-drill:$COMMIT
H200='200 {"ok":true}'
H503='503 {"ok":false}'

# QC-j1-r12-18: every request the drill makes goes to 127.0.0.1 through this one helper, never through a proxy the
# runner's environment names (the throwaway setup token, password and code included).
lc() { curl --noproxy '*' "$@"; }
hz() { lc -s --max-time 6 -o "$W/hz" -w '%{http_code}' "$URL/healthz" 2>/dev/null; echo " $(< "$W/hz")"; }
health_is() { local want=$1 n=${2:-120} i; for i in $(seq 1 "$n"); do [ "$(hz)" = "$want" ] && return 0; sleep 1; done; return 1; }
pid_of() { $P top "$1" user pid args | awk -v u="$2" -v m="$3" '$1==u && $0 ~ m {print $2; exit}'; }
# A signal to one process inside, sent by the image's own node (the image has no kill binary), without the
# container's NODE_OPTIONS (the first case sets a bad one on purpose). Never an empty pid.
sig() { [ -n "$3" ] && $P exec -e NODE_OPTIONS= "$1" /usr/local/bin/node -e 'process.kill(Number(process.argv[1]), "SIG" + process.argv[2])' "$3" "$2"; } # sig <container> <STOP|CONT|KILL> <pid>
# A container on the public port, only once the port is free (a stale one would otherwise answer for this case).
pctr() { port_free || { echo "port $PORT is still taken (or couldn't be checked)"; return 1; }; ctr "$@"; }
# A volume holds nothing: its listing alone (stdout; podman's notes go to stderr), and a failed listing is couldn't-look (rc2-23).
volume_empty() { onvol "$1" 'ls -A /data' > "$W/ls.$1" || { echo "couldn't look: the listing of $1"; return 2; }; [ ! -s "$W/ls.$1" ]; }
# A script run by the image's own node, from a file (never an argument): as root, or as the Square's user with --user.
node_in() { local c=$1 f=$2; shift 2; $P exec -i -e NODE_OPTIONS= "$@" "$c" /usr/local/bin/node - < "$f"; }
exit_is() { [ "$(exitcode "$1")" = "$2" ]; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=new Function("o","return o."+process.argv[1])(JSON.parse(s));process.stdout.write(v===undefined?"":String(v))})' "$1"; }
totp() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=require("crypto");const A="ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";let b="";for(const ch of s.trim().replace(/=+$/,""))b+=A.indexOf(ch).toString(2).padStart(5,"0");const k=Buffer.from(b.match(/.{8}/g).map(x=>parseInt(x,2)));const t=Buffer.alloc(8);t.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));const h=c.createHmac("sha1",k).update(t).digest();const o=h[19]&15;console.log(String((h.readUInt32BE(o)&0x7fffffff)%1e6).padStart(6,"0"))})'; }
next_window() { sleep $(( 31 - $(date +%s) % 30 )); }
secret_file_of() { grep -oE '/data/keys/[a-z-]+-[0-9]{8}T[0-9]{6}-[0-9a-f]{8}\.txt' "$1" | head -1; }
# HTTP as a browser on this Square's page: body file, then the status. Headers that carry a secret come from files.
echo "{}" > "$W/empty"
post() { lc -s --max-time 30 -o "$W/r" -w '%{http_code}' -X POST -H 'content-type: application/json' -H "origin: $URL" "${@:3}" --data-binary "@$2" "$URL$1"; }

if [ -z "${DRILL_NO_BUILD:-}" ]; then
  t=$(date +%s)
  # I1: through the one build script, from the commit's own files.
  ENGINE="$P" BUILDAH_ISOLATION=chroot sh deploy/container/build.sh --drill "$COMMIT" > "$W/build.log" 2>&1 || { echo "FAIL  build"; tail -30 "$W/build.log"; exit 1; }
  note "image built in $(( $(date +%s) - t )) s: $TAG"
fi

# ---- A2: the image ----
# I1: the engine's own ignore file (the commit's .dockerignore, with the real engine) lets the packaged paths through and
# keeps planted private files out: a Bank backup, nested Bank keys, data under playbooks, a recovery point, runtime data.
context_allow_list() {
  local d="$W/ctx"; rm -rf "$d"; mkdir -p "$d"
  git -C "$REPO" show "$COMMIT:.dockerignore" > "$d/.dockerignore" || { echo "couldn't look: .dockerignore"; return 2; }
  local f
  for f in package.json LICENSE RELEASE DRILL apps/x/src/a.ts bank/apps/server/src/b.ts bank/playbooks/p.md deploy/container/supervisor.mjs \
    bank/x.tbbk bank/keys/vault.key bank/playbooks/data/s recovery/p.tar.gpg apps/x/data/square.db .env docs/a.md \
    deploy/install.sh deploy/container/test/t.mjs node_modules/m/i.js apps/x/test/a.test.ts dev/d.ps1 \
    bank/x.pem apps/x/history-keys.json apps/x/recovery-key-once tensorsquare-sq-recovery-key.txt \
    tensorsquare-sq-bak_1.json.gz apps/x/exp_01h.json.gz owner-invite-20261124T0100-ab12.txt owner-reset-20261124T0100-ab12.txt apps/x/s.db-wal apps/x/s.db-shm apps/x/secrets/s apps/x/backups/b apps/x/custody/c; do
    mkdir -p "$d/$(dirname "$f")"; echo x > "$d/$f"
  done
  printf 'FROM %s\nCOPY . /ctx/\n' "$TAG" > "$W/ctx.Dockerfile"
  $P build --isolation=chroot -q -f "$W/ctx.Dockerfile" -t "$TAG-ctx-$RUN_ID" "$d" > "$W/ctx.log" 2>&1 || { tail -5 "$W/ctx.log"; return 1; }
  local got=0
  $P run --rm --label "$LABEL" --log-driver k8s-file --entrypoint find "$TAG-ctx-$RUN_ID" /ctx -type f > "$W/ctx.got" || got=2
  # QC-j1-r6-27: the context image goes whatever the look returned, and its removal is checked.
  $P rmi "$TAG-ctx-$RUN_ID" > /dev/null || { echo "couldn't remove $TAG-ctx-$RUN_ID"; return 1; }
  [ "$got" = 0 ] || return 2
  sort "$W/ctx.got" > "$W/ctx.sorted"
  printf '%s\n' /ctx/DRILL /ctx/LICENSE /ctx/RELEASE /ctx/apps/x/src/a.ts /ctx/bank/apps/server/src/b.ts /ctx/bank/playbooks/p.md /ctx/deploy/container/supervisor.mjs /ctx/package.json | sort > "$W/ctx.want"
  cmp -s "$W/ctx.want" "$W/ctx.sorted" || { diff "$W/ctx.want" "$W/ctx.sorted" | head -20; return 1; }
}
check i1.context.allow-list context_allow_list
image_contents() {
  $P run --rm --label "$LABEL" --log-driver k8s-file --entrypoint sh "$TAG" -c 'find /app \( -path "*/node_modules" -o -path /app/bank/playbooks \) -prune -o \( -name "*.ts" -o -name "*.test.*" -o -name "*.ps1" -o -name "*.md" -o -name "*.example" \) -print | head -5; for p in /app/dev /app/docs /app/_review /app/e2e /app/README.md /app/apps/square-server/src /app/bank/docs /app/deploy/systemd /app/deploy/install.sh /app/deploy/test /app/deploy/container/cli.sh; do [ -e $p ] && echo "PRESENT $p"; done; ls /app/node_modules/.pnpm | grep -ciE "^(typescript|vite|vitest|@vitejs)@"; echo listed' > "$W/contents" || { echo "couldn't look: the image listing"; return 2; }
  found listed "$W/contents" || return 2
  grep -qE 'PRESENT|\.ts$|\.test\.|\.ps1$|\.md$|\.example$' "$W/contents"; [ $? = 1 ]
}
no_build_deps() { [ "$(tail -2 "$W/contents" | head -1)" = 0 ]; }
check a2.image.only-what-runs image_contents
check a2.image.no-build-dependencies no_build_deps
# The licence travels with the image (Apache-2.0: the LICENSE and NOTICE files in /app).
image_licence() { $P run --rm --label "$LABEL" --log-driver k8s-file --entrypoint sh "$TAG" -c 'test -s /app/LICENSE && test -s /app/NOTICE'; }
check a2.image.licence image_licence

# ---- A2: first start, files, processes, listeners ----
V1="$C-main"; volume "$V1"
pctr "$C-1" "$V1" -p "127.0.0.1:$PORT:8080" --umask 0077 -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" -e NODE_OPTIONS='--require /nonexistent/hook.js' || { echo "FAIL  start"; exit 1; }
check a2.start.healthy-on-empty-volume health_is "$H200" 150
first_start_logged() { in_log "$C-1" 'keys made' && in_log "$C-1" 'first start complete'; }
check a2.start.keys-databases-record first_start_logged
start_order() { [ "$(logs_of "$C-1" | grep '"msg":"started"' | sed -n 's/.*"process":"\([a-z]*\)".*/\1/p' | tr '\n' ' ')" = 'square bank worker ' ]; }
check a2.start.square-first start_order
check a2.start.image-healthcheck $P healthcheck run "$C-1"
# A4 (H1): a host's own health check arrives under its own name (Railway: healthcheck.railway.app); only /healthz answers it.
any_host_health() { [ "$(lc -s --max-time 6 -o "$W/hzh" -w '%{http_code}' -H 'Host: healthcheck.railway.app' "$URL/healthz")" = 200 ] && [ "$(< "$W/hzh")" = '{"ok":true}' ] && [ "$(lc -s --max-time 6 -o /dev/null -w '%{http_code}' -H 'Host: healthcheck.railway.app' "$URL/api/v1/session")" = 403 ]; }
check a4.health.any-host any_host_health
file_modes() {
  $P exec "$C-1" sh -c 'cd /data && stat -c "%n %U %G %a" keys/* recovery square/secrets/* square/data/*.db bank/data/*.db square/custody/segments square/custody/checkpoints' > "$W/files"
  cat "$W/files"
  [ "$(grep -c '^keys/.* root root 400$' "$W/files")" = 6 ] && grep -q '^keys/recovery.key root root 400$' "$W/files" && grep -q '^recovery root tsq 750$' "$W/files" &&
    [ "$(grep -c '^square/secrets/[a-z.-]* tsq tsq 400$' "$W/files")" = 4 ] && grep -q '^square/secrets/recovery-key-once tsq tsq 400$' "$W/files" &&
    grep -q '^square/data/square.db tsq ' "$W/files" && grep -q '^bank/data/tensorbank.db tsb ' "$W/files" && grep -q '^square/custody/segments tsq tsq 700$' "$W/files"
}
check a2.files.owners-and-modes file_modes
creds_modes() { $P exec "$C-1" sh -c 'for d in /dev/shm/tensorsquare-*/*; do stat -c "%n %U %G %a" $d $d/*; done' > "$W/creds"; [ -s "$W/creds" ] || return 2; grep -vE ' root (tsq|tsb) (750|440)$' "$W/creds"; [ $? = 1 ]; }
check a2.files.credentials creds_modes
processes() {
  $P top "$C-1" user pid args > "$W/top"; cat "$W/top"
  grep -qE '^root .*supervisor\.mjs' "$W/top" && grep -qE '^tsq .*square-server/dist/main\.js' "$W/top" && grep -qE '^tsq .*worker/dist/main\.js' "$W/top" && grep -qE '^tsb .*dist/main\.js' "$W/top"
}
check a2.processes.users processes
listeners() { $P exec "$C-1" env -u NODE_OPTIONS /usr/local/bin/node -e 'const fs=require("fs");for(const f of ["/proc/net/tcp","/proc/net/tcp6"])for(const l of fs.readFileSync(f,"utf8").trim().split("\n").slice(1)){const[,local,,st]=l.trim().split(/\s+/);if(st!=="0A")continue;const[a,p]=local.split(":");console.log(`${a} ${parseInt(p,16)}`)}' | sort; }
listeners_ok() { listeners > "$W/listen"; [ "$(tr '\n' ' ' < "$W/listen")" = '00000000 8080 0100007F 7421 0100007F 7422 ' ]; }
check a2.listeners.only-three listeners_ok

# ---- A2: secrets never printed ----
secret_case() { # secret_case <output file>: only a file name printed; the file root's, 0600, holding the link
  local f; f=$(secret_file_of "$1")
  [ -n "$f" ] || return 1
  grep -qE '#[A-Za-z0-9_-]{20,}' "$1"; [ $? = 1 ] || return 1
  [ "$($P exec "$C-1" stat -c '%U %a' "$f")" = 'root 600' ] || return 1
  $P exec "$C-1" cat "$f" | grep -oE '#[A-Za-z0-9_-]{20,}' | head -1 | tr -d '#' > "$W/token"
  $P exec "$C-1" rm "$f"
  [ -s "$W/token" ]
}
invite_main_command() { $P run --rm -t --init --label "$LABEL" --log-driver k8s-file -v "$V1:/data" "${CAPS[@]}" -e TS_PUBLIC_URL="$URL" "$TAG" cli owner:invite > "$W/out1" 2>&1; secret_case "$W/out1"; }
invite_job_entrypoint() { $P run --rm --init --label "$LABEL" --log-driver k8s-file -v "$V1:/data" "${CAPS[@]}" -e TS_PUBLIC_URL="$URL" --entrypoint /usr/local/bin/tensorsquare "$TAG" owner:invite > "$W/out2" 2>&1; secret_case "$W/out2"; }
invite_exec() { $P exec "$C-1" tensorsquare owner:invite > "$W/out3" 2>&1; secret_case "$W/out3"; }
check a2.secrets.main-command-init-terminal invite_main_command
check a2.secrets.job-entrypoint invite_job_entrypoint
check a2.secrets.exec invite_exec
no_link_in_log() { observe "$W/log1" $P logs "$C-1" || return 2; none_of "$W/token" "$W/log1"; }
check a2.secrets.no-link-in-log no_link_in_log
no_key_in_log() {
  observe "$W/keys.raw" $P exec "$C-1" sh -c 'cat /data/keys/*.key /data/square/secrets/seal.key' || return 2
  sed 's/=*$//' "$W/keys.raw" > "$W/keys.sed" && grep -v '^$' "$W/keys.sed" > "$W/keys"; rm -f "$W/keys.raw" "$W/keys.sed"
  observe "$W/log1" $P logs "$C-1" || return 2
  none_of "$W/keys" "$W/log1"
}
check a2.secrets.no-key-in-log no_key_in_log
rm -f "$W/keys"
owner_create_refused() { $P exec "$C-1" tensorsquare owner:create < /dev/null > "$W/create" 2>&1; grep -q 'available in the container: it asks for a password' "$W/create"; }
check a2.cli.owner-create-refused owner_create_refused
no_secret_file() { [ "$($P exec "$C-1" sh -c 'ls /data/keys | grep -c txt')" = 0 ]; }
check a2.cli.no-secret-file-left no_secret_file
worker_once_refused() { ! $P exec "$C-1" tensorsquare worker:once > /dev/null 2>&1; }
bank_verbs_listed() { ! $P exec "$C-1" tensorsquare bank backup:run > /dev/null 2>&1; }
after_restore_refused() { ! $P exec "$C-1" tensorsquare backup:after-restore --started 2026-01-01T00:00:00Z > /dev/null 2>&1; }
check a2.cli.worker-once-refused worker_once_refused
check a2.cli.bank-verbs-listed bank_verbs_listed
check a3.cli.after-restore-refused after_restore_refused

# ---- A2: one container per volume ----
second_refused() { ctr "$C-2" "$V1" -e TS_PUBLIC_URL="$URL"; stopped "$C-2"; exit_is "$C-2" 1 && in_log "$C-2" 'another container is already running'; }
check a2.lock.second-container-refused second_refused
check a2.lock.first-still-healthy health_is "$H200" 10

# ---- A3: the owner, an agent, a point, the owner's download ----
owner_and_agent() {
  $P exec "$C-1" tensorsquare owner:invite > "$W/inv" 2>&1
  local f; f=$(secret_file_of "$W/inv"); [ -n "$f" ] || return 1
  $P exec "$C-1" cat "$f" | grep -oE '#[A-Za-z0-9_-]{20,}' | head -1 | tr -d '#' > "$W/token"; $P exec "$C-1" rm "$f"
  printf '{"token":"%s"}' "$(cat "$W/token")" > "$W/b"
  [ "$(post /api/v1/setup/begin "$W/b")" = 200 ] || return 1
  json totp_secret < "$W/r" > "$W/secret"
  printf '{"token":"%s","username":"drillowner","password":"a made-up passphrase 1","code":"%s"}' "$(cat "$W/token")" "$(totp < "$W/secret")" > "$W/b"
  [ "$(post /api/v1/setup/finish "$W/b")" = 200 ] || return 1
  next_window
  printf '{"password":"a made-up passphrase 1","code":"%s"}' "$(totp < "$W/secret")" > "$W/b"
  [ "$(post /api/v1/session "$W/b" -c "$W/jar")" = 200 ] || return 1
  printf 'x-csrf-token: %s\n' "$(json csrf < "$W/r")" > "$W/csrf.h"
  echo '{"name":"Drill agent","vendor":"example"}' > "$W/b"
  [ "$(post /api/v1/agents "$W/b" -b "$W/jar" -H "@$W/csrf.h")" = 200 ] || return 1
  json 'agent.id' < "$W/r" > "$W/agent"
  printf 'authorization: Bearer %s\n' "$(json key < "$W/r")" > "$W/agent.h"
  echo '{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"id":"none"}}' > "$W/rpc"
}
agent_status() { local AGENT; read -r AGENT < "$W/agent"; lc -s --max-time 10 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "@$W/agent.h" --data-binary "@$W/rpc" "$URL/a2a/agents/$AGENT"; }
agent_works() { local s; s=$(agent_status); [ "$s" != 401 ] && [ "$s" != 000 ] && [ -n "$s" ]; }
check a3.owner.setup-signin-agent owner_and_agent
check a3.owner.agent-key-works agent_works
# A4 (H5): the image includes TensorHall, on for the owner.
hall_on() { [ "$(lc -s --max-time 10 -o "$W/hall" -w '%{http_code}' -b "$W/jar" "$URL/api/v1/hall/overview")" = 200 ] && grep -q '"needs"' "$W/hall"; }
check a4.hall.on-in-image hall_on
# J1: the container's custody is the host's (B4's honest wording), never "development custody".
custody_host() {
  [ "$(lc -s --max-time 10 -o "$W/settings" -w '%{http_code}' -b "$W/jar" "$URL/api/v1/settings")" = 200 ] && [ "$(json 'custody.kind' < "$W/settings")" = host ] || return 1
  case "$(json 'custody.label' < "$W/settings")" in 'Signed history stored on this host'*) return 0 ;; *) return 1 ;; esac
}
check j1.custody.stored-on-this-host custody_host
# I2: one release identity. The image reports the commit it was built from: its label and `tensorsquare version`, in
# the form deploy/preflight.sh --running reads.
release_identity() {
  $P exec "$C-1" tensorsquare version > "$W/version" 2>&1 || return 1
  [ "$(sed -n 's/^commit //p' "$W/version")" = "$COMMIT" ] && [ "$(sed -n 's/^image //p' "$W/version")" = "$TAG" ]
}
check i2.release.version-is-the-build-commit release_identity
# Consult 2 J2: a drill build makes the drill's name only: no production name for this commit, and no :latest made now.
drill_name_only() { # the image the drill built names itself the drill's (build.test.mjs holds one tag per build)
  [ "$(sed -n 's/^image //p' "$W/version")" = "localhost/tensorsquare-drill:$COMMIT" ]
}
check j2.image.drill-name-only drill_name_only
# What a restore must bring back (rc2-21, the minimum evidence list): a Bank record and a stored credential, made through
# the routes; and a Road, written into the Square's database as a peer's proposal would leave it (no second Square here).
seed_restorable() {
  printf '{"title":"Drill note","body_md":"Made-up text for the drill."}' > "$W/b"
  case "$(post /bank/api/records "$W/b" -b "$W/jar" -H "@$W/csrf.h")" in 200 | 201) ;; *) echo "the Bank record was refused: $(head -c 300 "$W/r")"; return 1 ;; esac
  printf '{"provider":"model","name":"Drill model","config":{"base_url":"https://models.example.com/v1","models":["m1"],"budget":{"calls_per_day":5,"tokens_per_day":1000,"max_tokens_per_call":50}},"capabilities":{"call":"off"},"agents":[]}' > "$W/b"
  [ "$(post /api/v1/connections "$W/b" -b "$W/jar" -H "@$W/csrf.h")" = 200 ] || { echo "the connection was refused: $(head -c 300 "$W/r")"; return 1; }
  json 'connection.id' < "$W/r" > "$W/conn"
  printf '{"name":"api_key"}' > "$W/b"
  local cid; read -r cid < "$W/conn"
  [ "$(post "/api/v1/connections/$cid/secret-link" "$W/b" -b "$W/jar" -H "@$W/csrf.h")" = 200 ] || { echo "no entry link: $(head -c 300 "$W/r")"; return 1; }
  json url < "$W/r" > "$W/link"
  printf '{"token":"%s","value":"sk-drill-0123456789abcdef"}' "$(cut -d'#' -f2 < "$W/link")" > "$W/b"; rm -f "$W/link"
  [ "$(post /api/v1/secret-entry "$W/b" -b "$W/jar" -H "@$W/csrf.h")" = 200 ] || { echo "the secret entry was refused (status only)"; return 1; }
  cat > "$W/seed-road.js" <<'JS'
const D = require(require.resolve('better-sqlite3', { paths: ['/app/apps/square-server'] }));
const db = new D('/data/square/data/square.db');
const t = new Date().toISOString();
db.prepare("INSERT INTO roads (id, label, peer_origin, peer_key, peer_did, peer_name, peer_road_id, local_approved_at, peer_approved_at, state, settings, created_at, updated_at) VALUES ('rod_drill000000000000000000000', 'Drill partner', 'https://peer.example', 'k-drill-peer-key-000000000000000', 'did:web:peer.example', 'Peer Square', 'rod_there', ?, ?, 'open', ?, ?, ?)")
  .run(t, t, JSON.stringify({ expose: [], accept: 'all', verbs: ['message.ask', 'message.reply'], mediation: 'pass_through', per_min: 30 }), t, t);
// The connection as a passing test leaves it (no model answers here): connected, so the restore's change is shown (rc3-14).
if (db.prepare("UPDATE connections SET status = 'connected' WHERE name = 'Drill model'").run().changes !== 1) process.exit(1);
db.close();
JS
  node_in "$C-1" "$W/seed-road.js" --user 10001
}
check a3.owner.seed-bank-credential-road seed_restorable
point_now() {
  # QC-j1-r17-23: the run's exit 0 is required before its name is read (point_named).
  local rc; $P exec "$C-1" tensorsquare recovery:now > "$W/point" 2>&1; rc=$?
  PT=$(point_named "$rc" "$W/point") || { note "recovery:now exited $rc, or named no point: $(tail -c 300 "$W/point" | tr '\n' ' ')"; return 1; }
  echo "$PT" > "$W/pt"
}
check a3.point.recovery-now point_now
# J1: a pinned point (before an upgrade) is kept apart from the rotation; an ordinary point after it leaves it be.
pinned_point() {
  # J-r14-drill-pin (j1-r15): each step says what it saw when it fails.
  local rc f mode names
  $P exec "$C-1" tensorsquare recovery:now --pin > "$W/pin" 2>&1; rc=$?
  # QC-j1-r16-22: the pin run's exit 0 is required before its name is read.
  f=$(pinned_named "$rc" "$W/pin") || { note "step 1, recovery:now --pin exited $rc, or named no pinned point: $(tail -c 300 "$W/pin" | tr '\n' ' ')"; return 1; }
  $P exec "$C-1" tensorsquare recovery:now > "$W/pin2" 2>&1 || { note "step 2, the ordinary point after it failed: $(tail -c 300 "$W/pin2" | tr '\n' ' ')"; return 1; }
  mode=$($P exec "$C-1" stat -c '%U %G %a' "$f" 2>&1)
  [ "$mode" = 'root tsq 440' ] || { note "step 3, $f is '$mode', not 'root tsq 440'"; return 1; }
  lc -s --max-time 20 -b "$W/jar" -o "$W/plist" "$URL/api/v1/recovery" || { note "step 4, the owner's recovery list couldn't be read (lc exit $?)"; return 1; }
  names=$(json 'points.filter((p) => p.pinned).map((p) => p.name).join()' < "$W/plist")
  [ "$names" = "$(basename "$f")" ] || { note "step 5, the list's pinned points are '$names', not '$(basename "$f")' alone"; return 1; }
}
check j1.point.pinned-kept pinned_point
PT=""; read -r PT < "$W/pt"
point_sealed_mode() { [ "$($P exec "$C-1" stat -c '%U %G %a' "$PT")" = 'root tsq 440' ]; }
check a3.point.sealed-file-mode point_sealed_mode
$P exec "$C-1" cat "$PT" > "$W/bundle" 2>/dev/null
$P exec "$C-1" cat /data/keys/recovery.key > "$W/key" 2>/dev/null
bundle_unreadable() { [ -s "$W/bundle" ] && ! grep -qa 'tensorsquare-recovery-bundle' "$W/bundle" && ! grep -qa 'drillowner' "$W/bundle"; }
check a3.point.nothing-readable bundle_unreadable
# I2: each point's manifest names the commit its image was built from.
cat > "$W/mcommit.mjs" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { openSealed } from '/app/deploy/container/recovery.mjs';
const d = fs.mkdtempSync('/tmp/mcommit-');
openSealed(process.argv[2], process.argv[3], d);
process.stdout.write(String(JSON.parse(fs.readFileSync(path.join(d, 'bundle-manifest.json'), 'utf8')).commit));
JS
point_commit() {
  $P run --rm --label "$LABEL" --log-driver k8s-file -v "$W/bundle:/in:ro" -v "$W/key:/k:ro" -v "$W:/out" --entrypoint /usr/local/bin/node "$TAG" /out/mcommit.mjs /in /k > "$W/mcommit" || return 1
  [ "$(< "$W/mcommit")" = "$COMMIT" ]
}
check i2.point.records-the-commit point_commit
listed() { lc -s --max-time 20 -b "$W/jar" -o "$W/rlist" "$URL/api/v1/recovery"; grep -q "$(basename "$PT")" "$W/rlist"; }
download_same() { lc -s --max-time 120 -b "$W/jar" -o "$W/dl" "$URL/api/v1/recovery/points/$(basename "$PT")"; cmp -s "$W/dl" "$W/bundle"; }
key_once() {
  local a b
  a=$(post /api/v1/recovery/key "$W/empty" -b "$W/jar" -H "@$W/csrf.h"); json key < "$W/r" > "$W/dlkey"; echo >> "$W/dlkey"
  b=$(post /api/v1/recovery/key "$W/empty" -b "$W/jar" -H "@$W/csrf.h")
  [ "$a" = 200 ] && [ "$b" = 409 ] && cmp -s "$W/dlkey" "$W/key" && ! $P exec "$C-1" test -e /data/square/secrets/recovery-key-once
}
check a3.download.listed listed
check a3.download.point-byte-identical download_same
check a3.download.key-once key_once
rm -f "$W/dl" "$W/dlkey"

# ---- A2: health follows each part ----
health_bank() { local p; p=$(pid_of "$C-1" tsb 'dist/main'); sig "$C-1" STOP "$p"; health_is "$H503" 10; local r=$?; sig "$C-1" CONT "$p"; [ $r = 0 ] && health_is "$H200" 30; }
health_worker() { local p; p=$(pid_of "$C-1" tsq worker); sig "$C-1" STOP "$p"; health_is "$H503" 90; local r=$?; sig "$C-1" CONT "$p"; [ $r = 0 ] && health_is "$H200" 60; }
health_logged() { in_log "$C-1" '"part":"worker"' && in_log "$C-1" '"part":"bank"' && in_log "$C-1" 'health: back'; }
check a2.health.bank-frozen-then-back health_bank
check a2.health.worker-frozen-then-back health_worker
check a2.health.parts-named-in-log health_logged

# ---- A2: containment when the Square ends ----
containment() {
  local base; base=$(exec_ms "$C-1") || return 2
  ($P exec --user 10002 "$C-1" /bin/sleep 300 > /dev/null 2>&1; echo "$? $(mono_ms)" > "$W/bankcli") &
  sleep 2
  sig "$C-1" STOP "$(pid_of "$C-1" tsq worker)"
  # QC-j1-r14-16: the Bank user's exec is still there at the kill, or this shows nothing.
  still_running "$W/bankcli" || { echo "couldn't look: the Bank user's exec ended before the kill"; return 2; }
  local t0 tk; t0=$(mono_ms)
  # QC-j1-r15-19: looked at again after t0; and only an exec that ended after the kill returned (less one empty exec's
  # time) counts.
  still_running "$W/bankcli" || { echo "couldn't look: the Bank user's exec ended before the kill"; return 2; }
  sig "$C-1" KILL "$(pid_of "$C-1" tsq square-server)"; tk=$(mono_ms)
  stopped "$C-1"; wait
  local code end; read -r code end < "$W/bankcli"
  after_the_kill "$end" "$tk" "$base" || { echo "couldn't look: the Bank user's exec ended before the kill returned"; return 2; }
  local ms=$(( end - t0 ))
  note "the Bank-user exec ended $ms ms after the Square (exit $code; bound $(contain_bound "$base") ms: 1000 + 3 x an empty exec now, $base ms)"
  exit_is "$C-1" 1 && in_log "$C-1" '"process":"square"' && in_log "$C-1" '"process":"bank","code":null,"signal":"SIGKILL"' && ended_in_time "$code" "$ms" "$base"
}
check a2.containment.square-ends-bank-ends containment
restart_same() { $P start "$C-1" > /dev/null; health_is "$H200" 150 && listeners > "$W/listen2" && cmp -s "$W/listen" "$W/listen2"; }
check a2.containment.restart-healthy-same-listeners restart_same
public_port_is_square() { [ "$(lc -s --max-time 5 -o "$W/session" -w '%{http_code}' "$URL/api/v1/session")" = 200 ] && grep -q '"authenticated":false' "$W/session"; }
check a2.containment.public-port-is-square public_port_is_square
clean_stop() {
  local t0; t0=$(date +%s); $P stop -t 30 "$C-1" > /dev/null; local took=$(( $(date +%s) - t0 ))
  [ "$took" -le 12 ] && exit_is "$C-1" 0 && [ "$(logs_of "$C-1" | grep '"msg":"process stopped"' | tail -3 | sed -n 's/.*"process":"\([a-z]*\)".*/\1/p' | tr '\n' ' ')" = 'bank worker square ' -o "$(logs_of "$C-1" | grep '"msg":"process stopped"' | tail -3 | sed -n 's/.*"process":"\([a-z]*\)".*/\1/p' | tr '\n' ' ')" = 'worker bank square ' ]
}
check a2.stop.clean-square-last clean_stop
one_first_start() { [ "$(logs_of "$C-1" | grep -c 'keys made')" = 1 ] && [ "$(logs_of "$C-1" | grep -c 'first start complete')" = 1 ]; }
check a2.stop.no-second-first-start one_first_start
loop_never_held() { not_in_log "$C-1" "loop was held up"; }
check a3.loop.never-held-up loop_never_held

# ---- A3 (class L): containment while a point is being made ----
VL="$C-load"; volume "$VL"
load_setup() {
  pctr "$C-L" "$VL" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150 && $P stop -t 30 "$C-L" > /dev/null || return 1
  # A large original, so that making a point takes some seconds (named by its own hash, as the Square names them).
  onvol "$VL" 'set -e; d=/data/square/data/artifacts; mkdir -p $d; head -c 400000000 /dev/urandom > $d/big; h=$(sha256sum $d/big | cut -c1-64); mkdir -p $d/${h%${h#??}}; mv $d/big $d/${h%${h#??}}/$h; chown -R 10001:10001 $d' > /dev/null
}
check a3.load.setup load_setup
$P rm -f "$C-L" > /dev/null 2>&1
pctr "$C-L" "$VL" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" -e TS_RECOVERY_FIRST_SEC=5
point_now() { observe "$W/top-L" $P top "$C-L" args || return 2; found point.mjs "$W/top-L"; }
point_running() { local i; for i in $(seq 1 60); do point_now && return 0; sleep 1; done; return 1; }
contained_under_load() {
  health_is "$H200" 150 && point_running || return 1
  # The baseline under the same load (the point is sealing), measured before the Bank user's exec starts.
  local base; base=$(exec_ms "$C-L") || return 2
  sleep 3
  ($P exec --user 10002 "$C-L" /bin/sleep 300 > /dev/null 2>&1; echo "$? $(mono_ms)" > "$W/bankcli2") &
  sleep 1
  # Still sealing at the moment of the kill (QC-a3-rc-27), or this case shows nothing about class L.
  point_now || { echo "couldn't look: the point had ended before the kill"; return 2; }
  still_running "$W/bankcli2" || { echo "couldn't look: the Bank user's exec ended before the kill"; return 2; }
  local t0 tk; t0=$(mono_ms)
  still_running "$W/bankcli2" || { echo "couldn't look: the Bank user's exec ended before the kill"; return 2; }
  sig "$C-L" KILL "$(pid_of "$C-L" tsq square-server)"; tk=$(mono_ms)
  stopped "$C-L"; wait
  local code end; read -r code end < "$W/bankcli2"
  after_the_kill "$end" "$tk" "$base" || { echo "couldn't look: the Bank user's exec ended before the kill returned"; return 2; }
  local ms=$(( end - t0 ))
  note "under load, the Bank-user exec ended $ms ms after the Square (exit $code; bound $(contain_bound "$base") ms: 1000 + 3 x an empty exec now, $base ms)"
  exit_is "$C-L" 1 && ended_in_time "$code" "$ms" "$base" && not_in_log "$C-L" "loop was held up"
}
check a3.load.containment-while-point-runs contained_under_load
# Whatever happened above, the port is free for the cases after (a container left running would answer for them).
$P rm -f "$C-L" > /dev/null 2>&1

# ---- A2: a forced stop is a failure ----
VS="$C-stop"; volume "$VS"
forced_stop() {
  pctr "$C-f" "$VS" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150 || return 1
  sig "$C-f" STOP "$(pid_of "$C-f" tsb 'dist/main')"
  $P stop -t 45 "$C-f" > /dev/null
  exit_is "$C-f" 1 && in_log "$C-f" 'did not stop in time'
}
check a2.stop.forced-is-failure forced_stop
$P rm -f "$C-f" > /dev/null 2>&1

# ---- A2: volumes refused and left exactly as they were (full manifests) ----
manifest "$V1" "$W/baseline"
baseline_complete() { grep -q ' ./keys/manifest.json $' "$W/baseline" && grep -q ' ./square/data/square.db $' "$W/baseline" && grep -q ' ./bank/data/tensorbank.db $' "$W/baseline" && grep -q '^d .* ./square/custody/segments $' "$W/baseline"; }
check a2.volumes.baseline-complete baseline_complete
start_refused() { ctr "$1" "$2" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL"; stopped "$1"; }
vcase() { # vcase <slug> <change> <want text> <absent path or ->
  local name="$C-$1" v="$C-v$1"
  volume "$v"
  $P run --rm --label "$LABEL" --log-driver k8s-file -v "$V1:/from:ro" -v "$v:/data" --entrypoint sh "$TAG" -c 'cp -a /from/. /data/' > /dev/null 2>&1 || return 1
  onvol "$v" "set -e; $2" > /dev/null 2>&1 || return 1
  unchanged "$v" start_refused "$name" "$v" || return 1
  exit_is "$name" 1 && in_log "$name" "$3" && not_in_log "$name" 'keys made' || return 1
  [ "$4" = - ] && return 0
  manifest "$v" "$W/after-$1" || return 2
  found " ./$4 " "$W/after-$1"; case $? in 1) return 0 ;; 0) return 1 ;; *) return 2 ;; esac
}
check a2.volumes.missing-key vcase k1 'rm /data/keys/vault.key' 'keys/vault.key: missing' keys/vault.key
check a2.volumes.missing-square-db vcase k2 'rm /data/square/data/square.db*' 'square/data/square.db: missing' square/data/square.db
check a2.volumes.missing-history-db vcase k3 'rm /data/square/data/history.db*' 'square/data/history.db: missing' square/data/history.db
check a2.volumes.missing-bank-db vcase k4 'rm /data/bank/data/tensorbank.db*' 'bank/data/tensorbank.db: missing' bank/data/tensorbank.db
check a2.volumes.malformed-key vcase k5 'chmod 600 /data/square/secrets/seal.key && echo QUJD > /data/square/secrets/seal.key && chmod 400 /data/square/secrets/seal.key' 'square/secrets/seal.key: not a valid key of its kind' -
check a2.volumes.missing-custody vcase k6 'rm -r /data/square/custody' 'square/custody: not a folder' square/custody
check a2.volumes.missing-record vcase k7 'rm /data/keys/manifest.json' 'no record of a completed first start' keys/manifest.json
check a2.volumes.emptied-database vcase k8 'rm -f /data/square/data/history.db-wal /data/square/data/history.db-shm && : > /data/square/data/history.db' 'square/data/history.db: not a database this Square made' -
check a2.volumes.missing-segments vcase k9 'rm -r /data/square/custody/segments' 'square/custody/segments: not a folder' square/custody/segments
check a3.volumes.missing-recovery-key vcase k13 'rm /data/keys/recovery.key' 'keys/recovery.key: missing' keys/recovery.key
# A different valid recovery key (a3-qc2, class K2): the first-start record names the key, so every start refuses it.
check a3.volumes.changed-recovery-key vcase k14 'chmod 600 /data/keys/recovery.key && head -c 32 /dev/urandom | base64 > /data/keys/recovery.key && chmod 400 /data/keys/recovery.key' "keys/recovery.key: not the key this Square's points are sealed under" -
used_volume() { local v="$C-vk10"; volume "$v"; onvol "$v" 'mkdir -p /data/square/data/backups && echo x > /data/square/data/backups/old.tar' > /dev/null; unchanged "$v" start_refused "$C-k10" "$v" && exit_is "$C-k10" 1 && in_log "$C-k10" 'no record of a completed first start'; }
check a2.volumes.used-without-record used_volume
keys_only_wrong() { local v="$C-vk11"; volume "$v"; onvol "$v" 'set -e; chmod 755 /data; mkdir -m 700 /data/keys; head -c 32 /dev/urandom | base64 > /data/keys/bank-backup.key; chmod 400 /data/keys/bank-backup.key; mkdir /data/keys/vault.key' > /dev/null; unchanged "$v" start_refused "$C-k11" "$v" && exit_is "$C-k11" 1 && in_log "$C-k11" 'keys: holds something other than its keys'; }
check a2.volumes.keys-only-wrong-entry keys_only_wrong
keys_only_resumes() { local v="$C-vk12"; volume "$v"; onvol "$v" 'set -e; mkdir -m 700 /data/keys; head -c 32 /dev/urandom | base64 > /data/keys/vault.key; chmod 400 /data/keys/vault.key' > /dev/null; pctr "$C-k12" "$v" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150; local r=$?; $P stop -t 30 "$C-k12" > /dev/null; return $r; }
check a2.volumes.keys-only-starts-over keys_only_resumes

# ---- A2: settings refused before the volume is touched, values never echoed ----
setting_refused() { # setting_refused <n> <VAR=value> <want> [podman args...]
  local v="$C-vs$1" name="$C-s$1" var=$2 want=$3; shift 3; volume "$v"
  if [ "${var%%=*}" = TS_PUBLIC_URL ]; then ctr "$name" "$v" -e TS_HANDLE=tsqtrial -e "$var" "$@"; else ctr "$name" "$v" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" -e "$var" "$@"; fi
  stopped "$name"
  exit_is "$name" 1 && in_log "$name" "$want" && not_in_log "$name" 'sk-proj' && volume_empty "$v"
}
check a2.settings.public-url-https setting_refused 1 'TS_PUBLIC_URL=http://square.example.org' 'TS_PUBLIC_URL must use https'
check a2.settings.public-url-origin setting_refused 2 'TS_PUBLIC_URL=https://square.example.org/?' 'TS_PUBLIC_URL must be an origin only'
check a2.settings.public-url-parser setting_refused 3 'TS_PUBLIC_URL=https://sk-proj-abcdef.example:99999' 'TS_PUBLIC_URL must be an origin only'
check a2.settings.port setting_refused 4 'PORT=6000' 'PORT must be a port'
check a2.settings.handle setting_refused 5 'TS_HANDLE=Bad Handle sk-proj-abcdef' 'TS_HANDLE must be'
check a2.settings.extra-origins setting_refused 6 'TS_EXTRA_ORIGINS=https://x.example/sk-proj-abcdef' 'TS_EXTRA_ORIGINS must list'
check a2.settings.extra-origins-parser setting_refused 7 'TS_EXTRA_ORIGINS=https://sk-proj-abcdef.example:99999' 'TS_EXTRA_ORIGINS must list'
check a2.settings.trust-proxy setting_refused 8 'TS_TRUST_PROXY=toString' 'TS_TRUST_PROXY must be'
# A4 (H2): the visitor's address header is one of two names, and never beside TS_TRUST_PROXY.
check a4.settings.client-ip-header setting_refused 9 'TS_CLIENT_IP_HEADER=x-forwarded-for' 'TS_CLIENT_IP_HEADER must be'
both_refused() { local v="$C-vs10" name="$C-s10"; volume "$v"; ctr "$name" "$v" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" -e TS_CLIENT_IP_HEADER=x-real-ip -e TS_TRUST_PROXY=1; stopped "$name"; exit_is "$name" 1 && in_log "$name" 'set one, not both' && volume_empty "$v"; }
check a4.settings.client-ip-and-trust-proxy both_refused
# A4 (H3): on Fly, an unset TS_PUBLIC_URL is the app's own address (FLY_APP_NAME, which Fly sets); a bad name is refused.
fly_address() { local v="$C-vfly"; volume "$v"; pctr "$C-fly" "$v" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e FLY_APP_NAME=drill-square && health_is "$H200" 150 && in_log "$C-fly" 'this Square uses its Fly app' && in_log "$C-fly" 'https://drill-square.fly.dev'; local r=$?; $P stop -t 30 "$C-fly" > /dev/null; return $r; }
check a4.settings.fly-address fly_address
check a4.settings.fly-name-refused setting_refused 11 'TS_PUBLIC_URL=' 'FLY_APP_NAME is not an app name' -e FLY_APP_NAME=sk-proj-Bad.Name
# A4 (H4): /data must be a volume. With the engine's defaults and no -v (the image has no VOLUME line, a4-2, as Railway
# and Fly give none), there is no /data, and nothing starts.
no_volume() { # no_volume <name> [podman args...] <image> [args...]: refused, nothing made
  local name=$1; shift
  $P create --log-driver k8s-file --label "$LABEL" --name "$name" "${CAPS[@]}" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" "$@" > /dev/null || return 2
  $P start "$name" > /dev/null; stopped "$name"; exit_is "$name" 1 && in_log "$name" '/data is not a volume' && not_in_log "$name" 'keys made'
}
check a4.volume.missing no_volume "$C-nv1" "$TAG"
# A folder on the container's own disk (made just before the entrypoint, as a host's or a derived image's might be).
check a4.volume.plain-folder no_volume "$C-nv2" --entrypoint /bin/sh "$TAG" -c 'mkdir -m 0755 /data && exec /app/deploy/container/entrypoint.sh'
# A mount held in memory (a4-rc-2): lost at every stop, so no volume either.
check a4.volume.in-memory no_volume "$C-nv3" --tmpfs /data "$TAG"
ipv6() { local v="$C-v6"; volume "$v"; pctr "$C-v6" "$v" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="https://[2001:db8::1]:8443" -e TS_EXTRA_ORIGINS="http://[::1]:$PORT" && health_is "$H200" 150; local r=$?; $P stop -t 30 "$C-v6" > /dev/null; return $r; }
check a2.settings.ipv6-taken ipv6

# ---- A3: restores ----
restore_into() { # restore_into <name> <volume> <key file> [podman args...]: the restore's exit code in LAST_RESTORE
  local name=$1 v=$2 key=$3; shift 3
  $P create --log-driver k8s-file --label "$LABEL" --name "$name" -v "$v:/data" -v "${RESTORE_BUNDLE:-$W/bundle}:/restore/bundle:ro" -v "$key:/restore/key:ro" "${CAPS[@]}" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" "$@" "$TAG" restore > /dev/null || return 1
  $P start "$name" > /dev/null; stopped "$name"
  LAST_RESTORE=$(exitcode "$name")
}
head -c 32 /dev/urandom | base64 > "$W/otherkey"
wrong_key() { local v="$C-rw"; volume "$v"; restore_into "$C-rw" "$v" "$W/otherkey"; [ "$LAST_RESTORE" = 1 ] && in_log "$C-rw" 'does not open with this key' && volume_empty "$v"; }
check a3.restore.wrong-key-leaves-nothing wrong_key
data_volume() { local v="$C-rd"; volume "$v"; onvol "$v" 'mkdir -p /data/square/data && echo x > /data/square/data/old.txt' > /dev/null; unchanged "$v" restore_into "$C-rd" "$v" "$W/key" && [ "$LAST_RESTORE" = 1 ] && in_log "$C-rd" 'This volume holds data'; }
check a3.restore.data-volume-unchanged data_volume
# The Bank's restore runs as its own user beside /restore/key (QC-a3-6): a key others can read is refused, nothing done.
open_key() { local v="$C-ro"; volume "$v"; cp "$W/key" "$W/okey"; chmod 644 "$W/okey"; unchanged "$v" restore_into "$C-ro" "$v" "$W/okey"; local r=$?; rm -f "$W/okey"; [ "$r" = 0 ] && [ "$LAST_RESTORE" = 1 ] && in_log "$C-ro" 'can be read by other users'; }
check a3.restore.key-readable-by-others-refused open_key
# No resume (a3-qc2, class R5). Stopped before putting files in place: no start, and the restore run again starts over
# and completes. Stopped while putting them in place: no start, and every restore refuses that volume, unchanged.
interrupted() { # interrupted <n> <point>
  local v="$C-rh$1"; volume "$v"
  restore_into "$C-rh$1" "$v" "$W/key" -e TS_RESTORE_HALT_AFTER="$2"; [ "$LAST_RESTORE" = 3 ] || return 1
  start_refused "$C-sh$1" "$v"; exit_is "$C-sh$1" 1 && in_log "$C-sh$1" 'did not finish' || return 1
  restore_into "$C-rr$1" "$v" "$W/key"; [ "$LAST_RESTORE" = 0 ] && in_log "$C-rr$1" 'restore complete'
}
stopped_placing() { # stopped_placing <n> <point>
  local v="$C-rh$1"; volume "$v"
  restore_into "$C-rh$1" "$v" "$W/key" -e TS_RESTORE_HALT_AFTER="$2"; [ "$LAST_RESTORE" = 3 ] || return 1
  start_refused "$C-sh$1" "$v"; exit_is "$C-sh$1" 1 && in_log "$C-sh$1" 'did not finish' || return 1
  unchanged "$v" restore_into "$C-rr$1" "$v" "$W/key" || return $?
  [ "$LAST_RESTORE" = 1 ] && in_log "$C-rr$1" 'Keep this volume and restore onto a new one'
}
check a3.restore.interrupted-after-staging interrupted 1 staged
check a3.restore.interrupted-after-sanitizing interrupted 2 sanitized
check a3.restore.stopped-placing-keys-new-volume stopped_placing 3 moved-keys
check a3.restore.stopped-placing-square-new-volume stopped_placing 4 moved-square
rerun_starts() { pctr "$C-hs" "$C-rh2" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150; local r=$?; $P stop -t 30 "$C-hs" > /dev/null; return $r; }
check a3.restore.rerun-after-stop-starts-healthy needs a3.restore.interrupted-after-sanitizing rerun_starts
# Bundle faults (a3-qc2, class R5): a member damaged and the bundle's manifest made to match, so the fault reaches the
# inner checks (and, for db and history, the Square backup's own manifest too). Each is refused, and the volume never
# starts; then the clean bundle on the same volume restores whole.
cat > "$W/fault.mjs" <<'JS'
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openSealed, seal } from '/app/deploy/container/recovery.mjs';
const [bundle, key, out, fault] = process.argv.slice(2);
const d = fs.mkdtempSync('/tmp/fault-');
openSealed(bundle, key, d);
const bm = JSON.parse(fs.readFileSync(path.join(d, 'bundle-manifest.json'), 'utf8'));
const sb = path.join(d, 'square-backup', bm.square_backup);
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
if (fault === 'inner' || fault === 'db') fs.writeFileSync(path.join(sb, 'square.db'), '');
if (fault === 'history') fs.truncateSync(path.join(sb, 'history.db'), Math.floor(fs.statSync(path.join(sb, 'history.db')).size / 2));
if (fault === 'extra') fs.writeFileSync(path.join(sb, 'stray.txt'), 'x');
if (fault === 'db' || fault === 'history') {
  const im = JSON.parse(fs.readFileSync(path.join(sb, 'manifest.json'), 'utf8'));
  im.files = im.files.map((f) => ({ ...f, size: fs.statSync(path.join(sb, f.path)).size, sha256: sha(path.join(sb, f.path)) }));
  fs.writeFileSync(path.join(sb, 'manifest.json'), JSON.stringify(im));
}
const all = [];
const walk = (dir, rel) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(dir, e.name), r); else all.push(r); } };
walk(d, '');
bm.files = all.filter((p) => p !== 'bundle-manifest.json').sort().map((p) => ({ path: p, sha256: sha(path.join(d, p)), bytes: fs.statSync(path.join(d, p)).size }));
fs.writeFileSync(path.join(d, 'bundle-manifest.json'), JSON.stringify(bm, null, 2));
seal(d, key, out);
JS
fault_bundle() { $P run --rm --label "$LABEL" --log-driver k8s-file -v "$W/bundle:/in:ro" -v "$W/key:/k:ro" -v "$W:/out" --entrypoint /usr/local/bin/node "$TAG" /out/fault.mjs /in /k "/out/bundle-$1" "$1"; }
fault_refused() { # fault_refused <fault> <want text> <after: empty|start-refused>
  local v="$C-bf$1"; volume "$v"
  observe "$W/fault-$1.log" fault_bundle "$1" || return 2
  RESTORE_BUNDLE="$W/bundle-$1" restore_into "$C-bf$1" "$v" "$W/key"; [ "$LAST_RESTORE" = 1 ] && in_log "$C-bf$1" "$2" || return 1
  if [ "$3" = empty ]; then
    # Found while opening the bundle: nothing is left behind, as for a wrong key (an empty volume is a new Square's).
    volume_empty "$v"
  else
    # Found after staging: the restore's scratch stays, so no ordinary start runs until it is run again.
    start_refused "$C-bs$1" "$v"; exit_is "$C-bs$1" 1
  fi
}
check a3.restore.fault-member-differs-from-backup fault_refused inner 'is not whole' empty
check a3.restore.fault-empty-square-db fault_refused db "Square databases can't be used" start-refused
# Found by the read-only database check now (a3-qc3), before history's own verifier would.
check a3.restore.fault-history-cut-short fault_refused history 'backup:verify-databases failed' start-refused
check a3.restore.fault-unlisted-file fault_refused extra "a file its manifest doesn't list" empty
clean_after_fault() { restore_into "$C-bc" "$C-bfdb" "$W/key"; [ "$LAST_RESTORE" = 0 ] && in_log "$C-bc" 'restore complete'; }
check a3.restore.clean-bundle-after-fault-whole clean_after_fault
V2="$C-two"; volume "$V2"
main_restore() { restore_into "$C-r2" "$V2" "$W/key"; [ "$LAST_RESTORE" = 0 ] && in_log "$C-r2" 'restore complete' && not_in_log "$C-r2" 'step'; }
check a3.restore.onto-empty-volume main_restore
pctr "$C-2r" "$V2" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL"
check a3.restored.healthy health_is "$H200" 150
old_session_gone() { [ "$(lc -s -o /dev/null -w '%{http_code}' -b "$W/jar" "$URL/api/v1/agents")" = 401 ]; }
old_key_revoked() { [ "$(agent_status)" = 401 ]; }
signin_held() { next_window; printf '{"password":"a made-up passphrase 1","code":"%s"}' "$(totp < "$W/secret")" > "$W/b"; [ "$(post /api/v1/session "$W/b")" = 403 ] && grep -q 'restored from a recovery point' "$W/r"; }
lineage_kept() { $P exec "$C-2r" cat /data/keys/recovery.key > "$W/key2"; cmp -s "$W/key" "$W/key2"; }
check a3.restored.old-session-gone old_session_gone
check a3.restored.agent-key-revoked old_key_revoked
check a3.restored.signin-held signin_held
check a3.restored.lineage-kept lineage_kept
reset_and_data() {
  $P exec "$C-2r" tensorsquare owner:reset --confirm drillowner > "$W/rst" 2>&1
  local f; f=$(secret_file_of "$W/rst"); [ -n "$f" ] || return 1
  $P exec "$C-2r" cat "$f" | grep -oE '#[A-Za-z0-9_-]{20,}' | head -1 | tr -d '#' > "$W/token"; $P exec "$C-2r" rm "$f"
  printf '{"token":"%s"}' "$(cat "$W/token")" > "$W/b"; [ "$(post /api/v1/setup/begin "$W/b")" = 200 ] || return 1
  json totp_secret < "$W/r" > "$W/secret2"
  printf '{"token":"%s","username":"drillowner","password":"a new made-up passphrase 2","code":"%s"}' "$(cat "$W/token")" "$(totp < "$W/secret2")" > "$W/b"
  [ "$(post /api/v1/setup/finish "$W/b")" = 200 ] || return 1
  next_window
  printf '{"password":"a new made-up passphrase 2","code":"%s"}' "$(totp < "$W/secret2")" > "$W/b"
  [ "$(post /api/v1/session "$W/b" -c "$W/jar2")" = 200 ] || return 1
  lc -s --max-time 20 -b "$W/jar2" -o "$W/agents" "$URL/api/v1/agents"; grep -q 'Drill agent' "$W/agents"
}
check a3.restored.reset-link-then-data-back reset_and_data
# What came back, through the routes, as docs/container.md says (rc2-21).
get2() { lc -s --max-time 20 -b "$W/jar2" -o "$W/$2" -w '%{http_code}' "$URL$1"; }
restored_bank_record() { [ "$(get2 /bank/api/records rec2)" = 200 ] && found 'Drill note' "$W/rec2"; }
restored_credential() {
  [ "$(get2 /api/v1/connections conns2)" = 200 ] || return 1
  json 'connections.find((c) => c.name === "Drill model").status' < "$W/conns2" > "$W/cstat"
  json 'connections.find((c) => c.name === "Drill model").secrets.find((s) => s.name === "api_key").set' < "$W/conns2" > "$W/cset"
  # Connected at the point; back to "test it again" after the restore, its credential kept, sealed (rc3-14).
  local st set; read -r st < "$W/cstat"; read -r set < "$W/cset"
  [ "$st" = setup ] && [ "$set" = true ]
}
restored_history() { observe "$W/hv" $P exec "$C-2r" tensorsquare history:verify || return 1; found '"ok": true' "$W/hv"; }
restored_road_held() { [ "$(get2 /api/v1/roads roads2)" = 200 ] || return 1; json 'roads.find((r) => r.label === "Drill partner").state' < "$W/roads2" > "$W/rstate"; local st; read -r st < "$W/rstate"; [ "$st" = held ]; }
check a3.restored.bank-record restored_bank_record
check a3.restored.credential-kept-test-again restored_credential
check a3.restored.signed-history-verifies restored_history
check a3.restored.road-held restored_road_held
new_point_same_key() { $P exec "$C-2r" tensorsquare recovery:now > "$W/point2" 2>&1; grep -qE '/data/recovery/[0-9]{8}T[0-9]{6}Z\.tar\.gpg' "$W/point2"; }
check a3.restored.new-point-same-key new_point_same_key
$P stop -t 30 "$C-2r" > /dev/null
# A bundle sealed under a systemd install's key (43 characters, no padding) restores here too (QC-a3-17).
systemd_key() {
  head -c 32 /dev/urandom | base64 | tr -d '\n=' > "$W/sdkey"
  $P run --rm --label "$LABEL" --log-driver k8s-file -v "$W/bundle:/in:ro" -v "$W/key:/k1:ro" -v "$W/sdkey:/k2:ro" -v "$W:/out" --entrypoint sh "$TAG" -c 'set -e; h=$(mktemp -d); export GNUPGHOME=$h; gpg --batch --quiet --decrypt --pinentry-mode loopback --passphrase-file /k1 /in | gpg --batch --quiet --yes --symmetric --cipher-algo AES256 --s2k-digest-algo SHA512 --pinentry-mode loopback --passphrase-file /k2 -o /out/bundle-sd' || return 1
  cp "$W/bundle" "$W/bundle-c"; cp "$W/bundle-sd" "$W/bundle"
  local v="$C-sd"; volume "$v"; restore_into "$C-sd" "$v" "$W/sdkey"; local r=$LAST_RESTORE
  cp "$W/bundle-c" "$W/bundle"
  [ "$r" = 0 ] && pctr "$C-sd2" "$v" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150; local h=$?; $P stop -t 30 "$C-sd2" > /dev/null 2>&1; return $h
}
check a3.cross.systemd-key-bundle-restores systemd_key
rm -f "$W/key" "$W/key2" "$W/sdkey" "$W/otherkey" "$W/secret" "$W/secret2" "$W/token" "$W/agent.h" "$W/csrf.h" "$W/jar" "$W/jar2"

# ---- A3: an upgrade's point, and its rollback (rc2-22) ----
# The "old" image is built from DRILL_PREV_REF (default: the commit before HEAD), the "new" one is this run's.
PREV_REF=${DRILL_PREV_REF:-HEAD~1}
TAGP="localhost/tensorsquare-drill:$(git -C "$REPO" rev-parse "$PREV_REF^{commit}" 2>/dev/null || echo none)"
build_prev() {
  # (publication, QC-pub-6: a repository's first commit has no parent: the upgrade checks need an earlier release, named)
  local pc; pc=$(git -C "$REPO" rev-parse "$PREV_REF^{commit}" 2>/dev/null) || {
    if [ -z "${DRILL_PREV_REF:-}" ]; then
      echo "this release has no parent commit (a repository's first commit): the upgrade checks fail here, so the drill fails as a whole (a stated limit, docs/container.md); every other check still runs and reports its own result. To run the upgrade checks, set DRILL_PREV_REF=<an earlier release's commit>"
      note "no previous release for the upgrade checks (a first commit): set DRILL_PREV_REF=<an earlier release's commit>"
      return 1
    fi
    echo "couldn't look: $PREV_REF"; return 2; }
  # QC-j1-r3-28: the previous image is another commit, and an image already here must carry that commit itself.
  [ "$pc" != "$COMMIT" ] || { echo "the previous ref ($PREV_REF) is the release itself: nothing would be upgraded"; return 1; }
  if $P image exists "$TAGP"; then
    [ "$($P run --rm --entrypoint head "$TAGP" -n 1 /app/RELEASE 2>/dev/null)" = "$pc" ] || { echo "$TAGP is here but doesn't carry $pc"; return 1; }
    note "previous image already here, and it is $pc: $TAGP"
    return 0
  fi
  (cd "$REPO" && ENGINE="$P" BUILDAH_ISOLATION=chroot sh deploy/container/build.sh --drill "$pc") > "$W/prev-build.log" 2>&1 || { tail -20 "$W/prev-build.log"; return 1; }
  # QC-j1-r4-28: a fresh build is checked too, not taken on build.sh's exit.
  [ "$($P run --rm --entrypoint head "$TAGP" -n 1 /app/RELEASE 2>/dev/null)" = "$pc" ] || { echo "the previous image just built doesn't carry $pc"; return 1; }
  note "previous image built from $PREV_REF: $TAGP"
}
check a3.upgrade.previous-image-built build_prev
owner_on() { # owner_on <container> <prefix>: an owner made and signed in; jar, csrf header and secret in <prefix>.* files
  local c=$1 x=$2 f
  $P exec "$c" tensorsquare owner:invite > "$W/$x.inv" 2>&1
  f=$(secret_file_of "$W/$x.inv"); [ -n "$f" ] || return 1
  $P exec "$c" cat "$f" > "$W/$x.link" || return 1
  grep -oE '#[A-Za-z0-9_-]{20,}' "$W/$x.link" | head -1 | tr -d '#' > "$W/$x.token"; $P exec "$c" rm "$f"; rm -f "$W/$x.link"
  printf '{"token":"%s"}' "$(cat "$W/$x.token")" > "$W/b"; [ "$(post /api/v1/setup/begin "$W/b")" = 200 ] || return 1
  json totp_secret < "$W/r" > "$W/$x.secret"
  printf '{"token":"%s","username":"upgradeowner","password":"a made-up passphrase 3","code":"%s"}' "$(cat "$W/$x.token")" "$(totp < "$W/$x.secret")" > "$W/b"
  [ "$(post /api/v1/setup/finish "$W/b")" = 200 ] || return 1
  next_window
  printf '{"password":"a made-up passphrase 3","code":"%s"}' "$(totp < "$W/$x.secret")" > "$W/b"
  [ "$(post /api/v1/session "$W/b" -c "$W/$x.jar")" = 200 ] || return 1
  printf 'x-csrf-token: %s\n' "$(json csrf < "$W/r")" > "$W/$x.csrf"
}
agent_on() { printf '{"name":"%s","vendor":"example"}' "$2" > "$W/b"; [ "$(post /api/v1/agents "$W/b" -b "$W/$1.jar" -H "@$W/$1.csrf")" = 200 ]; }
# The agents a volume's Square holds, read from a copy of its database (the volume mounted read-only; nothing written).
cat > "$W/agents.js" <<'JS'
const fs = require('fs');
const D = require(require.resolve('better-sqlite3', { paths: ['/app/apps/square-server'] }));
for (const f of ['square.db', 'square.db-wal']) if (fs.existsSync('/data/square/data/' + f)) fs.copyFileSync('/data/square/data/' + f, '/tmp/' + f);
const db = new D('/tmp/square.db', { readonly: true });
console.log(db.prepare("SELECT name FROM principals WHERE kind = 'agent' ORDER BY name").all().map((r) => r.name).join('\n'));
JS
agents_of() { $P run --rm --label "$LABEL" --log-driver k8s-file -v "$1:/data:ro" -v "$W/agents.js:/agents.js:ro" --entrypoint /usr/local/bin/node "$TAG" /agents.js > "$2"; }
VU="$C-up"; volume "$VU"
upgrade_point() {
  TAG=$TAGP pctr "$C-u1" "$VU" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150 || return 1
  owner_on "$C-u1" up && agent_on up 'Before the point' || return 1
  $P exec "$C-u1" tensorsquare recovery:now > "$W/up.pt" 2>&1
  local pt; pt=$(grep -oE '/data/recovery/[0-9]{8}T[0-9]{6}Z\.tar\.gpg' "$W/up.pt" | head -1); [ -n "$pt" ] || return 1
  $P exec "$C-u1" cat "$pt" > "$W/up.bundle" && $P exec "$C-u1" cat /data/keys/recovery.key > "$W/up.key" || return 1
  $P stop -t 30 "$C-u1" > /dev/null
}
check a3.upgrade.point-with-the-old-image needs a3.upgrade.previous-image-built upgrade_point
upgraded() {
  pctr "$C-u2" "$VU" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150 || return 1
  agent_on up 'After the point'; local r=$?
  $P stop -t 30 "$C-u2" > /dev/null; return $r
}
check a3.upgrade.new-image-on-the-same-volume needs a3.upgrade.point-with-the-old-image upgraded
rolled_back() {
  local v="$C-ub"; volume "$v"
  TAG=$TAGP RESTORE_BUNDLE="$W/up.bundle" restore_into "$C-ur" "$v" "$W/up.key"; [ "$LAST_RESTORE" = 0 ] || return 1
  TAG=$TAGP pctr "$C-u3" "$v" -p "127.0.0.1:$PORT:8080" -e TS_HANDLE=tsqtrial -e TS_PUBLIC_URL="$URL" && health_is "$H200" 150; local h=$?
  $P stop -t 30 "$C-u3" > /dev/null; [ $h = 0 ] || return 1
  # As at the point: the agent made before it, not the one made after (on the upgraded volume, left as it is).
  agents_of "$v" "$W/rolled" || { echo "couldn't look: the rolled-back agents"; return 2; }
  agents_of "$VU" "$W/upgraded" || { echo "couldn't look: the upgraded agents"; return 2; }
  found 'Before the point' "$W/rolled" && found 'After the point' "$W/upgraded" || return 1
  found 'After the point' "$W/rolled"; [ $? = 1 ]
}
check a3.upgrade.rollback-to-the-point needs a3.upgrade.new-image-on-the-same-volume rolled_back

# ---- Consult 3 (J10-J14), o5: the real deploy.sh on this engine, under this run's own names, through a settings file ----
# Its container and volumes carry the run id (the token rule): the run's cleanup removes them whatever stops. The
# release's own image, which deploy.sh builds, stays in the image store (T8).
DN="tsqdrill-$RUN_ID-dep"
DV="$DN-data"
DV2="$DN-back"
DPORT=$((PORT + 1))
DIMG="localhost/tensorsquare:$COMMIT"
BROKEN=9999999999999999999999999999999999999999
printf 'RELEASE_COMMIT=%s\n' "$COMMIT" > "$W/dep.release.env"
dep_settings() { printf '%s\n' "TS_PUBLIC_URL=http://127.0.0.1:$DPORT" "PORT=$DPORT" TS_TIMESTAMPS=off TS_HANDLE=tsqtrial "TS_CONTAINER=$DN" "TS_VOLUME=$1" > "$W/dep.env"; }
deploy_run() { # deploy.sh with the drill's own environment: a TMPDIR of the run's would move Podman's rootless runtime
  # folder there, and the container could then be managed only from inside this run
  # QC-j1-r6-20 = o4: its locks in the run's own folder.
  ENGINE="$P" BUILDAH_ISOLATION=chroot DEPLOY_TRIES=90 DEPLOY_LOCKS="$W/locks" sh "$REPO/deploy/container/deploy.sh" "$@" > "$W/dep.log" 2>&1
}
dep_volume() { $P container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$DN"; }
dep_marker() { $P run --rm --entrypoint head -v "$1:/data:ro" "$DIMG" -n 1 /data/RELEASE 2> /dev/null; }
deploy_first() { # a first deploy (--first): the volume made, the marker written by the start (J11), healthy, the release
  trial_ports_free "$DPORT" || return 2
  dep_settings "$DV"
  deploy_run vps "$W/dep.release.env" "$W/dep.env" --first --points "$W/dep-points" || { tail -15 "$W/dep.log"; return 1; }
  found "plan: first deploy" "$W/dep.log" && found "the running Square is the release $COMMIT" "$W/dep.log" || return 1
  [ "$(dep_volume)" = "$DV" ] && [ "$(dep_marker "$DV")" = "$COMMIT" ]
}
check o5.deploy.vps-real-engine deploy_first
deploy_again() { # a settings change on the same release: no new pin, the same volume, healthy again, the setting in force
  echo TS_RETENTION_DAYS=14 >> "$W/dep.env"
  deploy_run vps "$W/dep.release.env" "$W/dep.env" --points "$W/dep-points" || { tail -15 "$W/dep.log"; return 1; }
  found 'plan: this release again' "$W/dep.log" && found "the running Square is the release $COMMIT" "$W/dep.log" || return 1
  found 'recovery point made' "$W/dep.log"; [ $? = 1 ] || { echo "a pin was taken on the same release"; return 1; }
  [ "$(dep_volume)" = "$DV" ] || return 1
  observe "$W/dep.envs" $P container inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$DN" || return 2
  found TS_RETENTION_DAYS=14 "$W/dep.envs"
}
check o5.deploy.same-release-keeps-volume-and-pin needs o5.deploy.vps-real-engine deploy_again
deploy_stopped() { # a stopped container (after a reboot, say) is started again by the same command (the table's third row)
  $P stop -t 30 "$DN" > /dev/null || return 1
  deploy_run vps "$W/dep.release.env" "$W/dep.env" --points "$W/dep-points" || { tail -15 "$W/dep.log"; return 1; }
  found "the running Square is the release $COMMIT" "$W/dep.log" && [ "$(dep_volume)" = "$DV" ]
}
check j1r4.deploy.stopped-redeployed needs o5.deploy.vps-real-engine deploy_stopped
deploy_point() { # a point and the operator's key, for the way back below
  $P exec "$DN" tensorsquare recovery:now > "$W/dep.pt" 2>&1 || return 1
  local pt; pt=$(grep -oE '/data/recovery/[0-9]{8}T[0-9]{6}Z\.tar\.gpg' "$W/dep.pt" | head -1); [ -n "$pt" ] || return 1
  $P exec "$DN" cat "$pt" > "$W/dep-point.tar.gpg" && $P exec "$DN" cat /data/keys/recovery.key > "$W/dep.key"
}
check j1r4.deploy.point-for-the-way-back needs o5.deploy.vps-real-engine deploy_point
# QC-j1-r5-34: the table's upgrade row on the real engine. The previous release runs on its own volume, which says so;
# deploy.sh takes the pin with it, copies and checks the copy beside the clone, replaces it with this release (whose
# start marks the volume), and the copy restores onto a new volume. Its own names carry the run id too.
# QC-j1-r6-26, what it proves: the pin, the copy, its check, the replace, and that the copy restores (with this release).
# The previous release's mark is written by hand and the copy restored with this release, because the first release's
# previous image has neither the mark nor deploy.sh's restore; from the second release on, the previous release's own
# restore is the one to drill.
DN3="tsqdrill-$RUN_ID-up"
DV3="$DN3-data"
DV4="$DN3-back"
DPORT3=$((PORT + 2))
up_settings() { printf '%s\n' "TS_PUBLIC_URL=http://127.0.0.1:$DPORT3" "PORT=$DPORT3" TS_TIMESTAMPS=off TS_HANDLE=tsqtrial "TS_CONTAINER=$DN3" "TS_VOLUME=$1" > "$W/up3.env"; }
up_health() { local i; for i in $(seq 1 150); do lc -fsS --max-time 5 "http://127.0.0.1:$DPORT3/healthz" > "$W/up3.hz" 2> /dev/null && found '"ok":true' "$W/up3.hz" && return 0; sleep 1; done; return 1; }
deploy_upgrade() {
  local pc copy
  pc=$(git -C "$REPO" rev-parse "$PREV_REF^{commit}") || { echo "couldn't look: $PREV_REF"; return 2; }
  trial_ports_free "$DPORT3" || return 2
  up_settings "$DV3"
  volume "$DV3"
  $P run -d --label "$LABEL" --log-driver k8s-file --name "$DN3" -v "$DV3:/data" -p "127.0.0.1:$DPORT3:$DPORT3" "${CAPS[@]}" --env-file "$W/up3.env" "$TAGP" > /dev/null || return 1
  up_health || { echo "the previous release didn't come up"; return 1; }
  $P exec "$DN3" cat /data/keys/recovery.key > "$W/up3.key" || return 1
  printf '%s\n' "$pc" > "$W/up3.mark"
  $P run --rm --label "$LABEL" --entrypoint cp -v "$DV3:/data" -v "$W/up3.mark:/mark:ro" "$DIMG" /mark /data/RELEASE || return 1
  deploy_run vps "$W/dep.release.env" "$W/up3.env" --points "$W/dep-points" || { tail -15 "$W/dep.log"; return 1; }
  found "plan: upgrade on $DV3 from $pc" "$W/dep.log" && found "the running Square is the release $COMMIT" "$W/dep.log" || return 1
  copy=$(sed -n "s#.*copied off the volume: \(.*\.pinned\.tar\.gpg\)\. Keep it apart.*#\1#p" "$W/dep.log" | tail -n 1)
  [ -n "$copy" ] && [ -f "$copy" ] || { echo "no copy of the pin named"; return 1; }
  case "$copy" in "$W/dep-points/$DN3/"*) ;; *) echo "the copy isn't in the Square's own points folder: $copy"; return 1 ;; esac
  [ "$($P container inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$DN3")" = "$DV3" ] && [ "$(dep_marker "$DV3")" = "$COMMIT" ] || return 1
  # The copy restores: onto a new volume, which then says this release.
  up_settings "$DV4"
  deploy_run restore "$W/dep.release.env" "$W/up3.env" "$copy" --points "$W/dep-points" < "$W/up3.key" || { tail -15 "$W/dep.log"; return 1; }
  [ "$(dep_marker "$DV4")" = "$COMMIT" ] || return 1
  note "the upgrade row: the previous release's mark written by hand; its copy restored with this release (the first release's previous image has no deploy.sh restore)"
}
check j1r5.deploy.upgrade-row-pinned-copied-restored needs a3.upgrade.previous-image-built deploy_upgrade
mark_as() { printf '%s\n' "$1" > "$W/dep.broken"; $P run --rm --entrypoint cp -v "$DV:/data" -v "$W/dep.broken:/broken:ro" "$DIMG" /broken /data/RELEASE; }
deploy_broken() { # the volume says another release ran on it, and no Square runs on it: refused, nothing changed
  local pc
  $P stop -t 30 "$DN" > /dev/null || return 1
  # Q4: an older release (an ancestor of this one) on the volume, no Square running on it to take the pin: refused.
  pc=$(git -C "$REPO" rev-parse "$PREV_REF^{commit}") || { echo "couldn't look: $PREV_REF"; return 2; }
  mark_as "$pc" || return 1
  if deploy_run vps "$W/dep.release.env" "$W/dep.env" --points "$W/dep-points"; then echo "an upgrade with no Square running wasn't refused"; return 1; fi
  found 'no Square is running on it' "$W/dep.log" || return 1
  # QC-j1-r6-o2: a broken later release (one this clone doesn't know) on the volume: refused, never deployed over.
  mark_as "$BROKEN" || return 1
  if deploy_run vps "$W/dep.release.env" "$W/dep.env" --points "$W/dep-points"; then echo "a deploy over a later release wasn't refused"; return 1; fi
  found "which this clone doesn't know" "$W/dep.log"
}
check j1r4.deploy.upgrade-refused-while-down needs j1r4.deploy.point-for-the-way-back deploy_broken
deploy_restore_back() { # going back: the point restored onto a new volume, which then says this release (J11)
  dep_settings "$DV2"
  deploy_run restore "$W/dep.release.env" "$W/dep.env" "$W/dep-point.tar.gpg" --points "$W/dep-points" < "$W/dep.key" || { tail -15 "$W/dep.log"; return 1; }
  [ "$(dep_marker "$DV2")" = "$COMMIT" ]
}
check j1r4.deploy.restored-onto-a-new-volume needs j1r4.deploy.upgrade-refused-while-down deploy_restore_back
deploy_move_refused() { # the container is on the other volume: no move without --move
  if deploy_run vps "$W/dep.release.env" "$W/dep.env" --points "$W/dep-points"; then echo "moved without --move"; return 1; fi
  found 'with --move' "$W/dep.log" && [ "$(dep_volume)" = "$DV" ]
}
check j1r4.deploy.move-refused-without-move needs j1r4.deploy.restored-onto-a-new-volume deploy_move_refused
deploy_moved_back() { # with --move: this release's Square on the restored volume; the broken volume kept whole
  deploy_run vps "$W/dep.release.env" "$W/dep.env" --move --points "$W/dep-points" || { tail -15 "$W/dep.log"; return 1; }
  found "the running Square is the release $COMMIT" "$W/dep.log" && [ "$(dep_volume)" = "$DV2" ] || return 1
  [ "$(dep_marker "$DV")" = "$BROKEN" ] || { echo "the broken volume was changed"; return 1; }
}
check j1r4.deploy.back-past-a-broken-upgrade needs j1r4.deploy.move-refused-without-move deploy_moved_back
gone() { # gone <container|volume> <name>: 0 gone, 1 still there, 2 couldn't look (QC-j1-r5-29: an error isn't absence)
  $P "$1" exists "$2"
  case $? in 0) return 1 ;; 1) return 0 ;; *) echo "couldn't look: $1 $2"; return 2 ;; esac
}
rm_if() { # rm_if <container|volume> <name>: removed if it is there (a container stopped first, as deploy.sh does)
  gone "$1" "$2"
  case $? in 0) return 0 ;; 2) return 2 ;; esac
  case $1 in
    container) $P stop -t 30 "$2" > /dev/null && $P rm "$2" > /dev/null || { echo "couldn't remove $2"; return 1; } ;;
    volume) $P volume rm "$2" > /dev/null || { echo "couldn't remove $2"; return 1; } ;;
  esac
  gone "$1" "$2"
}
deploy_removed() { # the release's own image stays (T8)
  local rc=0 x
  for x in "container $DN" "container $DN3" "volume $DV" "volume $DV2" "volume $DV3" "volume $DV4"; do
    # shellcheck disable=SC2086
    rm_if $x || { r=$?; [ $rc = 2 ] || rc=$r; }
  done
  return $rc
}
check o5.deploy.removed deploy_removed
drill_names "$REPO/deploy/test/container-drill.checks"
# QC-j1-r8-23: "drill exit <status>" is printed by the EXIT path, after the cleanup (drill-lib.sh drill_exit).
exit $DRILL_FAILED
