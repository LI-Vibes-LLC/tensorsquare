// The image's keys and its first start (A2, OS-4). Plain Node, no product code: the supervisor (supervisor.mjs) runs it
// as the container's root.
//
// Seven keys: four in /data/keys (root's), the ones the systemd install keeps in /srv/tensorsquare/keys/<handle>; and the
// three the Square keeps in its own secrets folder (its user's). On an empty volume the supervisor makes them all, has
// the products create their databases, then writes keys/manifest.json: the record that the first start completed.
// - no record, nothing but keys (and empty folders): a first start that was interrupted: it is done again from scratch;
// - no record and anything else on the volume: refused, nothing made (QC-a2-4, rc-10);
// - a record: every key and every database must be there, each a plain file with the right owner and mode; a missing
//   one is named and nothing is made (QC-a2-5, rc-23). The products' own key loaders refuse to make a key in container
//   mode too (TS_KEYS=prepared, TB_KEYS=prepared).
// That a key set belongs to this volume's data isn't proven: a key set copied in by hand from another volume is a
// deliberate misconfiguration this check doesn't catch (docs/container.md).
// Every path is checked without following links, and so is every folder above it (QC-a2-rc-25). Messages are fixed:
// they name this layout's own paths, never a file found on the volume or a key's contents (QC-a2-10, rc-26).
import { createHmac, createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function layout(root = '/data') {
  const square = path.join(root, 'square');
  const bank = path.join(root, 'bank');
  return {
    root,
    keys: path.join(root, 'keys'),
    manifest: path.join(root, 'keys', 'manifest.json'),
    // Recovery points (recovery.mjs), root's; and a restore under way (its own folder until it is published).
    recovery: path.join(root, 'recovery'),
    restoring: path.join(root, '.restore'),
    // Custody's two folders are part of the layout (QC-a2-verify-2): a completed volume missing one is refused, never
    // given an empty one while history.db says its contents were shipped.
    square: {
      root: square,
      data: path.join(square, 'data'),
      secrets: path.join(square, 'secrets'),
      custody: path.join(square, 'custody'),
      segments: path.join(square, 'custody', 'segments'),
      checkpoints: path.join(square, 'custody', 'checkpoints'),
    },
    bank: {
      root: bank,
      data: path.join(bank, 'data'),
      artifacts: path.join(bank, 'artifacts'),
      backups: path.join(bank, 'backups'),
      secrets: path.join(bank, 'secrets'),
      models: path.join(bank, 'models'),
    },
  };
}

const b64key = () => randomBytes(32).toString('base64');
const ed25519Pem = () => generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
const isEd25519 = (pem) => {
  try {
    return createPrivateKey(pem).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
};
/** A recovery key's text: 43 base64 characters, padded or not, and nothing but a line end after. */
export const RECOVERY_KEY = /^[A-Za-z0-9+/]{43}=?\n?$/;
/** 32 bytes in the canonical text of that encoding: a string, decoding to 32 bytes and encoding back the same. */
const whole = (s, enc) => typeof s === 'string' && Buffer.from(s, enc).length === 32 && Buffer.from(s, enc).toString(enc) === s;
/**
 * Each key's form, as its reader takes it, checked at every admission (QC-a2-rc2-4, verify-14): each field's type first,
 * then the exact form; the history key file as packages/history/src/keys.ts loads it.
 */
const FORMS = {
  b64: (t) => whole(t.trim(), 'base64'),
  b64url: (t) => whole(t.trim(), 'base64url'),
  // The recovery key is a gpg passphrase, its text as given: the container's (44 characters, padded) or a systemd
  // install's (43, no padding, deploy/recovery.sh key-init), both 32 bytes (QC-a3-17).
  recovery: (t) => RECOVERY_KEY.test(t) && Buffer.from(t.trim(), 'base64').length === 32,
  ed25519: (t) => isEd25519(t),
  history: (t) => {
    try {
      const k = JSON.parse(t);
      return k?.v === 1 && typeof k.key_id === 'string' && /^hk_[0-9a-f]{16}$/.test(k.key_id) && whole(k.payload_key, 'base64') && whole(k.mac_key, 'base64') && typeof k.signing_key_pem === 'string' && isEd25519(k.signing_key_pem);
    } catch {
      return false;
    }
  },
};

/** Every key: where it lives, whose it is, and how a new one is made (each in the form its reader expects). */
export const KEYS = [
  { file: 'keys/vault.key', owner: 'root', form: 'b64', make: () => `${b64key()}\n` },
  { file: 'keys/bank.key', owner: 'root', form: 'b64url', make: () => `${randomBytes(32).toString('base64url')}\n` },
  { file: 'keys/connectors.key', owner: 'root', form: 'b64', make: () => `${b64key()}\n` },
  { file: 'keys/bank-backup.key', owner: 'root', form: 'b64', make: () => `${b64key()}\n` },
  // What recovery points are sealed under (recovery.mjs); the owner keeps a copy off the host (A3).
  { file: 'keys/recovery.key', owner: 'root', form: 'recovery', make: () => `${b64key()}\n` },
  { file: 'square/secrets/seal.key', owner: 'square', form: 'b64', make: () => b64key() },
  { file: 'square/secrets/square-identity.pem', owner: 'square', form: 'ed25519', make: () => ed25519Pem() },
  {
    file: 'square/secrets/history-keys.json',
    owner: 'square',
    form: 'history',
    make: () => JSON.stringify({ v: 1, key_id: `hk_${randomBytes(8).toString('hex')}`, payload_key: b64key(), mac_key: b64key(), signing_key_pem: ed25519Pem() }),
  },
];
/** The databases the first start creates; each must be there once it has completed. */
export const DATABASES = [
  { file: 'square/data/square.db', owner: 'square' },
  { file: 'square/data/history.db', owner: 'square' },
  { file: 'bank/data/tensorbank.db', owner: 'bank' },
];

/** This layout's folders, parents first, with their owners and modes. */
function folders(l) {
  return [
    [l.root, 'root', 0o711],
    [l.keys, 'root', 0o700],
    // Root's, readable by the Square's group (A3): it lists the sealed points and streams one to the owner.
    [l.recovery, 'recovery', 0o750],
    ...Object.values(l.square).map((p) => [p, 'square', 0o700]),
    ...Object.values(l.bank).map((p) => [p, 'bank', 0o700]),
  ];
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}
const rel = (l, p) => path.relative(l.root, p) || '/data';

/**
 * Checks every folder of the layout without changing anything: a folder (never a link), the right owner and mode.
 * Run on every start, every process restart and every CLI run (QC-a2-rc-25). Returns the problems.
 */
export function checkFolders(l, owners) {
  for (const [p, who, mode] of folders(l)) {
    const st = lstatOrNull(p);
    const o = owners[who];
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return [`${rel(l, p)}: not a folder`];
    if (st.uid !== o.uid || st.gid !== o.gid || (st.mode & 0o7777) !== mode) return [`${rel(l, p)}: must be ${o.name}'s, mode 0${mode.toString(8)}`];
  }
  return [];
}

/** The key folders' own entries, one at a time: [name, entry] (QC-a2-verify-13: never the whole folder at once). */
function* entries(dir) {
  let d;
  try {
    d = fs.opendirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  try {
    for (let e = d.readSync(); e; e = d.readSync()) yield e;
  } finally {
    d.closeSync();
  }
}
/** A key's own file, or a temporary file this code makes for it (writeOnce): the only names in a key folder. */
const ownName = (dir, l, name) => {
  const keyNames = KEYS.filter((k) => path.join(l.root, path.dirname(k.file)) === dir).map((k) => path.basename(k.file));
  return keyNames.includes(name) || keyNames.some((k) => new RegExp(`^${k.replace(/\./g, '\\.')}\\.[0-9a-f]{12}\\.tmp$`).test(name));
};

/**
 * Before a first start changes anything (an 'empty' volume: nothing but keys and empty folders), every existing entry
 * is checked, and the start is refused before a single change if one is wrong (QC-a2-verify-13): each layout folder a
 * folder (never a link), the root's own ones root's, and the key folders holding only plain files of their keys' names.
 */
export function checkBeforeFirstStart(l, owners) {
  for (const [p, who] of folders(l)) {
    const st = lstatOrNull(p);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) return [`${rel(l, p)}: not a folder`];
    if (who === 'root' && (st.uid !== owners.root.uid || st.gid !== owners.root.gid)) return [`${rel(l, p)}: must be root's`];
  }
  for (const dir of [l.keys, l.square.secrets]) {
    for (const e of entries(dir)) if (!e.isFile() || !ownName(dir, l, e.name)) return [`${rel(l, dir)}: holds something other than its keys`];
  }
  return [];
}

/**
 * Makes the layout's folders that are missing, after checkBeforeFirstStart. The volume root and keys/ must be root's
 * (a link or another owner stops the start, never fixed: QC-a2-3); the applications' folders take their user's
 * ownership. Then checks them all.
 */
export function prepareFolders(l, owners) {
  for (const [p, who, mode] of folders(l)) {
    let st = lstatOrNull(p);
    if (!st) {
      fs.mkdirSync(p, { mode });
      st = fs.lstatSync(p);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return [`${rel(l, p)}: not a folder`];
    const o = owners[who];
    if (who === 'root' && (st.uid !== o.uid || st.gid !== o.gid)) return [`${rel(l, p)}: must be ${o.name}'s`];
    if ((st.mode & 0o7777) !== mode) fs.chmodSync(p, mode);
    if (st.uid !== o.uid || st.gid !== o.gid) fs.chownSync(p, o.uid, o.gid);
  }
  return checkFolders(l, owners);
}

/**
 * Whether anything is on the volume besides empty folders and keys. Reads one entry at a time and stops at the first
 * such entry (QC-a2-rc-26, rc2-16); a folder it can't read counts as data, and no name found is ever reported.
 */
export function holdsData(l) {
  const keyFiles = new Set(KEYS.map((k) => k.file));
  const walk = (dir, prefix) => {
    let d;
    try {
      d = fs.opendirSync(dir);
    } catch (e) {
      return e.code !== 'ENOENT';
    }
    try {
      for (let e = d.readSync(); e; e = d.readSync()) {
        const r = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (walk(path.join(dir, e.name), r)) return true;
        } else if (!keyFiles.has(r.replace(/\.[0-9a-f]{12}\.tmp$/, '')) && !/^RELEASE(?:\.[0-9a-f]{12}\.tmp)?$/.test(r)) {
          // The release marker (consult 3 J11) is no data: a first start stopped after it is still begun again.
          return true;
        }
      }
      return false;
    } catch {
      return true;
    } finally {
      d.closeSync();
    }
  };
  return walk(l.root, '');
}

/** A plain file at a layout path, with the right owner and mode (0400 for keys and the record, any for databases). */
function plainFile(l, owners, file, who, mode) {
  const st = lstatOrNull(path.join(l.root, file));
  const o = owners[who];
  if (!st) return `${file}: missing`;
  if (st.isSymbolicLink() || !st.isFile()) return `${file}: not a plain file`;
  if (st.uid !== o.uid || st.gid !== o.gid || (mode !== null && (st.mode & 0o7777) !== mode)) return `${file}: must be ${o.name}'s${mode !== null ? `, mode 0${mode.toString(8)}` : ''}`;
  return null;
}

/**
 * The volume's state: 'complete' (a first start completed: the record is there), 'empty' (nothing but keys and empty
 * folders: a first start, or one to do again), or 'used' (data and no record: refused).
 */
export function volumeState(l) {
  if (lstatOrNull(l.manifest)) return 'complete';
  return holdsData(l) ? 'used' : 'empty';
}

/**
 * A database the first start made: an SQLite file whose schema exists (QC-a2-verify-1). The header's magic, and its
 * schema cookie (bytes 40-43) above zero: an emptied or new file has none, and opening it would build a fresh,
 * empty database beside the others. The first start's own steps close their databases, so the schema is in the main
 * file, not only in its write-ahead log.
 */
function hasSchema(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(100);
    return fs.readSync(fd, head, 0, 100, 0) === 100 && head.subarray(0, 16).toString('latin1') === 'SQLite format 3\0' && head.readUInt32BE(40) > 0;
  } finally {
    fs.closeSync(fd);
  }
}

/** Databases, read only: each a plain file of its user's with a schema (checked before any product opens it). */
export function databaseProblems(l, owners, files = DATABASES) {
  return files.map((d) => plainFile(l, owners, d.file, d.owner, null) ?? (hasSchema(path.join(l.root, d.file)) ? null : `${d.file}: not a database this Square made (empty, or no schema)`)).filter(Boolean);
}

/**
 * The recovery key's check value (QC-a1-design-19): an HMAC of a fixed text under the key's text, as deploy/recovery.sh
 * computes its lineage. It names the key and proves nothing else.
 */
export const keyCheckOf = (text) => createHmac('sha256', Buffer.from(text.trim())).update('tensorsquare recovery key check v1').digest('hex');

/**
 * The recovery key against the record (a3-qc2, class K2): the record names the key the volume was made or restored with,
 * so a changed key is refused at every start and before every point, and never seals or prunes. No file of its own.
 */
export function recoveryKeyProblem(l) {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(l.manifest, 'utf8'));
  } catch {
    return 'keys/manifest.json: unreadable';
  }
  if (typeof rec?.recovery_key_check !== 'string') return 'keys/manifest.json: made before the recovery key was recorded in it (restore a recovery point onto a new volume)';
  if (rec.recovery_key_check !== keyCheckOf(fs.readFileSync(path.join(l.root, 'keys/recovery.key'), 'utf8'))) return "keys/recovery.key: not the key this Square's points are sealed under (put the original key back)";
  return null;
}

/** On a completed volume: the record, every key, the recovery key against the record, every database. The problems. */
export function checkComplete(l, owners, opts = { record: true }) {
  const out = [
    opts.record ? plainFile(l, owners, 'keys/manifest.json', 'root', 0o400) : null,
    ...KEYS.map((k) => plainFile(l, owners, k.file, k.owner, 0o400) ?? (FORMS[k.form](fs.readFileSync(path.join(l.root, k.file), 'utf8')) ? null : `${k.file}: not a valid key of its kind`)),
    ...databaseProblems(l, owners),
  ].filter(Boolean);
  if (opts.record && !out.length) {
    const p = recoveryKeyProblem(l);
    if (p) out.push(p);
  }
  return out;
}

/** fsync a file or folder by path. */
function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
/** Written whole, flushed, linked into place only if nothing is there, then every folder up to the volume flushed. */
function writeOnce(l, file, data, owner) {
  const p = path.join(l.root, file);
  const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
  const buf = Buffer.from(data);
  const fd = fs.openSync(tmp, 'wx', 0o400);
  try {
    for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fchownSync(fd, owner.uid, owner.gid);
    fs.fchmodSync(fd, 0o400);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, p);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  fsyncPath(p);
  for (let d = path.dirname(p); ; d = path.dirname(d)) {
    fsyncPath(d);
    if (d === l.root) break;
  }
}

/**
 * A first start (the volume is 'empty', checkBeforeFirstStart passed): any keys an interrupted start left, and their
 * temporary files, are removed, one entry at a time and only by their own names, and made again; returns their paths.
 */
export function makeKeys(l, owners) {
  for (const dir of [l.keys, l.square.secrets]) {
    const leftovers = [];
    for (const e of entries(dir)) if (e.isFile() && ownName(dir, l, e.name)) leftovers.push(e.name);
    for (const n of leftovers) fs.rmSync(path.join(dir, n), { force: true });
  }
  for (const k of KEYS) writeOnce(l, k.file, k.make(), owners[k.owner]);
  return KEYS.map((k) => k.file);
}

/**
 * The record that the first start (or a restore) completed: written last, after the databases exist, with the recovery
 * key's check value (a3-qc2: the key it was made or restored with; a stop before it leaves keys only, which start over).
 */
export function writeRecord(l, owners) {
  const check = keyCheckOf(fs.readFileSync(path.join(l.root, 'keys/recovery.key'), 'utf8'));
  writeOnce(l, 'keys/manifest.json', `${JSON.stringify({ v: 1, first_start: 'complete', recovery_key_check: check })}\n`, owners.root);
}

/** A key's bytes, for handing to a process through its credentials folder (never logged). */
export function readKey(l, file) {
  return fs.readFileSync(path.join(l.root, file));
}
