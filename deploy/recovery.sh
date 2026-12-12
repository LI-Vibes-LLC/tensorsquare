#!/usr/bin/env bash
# The recovery point and its off-host copy for one Square. Its target: at most an hour of changes lost,
# verified backups, an encrypted copy off the VPS (taken by an off-host copier the owner runs). Run as root:
#   recovery.sh key-init <handle>  the off-site key, made once (a new Square only), root-only, and its lineage record
#   recovery.sh install [--no-start] <handle>   the timer (twice an hour, :05 and :35, no jitter), given the key: a
#                                  replacement host puts the saved key back first and installs with --no-start, restores
#                                  and checks, then `start`s (A3, QC-a1-design-18, 20); changes nothing else
#   recovery.sh start <handle>     the timer started (after a replacement host's restore)
#   recovery.sh run <handle>       one recovery point: the complete paired set, sealed and checked (below)
#   recovery.sh status <handle>    the newest bundle and its recovery age (exit 2 when over 60 minutes)
#   recovery.sh drill <bundle> <scratch dir>   open a bundle into a new folder inside the scratch root
#                                  ($TS/cutover/state/scratch) as root would to restore it:
#                                  every member checked, the Bank backup restored and opened (every original against
#                                  its recorded hash), the Square databases opened (every artifact they name against its
#                                  hash), their references to each other checked
# A bundle (<snapshot>.tar.gpg, gpg AES-256 under offsite.key) holds everything a restore needs except offsite.key:
#   square-backup/<id>/...  the Square's own backup (square.db, history.db, custody, artifacts, its secrets), verified
#                           against its manifest when made
#   bank/<name>.tbbk        the Bank's own encrypted backup (database and originals)
#   keys/                   vault.key, bank.key, connectors.key, bank-backup.key (the .tbbk's key)
#   config/                 the instance's and its Bank's env files
#   bundle-manifest.json    every member's SHA-256 and size; when each half was snapshotted; the skew between them
# Paired, not one transaction: the Bank is backed up first and the Square right after, each internally consistent
# (SQLite's own snapshot). The skew is recorded. What the two share is reconciled by the running system after a restore:
# the roster (the Square resends it), history summaries (re-delivered, idempotent). The bundle's name and recovery age
# are the OLDER of the two snapshot times.
# Bundles live in /srv/tensorsquare/offsite/<handle> (root-only), newest 48 kept (a day). offsite.key never leaves
# this host by this script: the owner saves a separate copy off the VPS (a password manager) and checks it opens a bundle.
# TS_UNIT_PREFIX and TS_SRC (trials only): other unit names, other code.
set -euo pipefail
# QC-j1-r10-1: no PYTHON* setting from the caller reaches python3 here (PYTHONOPTIMIZE would drop checks, PYTHONPATH
# or PYTHONHOME would load other code): each is dropped at entry, as entrypoint.sh drops NODE_*.
for v in $(env | sed -n 's/^\(PYTHON[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
# QC-j1-r11-o3: and no NODE_* setting reaches the drill's node (NODE_OPTIONS would load other code); python3 runs -I
# (isolated: neither the working directory nor the user's site is on its path).
for v in $(env | sed -n 's/^\(NODE_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done
cmd="${1:-}"
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 77; }
prefix="${TS_UNIT_PREFIX:-tensorsquare}"
[[ "$prefix" =~ ^[a-z][a-z0-9-]{1,20}$ ]] || { echo "bad TS_UNIT_PREFIX" >&2; exit 64; }
TS=/srv/tensorsquare
SRC="${TS_SRC:-$TS/src}"
NODE=$TS/toolchain/node/bin/node
say() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
die() { say "FAILED: $*" >&2; exit 1; }
gpg_open() { gpg --batch --quiet --decrypt --pinentry-mode loopback --passphrase-file "$1" "$2"; }
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/health.sh"
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/hold.sh"
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/transient.sh"
# QC-j1-r8-11 = o3, -12, -13 = o4: what a restore opens and what a run gathers in clear (keys, env files, databases)
# go in one root-only scratch root outside offsite/, never beside the sealed bundles. The names use dots, which neither a
# prefix nor a handle can hold, so a Square's sweep matches only its own: restore.<prefix>.<handle>.XXXXXX and
# work.<prefix>.<handle>.XXXXXX, each swept by that kind of run under its own lock.
SCRATCH=$TS/cutover/state/scratch
scratch_root() {
  [ -d "$TS/cutover" ] || install -d -o root -g root -m 0700 "$TS/cutover"
  [ -d "$TS/cutover/state" ] || install -d -o root -g root -m 0700 "$TS/cutover/state"
  [ -e "$SCRATCH" ] || install -d -o root -g root -m 0700 "$SCRATCH"
  { [ ! -L "$SCRATCH" ] && [ -d "$SCRATCH" ] && [ "$(stat -c '%u %a' "$SCRATCH")" = "$(id -u) 700" ]; } || die "$SCRATCH must be a folder only root can open (owned by root, mode 0700): nothing changed"
}
sweep_own() { # restore|work: what a killed run of this kind, of this Square, left (the caller holds that kind's lock)
  find "$SCRATCH" -mindepth 1 -maxdepth 1 -name "$1.$prefix.$handle.??????" -exec rm -rf {} + || die "couldn't remove what an earlier $1 of $handle left in $SCRATCH"
}
# This Square's own places older releases opened bundles and gathered sets in; this release never writes there.
# QC-j1-r9-12 = o1: never a host-wide sweep. QC-j1-r10-5: each only under the lock its older user held: a recovery
# run's (offsite/<handle>/.run.lock) for its gathered sets, the per-Square lock for an older restore's folder.
sweep_old_work() { # the caller holds the run lock
  [ ! -d "$TS/offsite/$handle" ] || find "$TS/offsite/$handle" -mindepth 1 -maxdepth 1 -name '.work-*' -exec rm -rf {} + || die "couldn't remove what an older recovery run left in $TS/offsite/$handle"
}
sweep_old_restore() { # the caller holds the per-Square lock
  find "$TS/cutover/state" -mindepth 1 -maxdepth 1 -name ".restore-$prefix-$handle-??????" -exec rm -rf {} + || die "couldn't remove what an older restore of $handle left in $TS/cutover/state"
}

if [ "$cmd" = drill ]; then
  bundle="${2:?usage: recovery.sh drill <bundle> <empty scratch dir>}"; scratch="${3:?usage: recovery.sh drill <bundle> <empty scratch dir>}"
  key="${TS_OFFSITE_KEY:-}"
  [ -f "$bundle" ] && [ -n "$key" ] && [ -f "$key" ] || die "drill needs the bundle and TS_OFFSITE_KEY=<offsite.key file>"
  [ ! -e "$scratch" ] || die "$scratch exists: the drill opens into a new directory"
  # QC-j1-r9-13: the keys and backups it opens land only inside the root-only scratch root, never beside the sealed
  # bundles (its folder's parent, resolved physically, is in it).
  scratch_root
  # QC-j1-r10-4: the parent resolved physically (cd -P: a link followed, then ..), and the folder made and opened on
  # that canonical path, never on the one given.
  dpar=$(cd -P "$(dirname "$scratch")" 2> /dev/null && pwd -P) || die "the drill's folder $scratch has no parent here: nothing opened"
  dname=$(basename "$scratch")
  case "$dname" in . | .. | '') die "the drill's folder must be a new folder's name, not $scratch: nothing opened" ;; esac
  sreal=$(cd -P "$SCRATCH" && pwd -P)
  case "$dpar/" in "$sreal"/*) ;; *) die "the drill opens a bundle only inside $SCRATCH (root-only, outside offsite/), and $scratch isn't there: nothing opened" ;; esac
  scratch=$dpar/$dname
  [ ! -e "$scratch" ] || die "$scratch exists: the drill opens into a new directory"
  install -d -m 0700 "$scratch"
  gpg_open "$key" "$bundle" | tar -C "$scratch" -xf - || die "the bundle does not open"
  python3 -I - "$scratch" <<'PY' || die "a member differs from the bundle manifest"
import hashlib, json, os, sys
def sha(p):  # in 1 MB pieces (broad QC4-3): memory stays the same whatever a member's size (the .tbbk is the Bank's all)
    h = hashlib.sha256()
    with open(p, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()
root = sys.argv[1]; m = json.load(open(os.path.join(root, 'bundle-manifest.json')))
bad = [f['path'] for f in m['files'] if sha(os.path.join(root, f['path'])) != f['sha256']]
need = ['keys/vault.key', 'keys/bank.key', 'keys/connectors.key', 'keys/bank-backup.key']
missing = [n for n in need if n not in {f['path'] for f in m['files']}]
sq = [f for f in m['files'] if f['path'].startswith('square-backup/') and f['path'].endswith('/manifest.json')]
if bad or missing or len(sq) != 1: sys.exit('members: %r %r' % (bad, missing))  # QC-j1-r10-1: never an assert
sm = json.load(open(os.path.join(root, sq[0]['path']))); base = os.path.dirname(os.path.join(root, sq[0]['path']))
sbad = [f['path'] for f in sm['files'] if sha(os.path.join(base, f['path'])) != f['sha256']]
if sbad: sys.exit('square files: %r' % (sbad,))
print(json.dumps({'members': len(m['files']), 'snapshot_at': m['snapshot_at'], 'skew_seconds': m['skew_seconds'], 'square_files': len(sm['files'])}))
PY
  tbbk=$(ls "$scratch"/bank/*.tbbk) && install -d -m 0700 "$scratch/bank-restored" "$scratch/bank-bk/nightly"
  # The Bank CLI finds a backup by name in its backups folder: a link there, in this drill's own folders only.
  ln "$tbbk" "$scratch/bank-bk/nightly/"
  ( cd "$SRC/bank/apps/server" && TB_BACKUPS_DIR="$scratch/bank-bk" TB_DATA_DIR="$scratch/bank-none/data" TB_ARTIFACTS_DIR="$scratch/bank-none/artifacts" \
      "$NODE" dist/cli.js backup:restore "$(basename "$tbbk")" "$scratch/bank-restored" --key-stdin < "$scratch/keys/bank-backup.key" ) >/dev/null || die "the Bank backup does not restore"
  python3 -I - "$scratch" <<'PY' || die "a restored database does not open cleanly"
import glob, json, os, sqlite3, sys
root = sys.argv[1]
bank = glob.glob(os.path.join(root, 'bank-restored', '**', 'tensorbank.db'), recursive=True)
sqdb = glob.glob(os.path.join(root, 'square-backup', '*', 'square.db')); hdb = glob.glob(os.path.join(root, 'square-backup', '*', 'history.db'))
out = {}
for name, files in (('bank', bank), ('square', sqdb), ('history', hdb)):
    if len(files) != 1: sys.exit('%s: %r' % (name, files))
    d = sqlite3.connect('file:' + files[0] + '?mode=ro', uri=True)
    if d.execute('PRAGMA integrity_check').fetchone()[0] != 'ok': sys.exit(name)
    out[name] = 'ok'
d = sqlite3.connect('file:' + bank[0] + '?mode=ro', uri=True)
out['bank_records'] = d.execute('select count(*) from records').fetchone()[0]
out['bank_artifacts'] = d.execute('select count(*) from artifacts').fetchone()[0]
print(json.dumps(out))
PY
  # Every Square artifact its square.db names (artifact_versions) against the hash and size the version records (broad
  # QC5-3): the Square's manifest lists only the files that were there when its backup was made, hashed as they were, so
  # one deleted before it would be missing unnoticed and one damaged in place would be authenticated as damaged. Each
  # file is hashed itself here (1 MB at a time), from where restore copies it (the backup's own folder). A missing or
  # altered one fails the drill, naming it: the bundle is not published, no earlier one is rotated out, and restore
  # (which runs this drill first) refuses it.
  python3 -I - "$scratch" <<'PY' || die "a Square artifact is missing or does not match its recorded hash"
import glob, hashlib, json, os, sqlite3, sys
root = sys.argv[1]
db = glob.glob(os.path.join(root, 'square-backup', '*', 'square.db'))[0]
arts = os.path.join(os.path.dirname(db), 'artifacts')
d = sqlite3.connect('file:' + db + '?mode=ro', uri=True)
bad, n = [], 0
# Left out of the export this Square was restored from (M1-10): absent by design, not counted; one there after all is checked.
absent = set()
if d.execute("select 1 from sqlite_master where type='table' and name='restore_absent_artifacts'").fetchone():
    absent = {r[0] for r in d.execute('select sha256 from restore_absent_artifacts')}
if d.execute("select 1 from sqlite_master where type='table' and name='artifact_versions'").fetchone():
    for sha, size, sizes, version in d.execute('select sha256, min(size), count(distinct size), min(id) from artifact_versions group by sha256 order by sha256'):
        name = str(sha)
        f = os.path.join(arts, name[:2], name)
        if name in absent and not os.path.lexists(f):
            continue
        n += 1
        if len(name) != 64 or any(c not in '0123456789abcdef' for c in name) or not os.path.isfile(f) or os.path.islink(f):
            bad.append({'sha256': name[:80], 'version': version, 'problem': 'missing'}); continue
        h = hashlib.sha256()
        with open(f, 'rb') as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b''):
                h.update(chunk)
        if h.hexdigest() != name or sizes != 1 or os.path.getsize(f) != size:
            bad.append({'sha256': name, 'version': version, 'problem': 'altered'})
print(json.dumps({'square_artifacts_verified': n - len(bad), 'square_artifacts_bad': len(bad), 'bad': bad[:20]}))
sys.exit(1 if bad else 0)
PY
  # Every restored Bank original against the hash and size its database records (broad QC3-2): the Bank's backup
  # archives the bytes on disk as they are, so an original damaged in place (its name and row intact) would otherwise
  # pass. All of them, from where a restore takes them (the folder beside tensorbank.db, as restore below copies it).
  # A missing or altered one fails the drill: the bundle is not published and no earlier one is rotated out.
  python3 -I - "$scratch" <<'PY' || die "a restored Bank original is missing or does not match its recorded hash"
import glob, hashlib, json, os, sqlite3, sys
root = sys.argv[1]
db = glob.glob(os.path.join(root, 'bank-restored', '**', 'tensorbank.db'), recursive=True)[0]
arts = os.path.join(os.path.dirname(db), 'artifacts')
d = sqlite3.connect('file:' + db + '?mode=ro', uri=True)
bad, n = [], 0
for sha, size, storage in d.execute('select sha256, size, storage from artifacts order by storage'):
    n += 1
    rel = (storage or '').replace('\\', '/')
    f = os.path.join(arts, rel)
    if '..' in rel.split('/') or rel.startswith('/') or not os.path.isfile(f):
        bad.append({'sha256': sha, 'problem': 'missing'}); continue
    h = hashlib.sha256()
    with open(f, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    if h.hexdigest() != sha or os.path.getsize(f) != size:
        bad.append({'sha256': sha, 'problem': 'altered'})
print(json.dumps({'bank_originals_verified': n - len(bad), 'bank_originals_bad': len(bad), 'bad': bad[:20]}))
sys.exit(1 if bad else 0)
PY
  # The Square backup's own signed history (M1-5): its chain, signatures, retention anchors and checkpoints against the
  # custody copied with it, as Activity → Verify checks them. The manifests above only say each file is as it was when
  # the backup was made: a custody segment already damaged then (its name unchanged) would pass them. Scratch copies in
  # this drill's own folder; no Square is opened.
  sbk=$(dirname "$(ls "$scratch"/square-backup/*/manifest.json)")
  # A container's point has no config/ (QC-a3-18): none found means the default.
  rdays=$( { sed -n 's/^TS_RETENTION_DAYS=//p' "$scratch"/config/*.env 2>/dev/null || true; } | head -1)
  # First its databases, read only (QC-a3-rc3-3, as the container's restore does): SQLite's integrity check, the
  # Square's migration record, history's own tables and every artifact named. History's verifier opens a writable
  # journal, which would make the tables a foreign file lacks.
  "$NODE" "$SRC/apps/square-server/dist/cli.js" backup:verify-databases "$sbk" > /dev/null || die "the Square backup's databases don't verify (backup:verify-databases)"
  install -d -m 0700 "$scratch/history-check"
  TS_RETENTION_DAYS="${rdays:-30}" "$NODE" "$SRC/apps/square-server/dist/cli.js" backup:verify-history "$sbk" "$scratch/history-check" || die "the Square backup's history does not verify"
  # The bundled vault key opens what the Square backup holds sealed under it (QC-ab4-4): connection credentials and feed
  # tokens, each in its own context. Its hash only says it is the file copied; one replaced on disk while the Square ran on
  # the original would leave a recovery point whose credentials can't be opened. Counts only, never anything opened.
  "$NODE" "$SRC/apps/square-server/dist/cli.js" backup:verify-vault "$sbk" "$scratch/keys/vault.key" || die "the bundled vault key doesn't open the credentials sealed in its Square backup"
  # The pair as one restore point (operator check 3): every reference one store holds to the other resolves. Square to
  # Bank: a handoff a receiver opened, the records a handoff message named, a summary marked delivered. Bank to Square:
  # the agents it counts as projected, the handoff messages it carried. A dangling one fails the drill.
  python3 -I - "$scratch" <<'PY' || die "the Square and Bank in this bundle do not refer to each other consistently"
import glob, json, os, sqlite3, sys
root = sys.argv[1]
bank = sqlite3.connect('file:' + glob.glob(os.path.join(root, 'bank-restored', '**', 'tensorbank.db'), recursive=True)[0] + '?mode=ro', uri=True)
sq = sqlite3.connect('file:' + glob.glob(os.path.join(root, 'square-backup', '*', 'square.db'))[0] + '?mode=ro', uri=True)
def has(db, table):
    return db.execute("select 1 from sqlite_master where type='table' and name=?", (table,)).fetchone() is not None
def ids(db, q):
    return {r[0] for r in db.execute(q)}
bad = {}
bank_records = ids(bank, 'select id from records')
bank_handoffs = ids(bank, 'select id from handoffs') if has(bank, 'handoffs') else set()
sq_principals = ids(sq, 'select id from principals')
sq_messages = ids(sq, 'select id from messages') if has(sq, 'messages') else set()
if has(sq, 'handoff_opens'):
    # A Bank handoff ends normally (QC3-1): closed and past its keeping period, the Bank deletes it, and in Square mode
    # records that it did (square_handoff_expiries, written before the delete). Missing with that record, and carried
    # for this very message and receiver (square_handoffs), it expired; missing without it (an open one, or no record of
    # its expiry), it is damage.
    expired = ids(bank, 'select handoff_id from square_handoff_expiries') if has(bank, 'square_handoff_expiries') else set()
    carried = {h: r for r, h in bank.execute('select ref, handoff_id from square_handoffs')} if has(bank, 'square_handoffs') else {}
    missing = [(h, f'{m}:{r}') for h, m, r in sq.execute('select handoff_id, message_id, receiver_id from handoff_opens') if h not in bank_handoffs]
    gone = [h for h, ref in missing if h in expired and carried.get(h) == ref]
    print(json.dumps({'square handoff_opens whose bank handoff expired normally (not a failure)': len(gone)}))
    bad['square handoff_opens -> bank handoffs'] = len(missing) - len(gone)
if has(sq, 'message_handoffs'):
    named = set()
    for (r,) in sq.execute('select record_ids from message_handoffs'):
        try: named |= set(json.loads(r))
        except Exception: pass
    # Informational only (QC4-4): a handoff message keeps the record names its sender gave, which need not exist (the
    # Bank skips missing ones when the handoff opens), so they are not references the pair must keep consistent.
    print(json.dumps({'square message_handoffs naming records absent from the bank (not a failure)': len(named - bank_records)}))
if has(sq, 'bank_outbox'):
    bad['square delivered summaries -> bank records'] = len(ids(sq, 'select bank_ref from bank_outbox where delivered_at is not null and bank_ref is not null') - bank_records)
if has(bank, 'square_principals'):
    bad['bank projected agents -> square principals'] = len(ids(bank, 'select id from square_principals') - sq_principals)
if has(bank, 'square_handoffs'):
    refs = {r.split(':')[0] for r in ids(bank, 'select ref from square_handoffs')}
    bad['bank carried handoffs -> square messages'] = len(refs - sq_messages)
print(json.dumps({'cross_store_dangling': bad}))
sys.exit(1 if any(bad.values()) else 0)
PY
  say "drill ok: $bundle opened, every member verified, every Square artifact and every restored Bank original matching its hash, all databases open"
  exit 0
fi

if [ "$cmd" = restore ]; then
  # restore <bundle> <handle>: the paired set into a Square installed fresh by deploy/install.sh (its Bank empty, no owner,
  # no agents): its state, keys and Bank replaced by the bundle's, then started. For a new host or a drill; it refuses a
  # Square that holds anything. The instance keeps its own config (ports); the bundle's config/ is for reference.
  # Under the same per-Square lock as a cutover, with a durable phase (restoring, reopening, restored): an
  # interrupted restore is resumed by running it again (the fresh-Square check is not repeated then, since the
  # half-restored Square is no longer empty); every service held (the Square and Bank by deploy/hold.sh, the rest masked; persistently) while state is replaced, the sockets
  # kept listening throughout (QC3-2, QC3-3).
  bundle="${2:?usage: recovery.sh restore <bundle> <handle>}"; handle="${3:?usage: recovery.sh restore <bundle> <handle>}"
  [[ "$handle" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || die "bad handle"
  key="${TS_OFFSITE_KEY:-}"; [ -n "$key" ] && [ -f "$key" ] || die "restore needs TS_OFFSITE_KEY=<offsite.key file>"
  sstate=/var/lib/private/tensorsquare/$handle; bstate=/var/lib/private/tensorsquare-bank/$handle; keys=$TS/keys/$handle
  [ -d "$bstate" ] && [ -f "$TS/config/$handle.env" ] || die "$handle is not installed (deploy/install.sh first)"
  units=("$prefix@$handle.service" "$prefix-worker@$handle.service" "$prefix-bank@$handle.service")
  sockets=("$prefix@$handle.socket" "$prefix-bank-mcp@$handle.socket" "$prefix-bank-admin@$handle.socket")
  others=("$prefix-bank-backup@$handle.service" "$prefix-bank-backup@$handle.timer" "$prefix-offsite@$handle.service" "$prefix-offsite@$handle.timer")
  # Only what is missing is made, root-only; an existing parent is never re-owned (the candidate clone lives in cutover/).
  [ -d "$TS/cutover" ] || install -d -o root -g root -m 0700 "$TS/cutover"
  [ -d "$TS/cutover/state" ] || install -d -o root -g root -m 0700 "$TS/cutover/state"
  [ -d "$TS/offsite" ] || install -d -o root -g root -m 0700 "$TS/offsite"
  # QC-j1-r13-18 = o8: only flock's "held" (75) is another cutover or restore; any other failure is said as such.
  exec 9>"$TS/cutover/state/$prefix-$handle.lock"; rc=0; flock -n -E 75 9 || rc=$?
  [ "$rc" = 0 ] || { [ "$rc" = 75 ] && die "another cutover or restore of $handle is running"; die "couldn't take $handle's lock (flock exit $rc): nothing changed"; }
  # QC-j1-r7-27, QC-j1-r8-12: the bundle is opened (keys and backups in clear) in the scratch root, never beside the
  # sealed bundles; under the lock, what a killed restore of this Square left goes first, and the older places too.
  scratch_root; sweep_old_restore; sweep_own restore
  # QC-j1-r10-5: an older recovery run's sets only while its lock is free (a run of it going on is left alone).
  if [ -d "$TS/offsite/$handle" ]; then
    # QC-j1-r11-16: skipped only when the lock is busy (75); a lock that fails otherwise fails the restore.
    ( exec 5> "$TS/offsite/$handle/.run.lock" || exit 1; flock -n -E 75 5; rc=$?; [ "$rc" = 75 ] && exit 0; [ "$rc" = 0 ] || exit 1; sweep_old_work ) || die "couldn't take the recovery run's lock to remove what an older run left in $TS/offsite/$handle"
  fi
  rstate="$TS/cutover/state/$prefix-$handle.restore.json"
  rphase() { if [ -f "$rstate" ]; then python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["phase"])' "$rstate"; else echo none; fi; }
  # The bundle this restore is of, by its SHA-256 (M2-23): recorded when it begins, and a rerun (to resume) must name the
  # same bundle; the record keeps it to the end.
  bundle_sha=$(sha256sum "$bundle" | cut -d' ' -f1)
  rwrite() { python3 -I - "$rstate" "$1" "$(realpath "$bundle")" "$bundle_sha" <<'PY'
import json, os, sys, datetime as dt
f, phase, bundle, digest = sys.argv[1:]
tmp = f + '.tmp'
now = dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
# When this restore began (A3): kept from its first record, so its voiding is the same restore on every rerun.
try:
    prev = json.load(open(f))
    started = prev['started'] if prev.get('bundle_sha256') == digest and prev.get('started') else now
except (OSError, ValueError, KeyError):
    started = now
with open(tmp, 'w') as fh:
    json.dump({'phase': phase, 'bundle': bundle, 'bundle_sha256': digest, 'at': now, 'started': started}, fh); fh.flush(); os.fsync(fh.fileno())
os.chmod(tmp, 0o600); os.replace(tmp, f)
fd = os.open(os.path.dirname(f), os.O_RDONLY); os.fsync(fd); os.close(fd)
PY
  }
  empty() {
    python3 -I - "$sstate/square.db" "$bstate/data/tensorbank.db" <<'PY'
import os, sqlite3, sys
s = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro', uri=True)
# QC-j1-r10-1: explicit exits, never asserts (python3 -O strips those): any count but 0 refuses.
if s.execute('select count(*) from owner').fetchone()[0] != 0: sys.exit('has an owner')
if s.execute("select count(*) from principals where kind in ('agent','guest') and status != 'removed'").fetchone()[0] != 0: sys.exit('has agents')
if os.path.exists(sys.argv[2]) and sqlite3.connect('file:' + sys.argv[2] + '?mode=ro', uri=True).execute('select count(*) from records').fetchone()[0] != 0:
    sys.exit('the Bank holds records')
PY
  }
  start_restored() {
    # A connection during the restore started an activation that loaded the OLD credentials before waiting in its hold
    # (QC4-3): cancel those (the sockets keep listening and the connections stay queued), then start afresh, so every
    # process gets the restored keys.
    systemctl stop "${units[0]}" "${units[2]}" >/dev/null 2>&1 || true
    systemctl unmask "${units[@]}" "${others[@]}" >/dev/null 2>&1; unhold_units "restore $handle" "${units[0]}" "${units[2]}"
    systemctl start "${sockets[@]}"; systemctl start "${units[2]}" "${units[0]}" "${units[1]}"
    # Scheduled backups and recovery points resume too (QC4-6): each timer whose unit exists.
    # Each one installed must be running again (M3-10): one that doesn't start keeps the restore in 'reopening', named.
    local t timers_down=""; for t in "$prefix-bank-backup@$handle.timer" "$prefix-offsite@$handle.timer"; do
      # (a read that fails is said, never "not installed")
      local fp; fp=$(systemctl show -p FragmentPath --value "$t") || die "couldn't read whether $t is installed: rerun to finish"
      [ -n "$fp" ] || continue
      # Installed with --no-start (a replacement host, QC-a3-16): its recovery timer waits for 'recovery.sh start'.
      if [ "$t" = "$prefix-offsite@$handle.timer" ] && [ -e "$TS/offsite/$handle/timer-held" ]; then continue; fi
      if ! systemctl enable --now "$t" >/dev/null 2>&1 || ! systemctl is-active --quiet "$t"; then timers_down="$timers_down $t"; fi
    done
    # Restored means running: the Square, its worker and its Bank up, answering, and not restarting (not merely the
    # files in place). A failure leaves 'reopening': fix the cause and rerun to finish.
    local sp bp
    sp=$(grep -m1 '^TS_PORT=' "$TS/config/$handle.env" | cut -d= -f2-); bp=$(grep -m1 '^TB_PUBLIC_PORT=' "$TS/config/bank/$handle.env" | cut -d= -f2-)
    # (J-r22 item 8, QC-j1-r22-o4: a state read that fails is said as such, never "not healthy")
    hrc=0; healthy 90 "${units[@]}" -- "$sp" "$bp" || hrc=$?
    [ "$hrc" != 2 ] || die "couldn't read the restored $handle's state to check its health (above; it isn't known to be unhealthy): run the same command again"
    [ "$hrc" = 0 ] || die "the restored $handle is not healthy (journalctl -u ${units[0]} -u ${units[1]} -u ${units[2]})"
    [ -z "$timers_down" ] || die "the restored $handle runs, but its recovery timer(s)$timers_down didn't start: no recovery points are made until they do (systemctl status$timers_down); fix that and run the restore again to finish"
    rwrite restored
  }
  p=$(rphase)
  # An unfinished restore is finished only with its own bundle (M2-23): never started, nor recorded as restored, from another.
  if [ "$p" = restoring ] || [ "$p" = reopening ]; then
    # One recorded before bundles' digests were (M3-18) can't be told from another bundle at the same path: it stops, and
    # the operator confirms the bundle (its sha256sum, as "bundle_sha256" in the record) or starts over.
    python3 -I -c 'import json, sys; sys.exit(0 if json.load(open(sys.argv[1])).get("bundle_sha256") else 1)' "$rstate" || die "an unfinished restore of $handle was recorded without its bundle's digest, so this bundle can't be shown to be that one. If it is (check it against your records), add \"bundle_sha256\": \"$bundle_sha\" to $rstate and run the restore again; if not, finish with the original bundle"
    python3 -I - "$rstate" "$bundle_sha" <<'PY' || die "an unfinished restore of $handle is of another bundle: run it again with that bundle to finish it (it is named in $rstate)"
import json, sys
sys.exit(0 if json.load(open(sys.argv[1])).get('bundle_sha256') == sys.argv[2] else 1)
PY
  fi
  if [ "$p" = reopening ]; then start_restored; say "finished starting the restored $handle"; exit 0; fi
  resuming=false; [ "$p" = restoring ] && resuming=true
  # The off-site key that sealed this bundle becomes this Square's (QC3-10), so its next bundles open with the same key.
  if [ -s "$keys/offsite.key" ]; then cmp -s "$key" "$keys/offsite.key" || die "$handle already has a different off-site key: refusing to mix backup lineages"; fi
  if [ "$resuming" = false ]; then [ -d "$sstate" ] && empty || die "$handle is not empty: restore goes into a fresh Square only"; fi
  scratch=$(mktemp -d "$SCRATCH/restore.$prefix.$handle.XXXXXX"); rmdir "$scratch"
  trap 'rm -rf "$scratch"' EXIT
  TS_OFFSITE_KEY="$key" bash "$0" drill "$bundle" "$scratch" || die "the bundle did not pass its drill"
  # The timers that were running, restored if this restore is refused (QC5-4).
  # (An explicit if: an inactive or missing timer must not end the loop with a failure under set -e/pipefail, QC6-1.)
  # (is-active's status kept apart: 0 running, 3 or 4 not, any other a read that failed)
  trc=; timers_were=
  for t in "$prefix-bank-backup@$handle.timer" "$prefix-offsite@$handle.timer"; do
    trc=0; systemctl is-active --quiet "$t" || trc=$?
    case "$trc" in 0) timers_were+="$t " ;; 3|4) ;; *) die "couldn't read $t's state (systemctl is-active exited $trc): nothing restored" ;; esac
  done
  # J consult 4 (Q1): the hold carries its owner; another owner's hold refuses first, before anything is masked.
  hold_units persistent "restore $handle" "${units[0]}" "${units[2]}" || die "$handle is held by another operation (above): nothing restored"
  # (J-r22 item 1: held, as install, cutover and run check: its flag and its drop-in both)
  is_held "${units[0]}" && is_held "${units[2]}" || die "the Square or its Bank is not held: nothing restored"
  systemctl mask "${units[1]}" "${others[@]}" >/dev/null 2>&1
  systemctl stop "${units[@]}" "${others[@]}" >/dev/null 2>&1 || true
  for u in "${units[@]}"; do not_running "$u" || die "$u is still running"; done
  systemctl start "${sockets[@]}"
  # Again, now that nothing writes (unless resuming a restore already under way). Only after this does the phase say
  # 'restoring' (QC4-2): a refusal here leaves no phase, so a rerun checks emptiness again rather than overwriting.
  if [ "$resuming" = false ]; then
    empty || { systemctl unmask "${units[1]}" "${others[@]}" >/dev/null 2>&1; unhold_units "restore $handle" "${units[0]}" "${units[2]}"; systemctl start "${units[2]}" "${units[0]}" "${units[1]}" >/dev/null 2>&1; [ -z "$timers_were" ] || systemctl start $timers_were >/dev/null 2>&1; die "$handle changed while it was being stopped: nothing restored, its services started again"; }
  fi
  rwrite restoring
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  sqb=$(ls -d "$scratch"/square-backup/*/ | head -1)
  if [ -d "$sstate" ]; then mv "$sstate" "$sstate.before-restore-$stamp"; fi
  install -d -m 0700 "$sstate"
  # Copied, then checked in place against the drilled backup's manifest (M2-13): a copy that failed or came out different
  # stops here, before the database is changed or anything reopens; the phase stays 'restoring', so a rerun copies again.
  cp -a "$sqb/." "$sstate/" || die "the Square's files could not all be copied into place: nothing reopened (fix the cause and run the restore again)"
  python3 -I - "$sstate" <<'PY' || die "the Square's files in place differ from the drilled backup: nothing reopened (run the restore again)"
import hashlib, json, os, sys
d = sys.argv[1]
m = json.load(open(os.path.join(d, 'manifest.json')))
def sha(p):
    h = hashlib.sha256()
    with open(p, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()
def same(f):
    p = os.path.join(d, f['path'])
    return os.path.isfile(p) and os.path.getsize(p) == f['size'] and sha(p) == f['sha256']
bad = [f['path'] for f in m['files'] if not same(f)]
print(json.dumps({'square_files_in_place': len(m['files']) - len(bad), 'differing': bad[:20]}))
sys.exit(1 if bad else 0)
PY
  rm -f "$sstate/manifest.json" "$sstate/verified.json"
  # The Square and its Bank run as two dynamic users (broad QC1-1): the restored files are root's until the Square's
  # first start, when systemd gives its whole state directory to its user (its top is then not that user's, so all of it
  # is re-owned). Never the Bank's user's.
  chown -R root:root "$sstate"
  install -d -o root -g root -m 0700 "$keys"
  for k in vault.key bank.key connectors.key bank-backup.key; do install -m 0400 -o root -g root "$scratch/keys/$k" "$keys/$k"; done
  [ -s "$keys/offsite.key" ] || install -m 0400 -o root -g root "$key" "$keys/offsite.key"
  # Every restore voids the copy's authority before anything listens (A3, backup/after-restore.ts): sign-ins, factors
  # (owner sign-in held until a reset link: cli owner:reset), agent keys, app grants, helpers, invitations, Roads (held),
  # endpoints, wake subscriptions, schedules, connections, the dollar budget, held changes, feeds and Presence; history
  # summaries the Bank's snapshot lacks queued again (QC2-12); the Square paused. As the Square's own user in its own
  # sandbox (its state directory becomes that user's, as at its first start), with this restore's start time, the same
  # on every rerun. A failure stops here: nothing reopens.
  started=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["started"])' "$rstate") || die "the restore record has no start time"
  bank_at=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["bank_snapshot_at"])' "$scratch/bundle-manifest.json") || die "the bundle names no Bank snapshot time"
  square_backup_props "$prefix" "$handle" || die "the Square's unit template can't be read"
  systemd-run --quiet --collect --wait --pipe --unit="$prefix-after-restore-$handle-$$" "${UNIT_PROPS[@]}" "$NODE" "$SRC/apps/square-server/dist/cli.js" backup:after-restore --started "$started" --bank-snapshot "$bank_at" >/dev/null \
    || die "the restored Square's authority could not be voided: nothing reopened (run the restore again)"
  # The Bank by its own restore (A3, QC-a1-rc-30): its earlier data moved aside, so it is reconciled as a lost bank is
  # (no earlier bank: paused, every app, device and connector credential revoked, collectors off, leased work withdrawn).
  # As its own backup unit's user, keys and sandbox, read from that unit's installed template; the backup key on stdin.
  tbbk=$(ls "$scratch"/bank/*.tbbk 2>/dev/null | head -1); [ -n "$tbbk" ] || die "no Bank backup in the bundle"
  if [ -d "$bstate/data" ]; then mv "$bstate/data" "$bstate/data.before-restore-$stamp"; fi
  if [ -d "$bstate/artifacts" ]; then mv "$bstate/artifacts" "$bstate/artifacts.before-restore-$stamp"; fi
  install -d -m 0700 "$bstate/data" "$bstate/artifacts" "$bstate/backups" "$bstate/backups/uploaded"
  install -m 0600 "$tbbk" "$bstate/backups/uploaded/$(basename "$tbbk")"
  chown -R --reference="$bstate" "$bstate/data" "$bstate/artifacts" "$bstate/backups"
  bank_backup_props "$prefix" "$handle" "$SRC" || die "the Bank backup unit's properties could not be read"
  for step in "restore:prepare $(basename "$tbbk") --uploaded --key-stdin" "restore:apply"; do
    # shellcheck disable=SC2086 # the step's words, fixed above
    systemd-run --quiet --collect --wait --pipe --unit="$prefix-bank-restore-$handle-$$" "${UNIT_PROPS[@]}" /bin/sh -c \
      'TB_SQUARE_KEY_FILE=$CREDENTIALS_DIRECTORY/square-key TB_CONNECTORS_KEY_FILE=$CREDENTIALS_DIRECTORY/connectors-key TB_BACKUP_KEY_FILE=$CREDENTIALS_DIRECTORY/backup-key exec "$0" dist/cli.js "$@"' \
      "$NODE" $step < "$scratch/keys/bank-backup.key" >/dev/null || die "the Bank's own restore did not complete ($step): nothing reopened (run the restore again)"
  done
  # The Bank holds the Square's pause too before it starts (M3-21): paused, with no lease (the snapshot's would let its AI
  # work run until it lapsed, whatever the Square's worker manages), its command number kept, so the Square's next
  # numbered command (paused, until the owner resumes) applies.
  python3 -I - "$bstate/data/tensorbank.db" <<'PY' || die "could not pause the restored Bank's AI work"
import sqlite3, sys
d = sqlite3.connect(sys.argv[1])
if d.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'square_state'").fetchone():
    d.execute("INSERT INTO square_state (k, v) VALUES ('square_paused', '1') ON CONFLICT(k) DO UPDATE SET v = '1'")
    d.execute("DELETE FROM square_state WHERE k = 'square_paused_at'")
    d.commit()
print('the restored Bank is paused until its Square says otherwise')
PY
  # Everything restored is on disk (M3-20) before 'reopening' is recorded (after which a rerun copies nothing again): each
  # file system holding it is flushed whole (sync -f), not just the three directories' own entries.
  sync -f "$sstate" "$bstate" "$keys"
  rwrite reopening
  start_restored
  say "restored $(basename "$bundle") into $handle (its earlier state kept as *.before-restore-$stamp); it is paused and signed out, and its owner's sign-in is held: give the owner a reset link (tensorsquare $handle owner:reset --confirm <username>) to set a new password and authenticator, then add your passkeys and new recovery codes again, review its agents, connections, feeds and Presence, then resume it"
  exit 0
fi

no_start=false
if [ "$cmd" = install ] && [ "${2:-}" = --no-start ]; then no_start=true; set -- "$1" "${@:3}"; fi
handle="${2:-}"
[[ "$handle" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "usage: recovery.sh key-init|install [--no-start]|start|run|status <handle> | drill <bundle> <scratch> | restore <bundle> <handle>" >&2; exit 64; }
keys=$TS/keys/$handle
out=$TS/offsite/$handle
sstate=/var/lib/private/tensorsquare/$handle
bstate=/var/lib/private/tensorsquare-bank/$handle
env_file=$TS/config/$handle.env
bank_env=$TS/config/bank/$handle.env
[ -f "$env_file" ] && [ -f "$bank_env" ] || die "no Square called $handle"

# A lineage (A3, QC-a1-design-19): the off-site key's check value (an HMAC of a fixed text under it: it names the key's
# lineage and proves nothing else), kept beside the bundles. Recorded once; every run compares it before it seals or
# prunes, so a changed key never starts a second lineage or rotates out the bundles the first one can still open.
key_check() { python3 -I -c 'import hashlib, hmac, sys; k = open(sys.argv[1], "rb").read().strip(); print(hmac.new(k, b"tensorsquare recovery key check v1", hashlib.sha256).hexdigest())' "$1"; }
lineage_check() {
  local f="$out/lineage.json" now; now=$(key_check "$keys/offsite.key") || die "the off-site key can't be read"
  if [ -f "$f" ]; then
    [ "$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["key_check"])' "$f")" = "$now" ] \
      || die "the off-site key is not the one this Square's bundles are sealed under: refusing to seal or prune (put the original key back)"
  else
    # The first record (QC-a3-4): bundles already here (an upgrade from before lineages) are the lineage, so the key
    # must open the newest of them before it is pinned.
    # QC-j1-r13-21: the switch's pinned point (promote.sh, pinned/) counts as a bundle here too.
    local newest; newest=$( { ls -1t "$out"/*.tar.gpg "$out"/pinned/*.tar.gpg 2>/dev/null || true; } | head -1)
    if [ -n "$newest" ]; then
      gpg_open "$keys/offsite.key" "$newest" 2>/dev/null | tar -tf - > /dev/null 2>&1 \
        || die "the off-site key does not open $(basename "$newest"), the newest bundle here: refusing to record it (put the original key back)"
    fi
    ( umask 077; printf '{"key_check": "%s"}\n' "$now" > "$f.tmp" && sync "$f.tmp" && mv "$f.tmp" "$f" )
  fi
}

key_init() {
  install -d -o root -g root -m 0700 "$TS/offsite" "$out" "$keys"
  # A missing key is never silently replaced (QC2-11): bundles already sealed would no longer open with it.
  [ ! -s "$keys/offsite.key" ] || die "$handle already has an off-site key"
  if ls "$out"/*.tar.gpg >/dev/null 2>&1 || ls "$out"/pinned/*.tar.gpg >/dev/null 2>&1 || [ -e "$out/status.json" ] || [ -e "$out/offhost-ack.json" ] || [ -e "$out/lineage.json" ]; then
    die "$handle has bundles sealed under an off-site key: put that key back ($keys/offsite.key) instead of making a new one"
  fi
  ( umask 077; head -c 32 /dev/urandom | base64 | tr -d '\n=' > "$keys/offsite.key.$$" && sync "$keys/offsite.key.$$" && ln "$keys/offsite.key.$$" "$keys/offsite.key"; rm -f "$keys/offsite.key.$$" )
  chmod 0400 "$keys/offsite.key"
  lineage_check
  say "made $keys/offsite.key (keep a copy off this server: the off-host pull stores one on its first pull)"
}

start_timer() {
  # While a cutover is closed the timer is held (masked): runs by hand (recovery.sh run) still work; open starts it.
  if [ "$(systemctl is-enabled "$prefix-offsite@$handle.timer" 2>/dev/null)" = masked ]; then say "recovery timer held until the cutover opens; run recovery.sh run by hand meanwhile"; return 0; fi
  systemctl enable --now "$prefix-offsite@$handle.timer" >/dev/null
  rm -f "$out/timer-held"
  say "recovery points on for $handle: $(systemctl list-timers --no-pager "$prefix-offsite@$handle.timer" | sed -n 2p)"
}

install_units() {
  install -d -o root -g root -m 0700 "$TS/offsite" "$out"
  # The key is never made in passing (QC-a1-design-18): a new Square makes it with key-init; a replacement host puts its
  # saved key back, and it is checked against this Square's lineage before anything is installed.
  [ -s "$keys/offsite.key" ] || die "no off-site key for $handle: run 'recovery.sh key-init $handle' (a new Square), or put its saved key back (a replacement host)"
  lineage_check
  # Its memory bounded (broad QC4-3), as the Bank's own backup unit's is (deploy/transient.sh recovery_memory_max): the
  # drill restores a Bank backup here. Rerunning install (idempotent) brings an older unit up to date.
  local mem; mem=$(recovery_memory_max "$prefix") || die "the Bank backup unit's memory limit could not be read (deploy/install.sh first)"
  printf '%s\n' "[Unit]" "Description=TensorSquare %i: recovery point and off-host bundle" "After=$prefix@%i.service" \
    "[Service]" "Type=oneshot" "Environment=TS_UNIT_PREFIX=$prefix" "Environment=TS_SRC=$SRC" "ExecStart=/bin/bash $SRC/deploy/recovery.sh run %i" "Nice=10" "TimeoutStartSec=20min" "MemoryMax=$mem" > "/etc/systemd/system/$prefix-offsite@.service"
  printf '%s\n' "[Unit]" "Description=TensorSquare %i: recovery point twice an hour" "[Timer]" "OnCalendar=*-*-* *:05,35:00" "AccuracySec=1s" "Persistent=true" "[Install]" "WantedBy=timers.target" > "/etc/systemd/system/$prefix-offsite@.timer"
  chmod 0644 "/etc/systemd/system/$prefix-offsite@.service" "/etc/systemd/system/$prefix-offsite@.timer"
  systemctl daemon-reload
  # A replacement host (QC-a1-design-20): installed, nothing started, until its restore is done and checked (start).
  if [ "$no_start" = true ]; then ( umask 077; : > "$out/timer-held" ); say "installed for $handle, nothing started: restore its bundle (recovery.sh restore), check it, then recovery.sh start $handle"; return 0; fi
  start_timer
}

RECOVERY_SLOTS=2
RECOVERY_SLOT_WAIT=900
take_slot() { # one of the host's recovery slots (flock on /run/tensorsquare-recovery.slot<N>, fd 6), held until exit
  local i end=$(( $(date +%s) + RECOVERY_SLOT_WAIT ))
  while :; do
    for i in $(seq 1 "$RECOVERY_SLOTS"); do
      exec 6>>"/run/tensorsquare-recovery.slot$i"
      rc=0; flock -n -E 75 6 || rc=$?
      [ "$rc" = 0 ] && return 0
      [ "$rc" = 75 ] || die "couldn't take the recovery slot $i (flock exit $rc)"
    done
    exec 6>&-
    [ "$(date +%s)" -lt "$end" ] || return 1
    sleep 2
  done
}

run_once() {
  [ -s "$keys/offsite.key" ] || die "no off-site key (recovery.sh key-init first)"
  for k in vault.key bank.key connectors.key bank-backup.key; do [ -s "$keys/$k" ] || die "$keys/$k is missing"; done
  install -d -o root -g root -m 0700 "$TS/offsite" "$out"
  # One run at a time (the timer and a run by hand): the next waits for this one.
  # QC-j1-r12-19: only flock's own timeout (75) is "still going"; any other failure is said as such.
  exec 8>"$out/.run.lock"; rc=0; flock -w 1200 -E 75 8 || rc=$?
  [ "$rc" = 0 ] || { [ "$rc" = 75 ] && die "another recovery run is still going"; die "couldn't take the recovery run's lock (flock exit $rc)"; }
  # Under the lock no other run of this Square works: what an interrupted one left goes, its gathered set (in the
  # scratch root, QC-j1-r8-12) and its half-sealed bundle (the only thing a run puts here before it is published), and
  # what older releases left here and in offsite/.
  scratch_root; sweep_old_work; sweep_own work
  find "$out" -mindepth 1 -maxdepth 1 -name '.*.partial' -delete || die "couldn't remove a half-sealed bundle an earlier run left in $out"
  # At most RECOVERY_SLOTS recovery points made at once on this host (broad QC4-3): every Square's timer fires at :05 and
  # :35, and each run (the Bank's backup, sealing, the drill's restore) takes memory up to its units' limits. The others
  # wait their turn (before any barrier, so a wait never holds a Square), up to RECOVERY_SLOT_WAIT seconds; past that the
  # run is refused and the next one, half an hour later, tries again.
  take_slot || die "the host is busy with $RECOVERY_SLOTS other recovery points for over $RECOVERY_SLOT_WAIT s: no recovery point now"
  # (Globals, not locals: the EXIT trap below runs after this function has returned.)
  work=$(mktemp -d "$SCRATCH/work.$prefix.$handle.XXXXXX")
  # QC-j1-r18-8: a signal ends the run (the EXIT trap then cleans up once); bash would otherwise go on after the trap.
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' INT TERM
  # 1. One coherent restore point (operator check 3): every writer that touches both stores (the Square, which carries
  # agents' and the owner's calls into the Bank, and its worker) is stopped behind a short barrier while BOTH are
  # snapshotted. They are held (deploy/hold.sh), never masked: the Square's socket keeps its port the whole time, and a
  # connection that arrives meanwhile waits in the backlog until the barrier lifts, then is served by the restarted
  # Square. No code of either runs while held, so nothing is written. The barrier's length is logged and in the
  # manifest; the Square's port is checked listening (ss) at both ends of it. The Bank keeps running: what it writes on
  # its own (AI work, its timers) never refers to the Square. The barrier is a runtime hold, lifted on any exit.
  # Never alongside a cutover, restore or promotion of this Square (QC4-1): their per-Square lock, and none of their
  # persistent holds may be in place (this run lifts only its own runtime hold).
  # The shared lock exists from the first run on (QC5-3): only its own folder is made if missing, no parent re-owned.
  [ -d "$TS/cutover/state" ] || install -d -m 0700 "$TS/cutover/state"
  exec 7>>"$TS/cutover/state/$prefix-$handle.lock"; rc=0; flock -n -E 75 7 || rc=$?
  [ "$rc" = 0 ] || { [ "$rc" = 75 ] && die "a cutover, restore or promotion of $handle is in progress: no recovery point now"; die "couldn't take $handle's lock (flock exit $rc)"; }
  # QC-j1-r10-5: an older restore's folder only under the per-Square lock that restore held.
  sweep_old_restore
  for u in "$prefix@$handle.service" "$prefix-worker@$handle.service"; do
    [ -e "$HOLD_PERSIST/$u" ] && die "$u is held by an unfinished cutover, restore or promotion: finish that first"
  done
  local wf="$out/.barrier-worker"
  local b0; b0=$(date +%s.%N)
  local sport; sport=$(grep -m1 '^TS_PORT=' "$env_file" | cut -d= -f2-)
  barrier_off() {
    # J-r20 item 6 (QC-j1-r20-5): a lift that fails (a flag that can't be read) starts nothing that would wait in the
    # flag left: said; the next run of the same owner lifts it.
    if ! unhold_units_runtime "run $handle" "$prefix@$handle.service" "$prefix-worker@$handle.service" > /dev/null 2>&1; then
      echo "the barrier's own flag couldn't be lifted (a flag that can't be read or removed): nothing started; the next recovery run lifts it" >&2; return 1
    fi
    barrier_restart
  }
  # J-r22 item 8 (QC-j1-r22-8): the restart after a lift that succeeded, tracked apart from the lift: the trap from the
  # lift on runs it once the lift has succeeded (a TERM inside the lift's wait), and never twice.
  barrier_restarted=
  barrier_restart() {
    # (the once-mark is set after the worker's start, so a signal inside the Square's start still
    # starts the worker from the trap; the starts are idempotent)
    [ -z "$barrier_restarted" ] || return 0
    systemctl start "$prefix@$handle.socket" "$prefix@$handle.service" >/dev/null 2>&1 || true
    # The saved worker state is kept until the worker is really running again (QC5-5): a later run retries it. With no
    # word read yet (QC-j1-r19-12: a signal right after the hold), the worker is left as it is, and any saved state kept.
    if [ -z "${w_was:-}" ]; then :
    elif [ "$w_was" = running ] || [ "$w_was" = active ]; then systemctl start "$prefix-worker@$handle.service" >/dev/null 2>&1 && [ "$(unit_state "$prefix-worker@$handle.service" 2> /dev/null | cut -d' ' -f1)" = running ] && rm -f "$out/.barrier-worker"; else rm -f "$out/.barrier-worker"; fi
    barrier_restarted=1
  }
  # QC-j1-r16-24: the restart trap is armed only once this run's own hold is placed: a hold refused (another owner's)
  # starts nothing, so nothing waits in that hold under this run's lock; a hold this call placed in part is lifted.
  # J-r20 item 6 (QC-j1-r20-4): a signal inside hold_units lifts what it placed and starts nothing (nothing stopped yet).
  trap 'unhold_units_runtime "run $handle" "$prefix@$handle.service" "$prefix-worker@$handle.service" > /dev/null 2>&1; rm -rf "$work"' EXIT
  hold_units runtime "run $handle" "$prefix@$handle.service" "$prefix-worker@$handle.service" || { unhold_units_runtime "run $handle" "$prefix@$handle.service" "$prefix-worker@$handle.service" > /dev/null 2>&1 || true; die "$handle is held by another operation (above): no recovery point now"; }
  # QC-j1-r19-12: the lift is armed as soon as this run's own hold is placed (a signal from here on lifts it once).
  w_was=
  trap 'barrier_off; rm -rf "$work"' EXIT
  # Whether the worker ran, recorded durably before the barrier (QC4-5): an interrupted run's successor restores it.
  # QC-j1-r17-7: saved only once this run's own hold is placed (a refused run leaves none behind). J consult 5 (the
  # barrier column; QC-j1-r18-11): the worker's word from hold.sh's table, read every run (QC-j1-r19-13): running is
  # stopped and started after; idle and failed are left as they are; restarting (a crash loop), or a read that fails,
  # refuses before anything stops (the trap lifts the hold). A state an earlier run saved (cut off with the worker
  # stopped) only adds "start it after"; an older run's "active" reads as running.
  local wst wrc=0 w_now; wst=$(unit_state "$prefix-worker@$handle.service" "run $handle") || wrc=$?
  w_now=${wst%% *}
  case "$wrc:$w_now" in
    0:running|0:idle|0:failed) ;;
    0:restarting) die "the worker is restarting: no recovery point now" ;;
    *) die "couldn't read the worker's state (${w_now:-no row}): no recovery point now" ;;
  esac
  local saved=; [ ! -s "$wf" ] || saved=$(cat "$wf")
  case "$saved" in running|active) w_now=running ;; esac
  w_was=$w_now
  echo "$w_was" > "$wf"; sync "$wf"
  systemctl stop "$prefix-worker@$handle.service" "$prefix@$handle.service"
  for u in "$prefix@$handle.service" "$prefix-worker@$handle.service"; do not_running "$u" || die "$u did not stop for the barrier"; is_held "$u" || die "$u is not held"; done
  listening "$sport" || die "the Square's port $sport is not listening at the start of the barrier"
  # The Bank's backup as its own backup unit runs it, as a transient unit: it works whether or not that unit is held (a
  # closed cutover holds it), so the first recovery point can precede open. Its user, keys and sandbox (no network, no
  # config, no Square) are that unit's own, read from its installed template (deploy/transient.sh, broad QC1-3), never
  # restated here. A transient unit expands no specifiers (%d): the key paths come from $CREDENTIALS_DIRECTORY inside it.
  bank_backup_props "$prefix" "$handle" "$SRC" || die "the Bank backup unit's properties could not be read"
  # (the Bank keeps serving through the barrier, and a write of its own can hold SQLite's lock past the
  # backup's 5 s busy timeout ("database is locked"). That one error, and only on the first
  # try, is tried once more 10 s later; any other failure, or a second, stops the run as before. Its output is kept
  # and said.)
  # (QC-post-ship-4: a lock that comes after the backup was published (the run's record written last) would make and
  # prune a second generation: a .tbbk newer than this mark is the backup, taken as it is, never made again)
  local bt brc bnew; : > "$work/bank-backup.start"
  for bt in 1 2; do
    brc=0
    systemd-run --quiet --collect --wait --pipe --unit="$prefix-recovery-bank-$handle-$$" "${UNIT_PROPS[@]}" /bin/sh -c \
      'TB_SQUARE_KEY_FILE=$CREDENTIALS_DIRECTORY/square-key TB_CONNECTORS_KEY_FILE=$CREDENTIALS_DIRECTORY/connectors-key TB_BACKUP_KEY_FILE=$CREDENTIALS_DIRECTORY/backup-key exec "$0" dist/cli.js backup:run' \
      "$NODE" < /dev/null > "$work/bank-backup.log" 2>&1 || brc=$?
    cat "$work/bank-backup.log" >&2
    [ "$brc" != 0 ] || break
    if [ "$bt" = 1 ] && grep -q 'database is locked' "$work/bank-backup.log"; then
      bnew=; [ ! -d "$bstate/backups/nightly" ] || bnew=$(find "$bstate/backups/nightly" -maxdepth 1 -name '*.tbbk' -newer "$work/bank-backup.start" | head -n 1) || bnew=
      if [ -n "$bnew" ]; then say "the Bank's database was busy (database is locked) after its backup $(basename "$bnew") was made: that backup is taken, not made again"; break; fi
      say "the Bank's database was busy (database is locked): its backup is tried once more in 10 s"; sleep 10; continue
    fi
    die "the Bank backup did not run"
  done
  local tbbk; tbbk=$(ls -1t "$bstate/backups/nightly/"*.tbbk 2>/dev/null | head -1)
  [ -n "$tbbk" ] && [ "$(( $(date +%s) - $(stat -c %Y "$tbbk") ))" -lt 900 ] || die "no fresh Bank backup"
  # The Square's backup as its square process: the same user, keys and sandbox, from tensorsquare@'s template.
  local sb
  square_backup_props "$prefix" "$handle" || die "the Square's unit properties could not be read"
  sb=$(systemd-run --quiet --collect --wait --pipe --unit="$prefix-backup-$handle-$$" "${UNIT_PROPS[@]}" "$NODE" "$SRC/apps/square-server/dist/cli.js" backup:run) || die "the Square backup failed"
  listening "$sport" || die "the Square's port $sport stopped listening during the barrier"
  local port_held=yes
  # J-r21 item 7 (QC-j1-r21-6): from the lift on, the trap lifts, and restarts only once that lift has succeeded (J-r22
  # item 8: a TERM inside the lift's wait leaves the worker running again; nothing started twice); a lift that fails
  # stops the run here, before the health check (whose probe would start the Square into the flag left)
  trap 'if unhold_units_runtime "run $handle" "$prefix@$handle.service" "$prefix-worker@$handle.service" > /dev/null 2>&1; then barrier_restart; fi; rm -rf "$work"' EXIT
  barrier_off || die "the barrier's own hold couldn't be lifted (above): the Square isn't started; the next recovery run lifts it"
  local b1; b1=$(date +%s.%N)
  local barrier_s; barrier_s=$(python3 -I -c "print(round($b1 - $b0, 1))")
  local back=("$prefix@$handle.service"); { [ "$w_was" = running ] || [ "$w_was" = active ]; } && back+=("$prefix-worker@$handle.service")
  local hrc=0; healthy 60 "${back[@]}" -- "$(grep -m1 '^TS_PORT=' "$env_file" | cut -d= -f2-)" || hrc=$?
  [ "$hrc" != 2 ] || die "couldn't read the Square's state after the barrier to check its health (above; it isn't known to be unhealthy)"
  [ "$hrc" = 0 ] || die "the Square did not come back healthy after the barrier"
  say "barrier: the Square and its worker were held for ${barrier_s} s while both stores were snapshotted (epoch $b0 to $b1; its port listening at both ends)"
  local sid sat; read -r sid sat < <(python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); d["verified"] is True or sys.exit(1); print(d["id"], d["created_at"])' "$sb") || die "the Square backup did not verify"
  [[ "$sid" =~ ^bak_[0-9TZ]+_[0-9a-f]+$ ]] || die "unexpected backup id"
  # 2. The paired set in one directory tree, its manifest, then sealed and opened again before it is published.
  mkdir -p "$work/set/square-backup" "$work/set/bank" "$work/set/keys" "$work/set/config"
  cp -a "$sstate/backups/$sid" "$work/set/square-backup/"
  cp -a "$tbbk" "$work/set/bank/"
  for k in vault.key bank.key connectors.key bank-backup.key; do cp -a "$keys/$k" "$work/set/keys/"; done
  cp -a "$env_file" "$work/set/config/$handle.env"; cp -a "$bank_env" "$work/set/config/bank-$handle.env"
  local stamp
  stamp=$(BARRIER_S="$barrier_s" python3 -I - "$work/set" "$sat" "$(basename "$tbbk")" "$sid" "$handle" <<'PY'
import datetime as dt, hashlib, json, os, re, sys
root, sq_at, tbbk, sid, handle = sys.argv[1:]
b = re.match(r'tensorbank-(\d{8}T\d{6}Z)\.tbbk$', tbbk).group(1)
bank_at = dt.datetime.strptime(b, '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)
square_at = dt.datetime.fromisoformat(sq_at.replace('Z', '+00:00'))
snap = min(bank_at, square_at)
def sha(p):  # in 1 MB pieces (broad QC4-3): memory stays the same whatever a member's size (the .tbbk is the Bank's all)
    h = hashlib.sha256()
    with open(p, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()
files = []
for d, _, fs in os.walk(root):
    for f in sorted(fs):
        p = os.path.join(d, f)
        files.append({'path': os.path.relpath(p, root), 'sha256': sha(p), 'bytes': os.path.getsize(p)})
m = {'kind': 'tensorsquare-recovery-bundle', 'version': 1, 'handle': handle, 'snapshot_at': snap.strftime('%Y-%m-%dT%H:%M:%SZ'),
     'bank_snapshot_at': bank_at.strftime('%Y-%m-%dT%H:%M:%SZ'), 'square_snapshot_at': square_at.strftime('%Y-%m-%dT%H:%M:%SZ'),
     'skew_seconds': int(abs((square_at - bank_at).total_seconds())), 'square_backup': sid, 'bank_backup': tbbk,
     'consistency': 'one restore point: the Square and its worker (every writer touching both stores) held behind a barrier while the Bank, then the Square, were snapshotted', 'barrier_seconds': float(os.environ.get('BARRIER_S', '0')),
     'files': files}
json.dump(m, open(os.path.join(root, 'bundle-manifest.json'), 'w'), indent=2)
print(snap.strftime('%Y%m%dT%H%M%SZ'))
PY
) || die "the manifest could not be made"
  local tmp="$out/.$stamp.partial"
  lineage_check
  tar -C "$work/set" -cf - . | gpg --batch --quiet --yes --symmetric --cipher-algo AES256 --s2k-digest-algo SHA512 --pinentry-mode loopback --passphrase-file "$keys/offsite.key" -o "$tmp" || { rm -f "$tmp"; die "sealing failed"; }
  rm -rf "$work/set"
  TS_OFFSITE_KEY="$keys/offsite.key" bash "$0" drill "$tmp" "$work/drill" > "$work/drill.log" 2>&1 || { rm -f "$tmp"; cat "$work/drill.log" >&2; die "the sealed bundle failed its drill"; }
  sync "$tmp"
  mv "$tmp" "$out/$stamp.tar.gpg"
  ( cd "$out" && sha256sum "$stamp.tar.gpg" > "$stamp.tar.gpg.sha256" )
  python3 -I - "$out/status.json" "$stamp" "$sid" "$(basename "$tbbk")" "$(stat -c %s "$out/$stamp.tar.gpg")" "$(tail -2 "$work/drill.log" | head -1)" <<'PY'
import json, sys
f, stamp, sid, tbbk, size, drill = sys.argv[1:]
json.dump({'newest': f'{stamp}.tar.gpg', 'snapshot_at': stamp, 'square_backup': sid, 'bank_backup': tbbk, 'bytes': int(size), 'drill': drill}, open(f, 'w'), indent=2)
PY
  ls -1t "$out"/*.tar.gpg | tail -n +49 | while read -r old; do rm -f "$old" "$old.sha256"; done
  say "recovery point $stamp sealed and drilled: square $sid, bank $(basename "$tbbk"), $(stat -c %s "$out/$stamp.tar.gpg") bytes"
  # The always-on side of the off-host check (QC2-10): an off-host copier acknowledges each bundle it verified; a stale
  # or missing acknowledgement is reported here every half hour (journal), whether or not the copier is running.
  status >/dev/null || say "WARNING: the off-host copy is stale or unacknowledged ($(status 2>/dev/null || true))"
}

# The two ages that matter: of the newest bundle made here, and of the newest one an off-host copier verified and
# acknowledged (offhost-ack.json, written after its own independent check; no copier ships in this tree yet). Both are snapshot ages, not file
# times. The off-host one is the recovery point that survives losing this server; over 60 minutes either is stale.
status() {
  python3 -I - "$out" "$(systemctl is-active "$prefix-offsite@$handle.timer" 2>/dev/null || true)" <<'PY'
import datetime as dt, glob, json, os, sys
out, timer = sys.argv[1], sys.argv[2]
now = dt.datetime.now(dt.timezone.utc)
def age(stamp):
    return int((now - dt.datetime.strptime(stamp, '%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc)).total_seconds())
names = sorted(os.path.basename(p)[:-8] for p in glob.glob(os.path.join(out, '*.tar.gpg')))
ack = None
try: ack = json.load(open(os.path.join(out, 'offhost-ack.json')))
except Exception: pass
here = age(names[-1]) if names else None
# The age of what the off-host copier verified, from the snapshot time it read inside the bundle (QC3-11), not from a file name.
off = None
if ack and ack.get('snapshot_at'):
    off = int((now - dt.datetime.strptime(ack['snapshot_at'], '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=dt.timezone.utc)).total_seconds())
r = {'newest_here': names[-1] if names else None, 'age_here_seconds': here, 'offhost_verified': ack.get('snapshot') if ack else None,
     'offhost_age_seconds': off, 'offhost_verified_at': ack.get('verified_at') if ack else None, 'timer': timer}
r['stale'] = here is None or here > 3600 or off is None or off > 3600
print(json.dumps(r)); sys.exit(2 if r['stale'] else 0)
PY
}
case "$cmd" in
  key-init) key_init ;;
  install) install_units ;;
  start) start_timer ;;
  run) run_once ;;
  status) status ;;
  *) echo "usage: recovery.sh key-init|install [--no-start]|start|run|status <handle> | drill <bundle> <scratch> | restore <bundle> <handle>" >&2; exit 64 ;;
esac
