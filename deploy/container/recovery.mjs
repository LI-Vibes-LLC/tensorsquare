// The image's recovery points and restore (A3). Plain Node, no product code: the supervisor runs it as
// the container's root; the products' own backup and restore steps run as their users (supervisor.mjs).
//
// A recovery point is the paired set deploy/recovery.sh makes, in the same format, so either install's tools open it:
//   square-backup/<id>/...   the Square's own backup (its databases, custody, artifacts, its secrets), checked when made
//   bank/<name>.tbbk         the Bank's own encrypted backup (database and originals)
//   keys/                    vault.key, bank.key, connectors.key, bank-backup.key (the .tbbk's key)
//   bundle-manifest.json     every member's SHA-256 and size; when each half was taken; the skew between them
// sealed whole under keys/recovery.key (the owner keeps a copy off the host: without it a bundle can't be opened) and
// kept in /data/recovery, the newest 48. Left out: the recovery key itself, the secret files the CLI writes in keys/,
// and the Square's plan tokens (its backup never holds them).
//
// Sealing and opening are this module's one pair of functions (seal, openSealed): gnupg (AES-256, the format
// recovery.sh writes). A Node-only format would replace these two and nothing else.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { keyCheckOf } from './keys.mjs';

export const KEEP = 48;
export const BUNDLE_KIND = 'tensorsquare-recovery-bundle';
/** The keys a bundle carries (recovery.sh's set): a restore needs every one. */
export const BUNDLE_KEYS = ['vault.key', 'bank.key', 'connectors.key', 'bank-backup.key'];
const STAMP = /^\d{8}T\d{6}Z$/;
const BANK_NAME = /^tensorbank-(\d{8}T\d{6}Z)\.tbbk$/;

/** A fixed error: never a path found on the volume, a value or a key. */
export class RecoveryError extends Error {}

const sh = (script, args, opts = {}) => spawnSync('/bin/bash', ['-c', `set -euo pipefail; ${script}`, 'recovery', ...args], { stdio: ['ignore', 'ignore', 'pipe'], ...opts });

/** A private GnuPG home for one call (gpg wants one; nothing in it outlives the call). */
function withGpgHome(fn) {
  const home = fs.mkdtempSync('/dev/shm/tensorsquare-gpg-');
  fs.chmodSync(home, 0o700);
  try {
    return fn(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Seals a folder's contents into `file` (tar, then gpg AES-256) and flushes it; on a failure, removes it and throws. */
export function sealFile(srcDir, keyFile, file) {
  const r = withGpgHome((home) =>
    sh('tar -C "$1" -cf - . | GNUPGHOME="$4" gpg --batch --quiet --yes --symmetric --cipher-algo AES256 --s2k-digest-algo SHA512 --pinentry-mode loopback --passphrase-file "$2" -o "$3"', [srcDir, keyFile, file, home]),
  );
  if (r.status !== 0) {
    fs.rmSync(file, { force: true });
    throw new RecoveryError('the recovery point could not be sealed');
  }
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Seals a folder's contents into one file under a key file, written in full or not at all. */
export function seal(srcDir, keyFile, outFile) {
  const tmp = `${outFile}.${randomBytes(6).toString('hex')}.partial`;
  sealFile(srcDir, keyFile, tmp);
  fs.renameSync(tmp, outFile);
  fsyncDir(path.dirname(outFile));
}

/** Opens a sealed file into an empty folder; a wrong key, or an altered file, opens nothing usable and is refused. */
export function openSealed(file, keyFile, destDir) {
  const r = withGpgHome((home) => sh('GNUPGHOME="$4" gpg --batch --quiet --decrypt --pinentry-mode loopback --passphrase-file "$2" "$1" | tar -C "$3" -xf - --no-same-owner', [file, keyFile, destDir, home]));
  if (r.status !== 0) throw new RecoveryError('the bundle does not open with this key (a wrong key, or the file was changed)');
}

export function fsyncDir(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** SHA-256 of a file, read in 1 MB pieces. */
export function sha256File(file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** Every plain file under a folder, relative, sorted. Links and other kinds are refused (a bundle holds none). */
function filesUnder(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile()) out.push(r);
      else throw new RecoveryError('a bundle holds only folders and plain files');
    }
  };
  walk(root, '');
  return out.sort();
}

const isoSec = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const fromStamp = (s) => new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);

/**
 * Writes bundle-manifest.json for a set folder holding square-backup/<id>/, bank/<name>.tbbk and keys/: recovery.sh's
 * fields. The set's snapshot time is the older of the two halves. Returns that time as a stamp (the bundle's name).
 */
export function writeManifest(setDir, o) {
  const m = BANK_NAME.exec(o.bankBackup);
  if (!m) throw new RecoveryError("the Bank's backup has no time in its name");
  const bankAt = fromStamp(m[1]);
  const squareAt = new Date(o.squareCreatedAt);
  if (Number.isNaN(squareAt.getTime())) throw new RecoveryError("the Square's backup has no time");
  const snap = bankAt < squareAt ? bankAt : squareAt;
  const files = filesUnder(setDir).map((p) => ({ path: p, sha256: sha256File(path.join(setDir, p)), bytes: fs.statSync(path.join(setDir, p)).size }));
  const manifest = {
    kind: BUNDLE_KIND,
    version: 1,
    handle: o.handle,
    snapshot_at: isoSec(snap),
    bank_snapshot_at: isoSec(bankAt),
    square_snapshot_at: isoSec(squareAt),
    skew_seconds: Math.round(Math.abs(squareAt - bankAt) / 1000),
    square_backup: o.squareBackup,
    bank_backup: o.bankBackup,
    consistency: 'paired: the Bank, then the Square, each snapshotted on its own; what they share is reconciled by a restore',
    image: o.image ?? null,
    // I2: the commit the image was built from (a full id, else unknown).
    commit: typeof o.commit === 'string' && /^[0-9a-f]{40}$/.test(o.commit) ? o.commit : 'unknown',
    files,
  };
  fs.writeFileSync(path.join(setDir, 'bundle-manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return isoSec(snap).replace(/[-:]/g, '');
}

/**
 * The Square's own backup against its own manifest (a3-qc2, class R5): every file it lists there with its size and
 * hash, and nothing it doesn't list. The bundle's manifest proves the set wasn't changed after sealing; this proves the
 * backup was whole when it was made. Throws a fixed error.
 */
export function checkSquareBackup(dir) {
  let m;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new RecoveryError("the bundle's Square backup has no readable manifest");
  }
  if (m?.format !== 'tensorsquare-backup/1' || !Array.isArray(m.files)) throw new RecoveryError("the bundle's Square backup has no manifest of its kind");
  // A backup's databases are whole single files (VACUUM INTO): a write-ahead log or journal beside one would be checked
  // here and then left behind by the restore, which places only the databases (rc3-2).
  if (filesUnder(dir).some((p) => /\.db-(wal|shm|journal)$/.test(p))) throw new RecoveryError("the bundle's Square backup holds a database's log or journal: a backup's databases are single files");
  const listed = new Set();
  for (const f of m.files) {
    if (typeof f?.path !== 'string' || f.path.startsWith('/') || f.path.split('/').includes('..')) throw new RecoveryError("the bundle's Square backup lists a file outside it");
    const p = path.join(dir, f.path);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size !== f.size || sha256File(p) !== f.sha256) throw new RecoveryError("the bundle's Square backup is not whole (a file differs from its own manifest)");
    listed.add(f.path);
  }
  // Besides its manifest, a backup's folder holds one file of its own: verified.json, its verification's status
  // (backup/backups.ts), written after the manifest.
  for (const p of filesUnder(dir)) if (p !== 'manifest.json' && p !== 'verified.json' && !listed.has(p)) throw new RecoveryError("the bundle's Square backup holds a file its manifest doesn't list");
}

/**
 * Checks an opened bundle against its manifest: its kind, every member there with its hash, nothing else, the keys,
 * one Square backup and one Bank backup. Returns the manifest, or throws a fixed error.
 */
export function checkOpened(dir) {
  let m;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'bundle-manifest.json'), 'utf8'));
  } catch {
    throw new RecoveryError('the bundle has no readable manifest');
  }
  if (m?.kind !== BUNDLE_KIND || m.version !== 1 || !Array.isArray(m.files)) throw new RecoveryError('this is not a TensorSquare recovery bundle');
  const listed = new Map(m.files.map((f) => [f.path, f]));
  const present = filesUnder(dir).filter((p) => p !== 'bundle-manifest.json');
  if (present.length !== listed.size || present.some((p) => !listed.has(p))) throw new RecoveryError('the bundle holds files its manifest does not list, or lacks some');
  for (const p of present) if (sha256File(path.join(dir, p)) !== listed.get(p).sha256) throw new RecoveryError('a member of the bundle differs from its manifest');
  for (const k of BUNDLE_KEYS) if (!listed.has(`keys/${k}`)) throw new RecoveryError('the bundle lacks a key');
  if (typeof m.square_backup !== 'string' || !/^bak_[0-9A-Za-z_]+$/.test(m.square_backup) || !listed.has(`square-backup/${m.square_backup}/manifest.json`)) throw new RecoveryError("the bundle lacks the Square's backup");
  if (typeof m.bank_backup !== 'string' || !BANK_NAME.test(m.bank_backup) || !listed.has(`bank/${m.bank_backup}`)) throw new RecoveryError("the bundle lacks the Bank's backup");
  if (Number.isNaN(Date.parse(m.bank_snapshot_at))) throw new RecoveryError('the bundle names no Bank snapshot time');
  return m;
}

/**
 * The recovery key's check value, by file (keys.mjs keyCheckOf). The container keeps it in its first-start record
 * (a3-qc2, class K2: no lineage file of its own); deploy/recovery.sh's lineage is the same value.
 */
export const keyCheck = (keyFile) => keyCheckOf(fs.readFileSync(keyFile, 'utf8'));

/**
 * The file steps a point's publication takes (I3), one object so a test can fail any one of them: a step that fails
 * does nothing and throws.
 */
export const FS_OPS = {
  readdir: (dir) => fs.readdirSync(dir),
  rename: (from, to) => fs.renameSync(from, to),
  rm: (file) => fs.rmSync(file, { force: true }),
  chmod: (file, mode) => fs.chmodSync(file, mode),
  chown: (file, uid, gid) => fs.chownSync(file, uid, gid),
  fsyncDir: (dir) => fsyncDir(dir),
  exists: (file) => fs.existsSync(file),
  size: (file) => fs.statSync(file).size,
};

/** The recovery points kept, newest first: { file, stamp, bytes }. A folder that can't be read lists none. */
export function listPoints(dir, ops = FS_OPS) {
  let names = [];
  try {
    names = ops.readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^\d{8}T\d{6}Z\.tar\.gpg$/.test(n) && STAMP.test(n.slice(0, 16)))
    .sort()
    .reverse()
    .map((n) => ({ file: n, stamp: n.slice(0, 16), bytes: ops.size(path.join(dir, n)) }));
}

/** A pinned point (J1): one asked for before an upgrade (`recovery:now --pin`), named apart from the rotation. */
const PINNED = /^(\d{8}T\d{6}Z)\.pinned\.tar\.gpg$/;

/** The pinned points, newest first (one, after `reconcile`). A folder that can't be read is an error, never "none". */
export function listPinned(dir, ops = FS_OPS) {
  let names;
  try {
    names = ops.readdir(dir);
  } catch {
    throw new RecoveryError("the recovery points' folder could not be read");
  }
  return names
    .map((n) => [n, PINNED.exec(n)])
    .filter(([, m]) => m)
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([n, m]) => ({ file: n, stamp: m[1], bytes: ops.size(path.join(dir, n)) }));
}

/**
 * The pin state table (I3), at the start of every point: anything part-written goes, and of the pinned points only the
 * newest stays (an interrupted replacement can leave two). Throws if the folder can't be read.
 */
export function reconcile(dir, ops = FS_OPS) {
  let names;
  try {
    names = ops.readdir(dir);
  } catch {
    throw new RecoveryError("the recovery points' folder could not be read");
  }
  let changed = false;
  for (const n of names) {
    if (n.endsWith('.partial')) {
      ops.rm(path.join(dir, n));
      changed = true;
    }
  }
  for (const p of listPinned(dir, ops).slice(1)) {
    ops.rm(path.join(dir, p.file));
    changed = true;
  }
  if (changed) ops.fsyncDir(dir);
}

/**
 * Publishes a point (I3): `sealTo(file)` writes the sealed point to a part-written file, which is made the owner's to
 * read (root, the Square's group, 0440) and then renamed straight to its name: `<stamp>.pinned.tar.gpg` for a pin, so
 * it never enters the rotation and no ordinary point is pruned for it, else `<stamp>.tar.gpg`. The rename, then the
 * folder's flush, is the commit: before it, a failure leaves everything as it was and throws. A flush that fails right
 * after the rename throws too (QC-j1-r2-8): the point is in place but not confirmed on disk, so it is never
 * acknowledged, and the older pin is kept. After the flush the point is made whatever else fails, and the tidying (the
 * older pin removed, or the oldest ordinary points pruned) is reported apart (`tidy`) and finished by the next point. A
 * pin lists the older pins before anything is written: a pin whose older pins can't be listed is not made.
 * Returns { stamp, file, pinned, tidy }.
 */
export function publishPoint(dir, stamp, sealTo, { pin = false, gid = null, keep = KEEP, ops = FS_OPS } = {}) {
  if (!STAMP.test(stamp)) throw new RecoveryError('not a point name');
  const file = pin ? `${stamp}.pinned.tar.gpg` : `${stamp}.tar.gpg`;
  const older = pin ? listPinned(dir, ops).filter((p) => p.file !== file) : [];
  const part = path.join(dir, `${file}.${randomBytes(6).toString('hex')}.partial`);
  try {
    sealTo(part);
    if (gid !== null) ops.chown(part, 0, gid);
    ops.chmod(part, 0o440);
    ops.rename(part, path.join(dir, file));
  } catch (e) {
    try {
      ops.rm(part);
    } catch {
      // left part-written: the next point's reconcile removes it
    }
    throw e;
  }
  try {
    ops.fsyncDir(dir);
  } catch {
    throw new RecoveryError('the recovery point was written but not confirmed on disk (its folder could not be flushed): it is not counted, and the older pinned point is kept');
  }
  let tidy = null;
  try {
    if (pin) for (const p of older) ops.rm(path.join(dir, p.file));
    else for (const p of listPoints(dir, ops).slice(keep)) ops.rm(path.join(dir, p.file));
    ops.fsyncDir(dir);
  } catch {
    tidy = pin ? 'the older pinned point could not be removed yet: the next point removes it' : 'the oldest points could not all be removed yet: the next point removes them';
  }
  return { stamp, file, pinned: pin, tidy };
}

