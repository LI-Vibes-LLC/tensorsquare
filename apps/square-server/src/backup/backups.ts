import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SquareError } from '@tensorsquare/contracts';
import { ensureDurable, Journal, loadOrCreateHistoryKeys, mkdirDurable, SpoolCustodyAdapter } from '@tensorsquare/history';
import { instanceId, MIGRATIONS } from '../db.js';
import { IDENTITY_KEY_FILE } from '../roads/identity.js';
import { OWNER_TOTP_CONTEXT } from '../auth/owner.js';
import { sealerFromKey } from '../sealed.js';
import type { Square } from '../square.js';

// Backups (B10): a whole copy of the Square on the server, made every day by the worker
// (or by the owner, Settings → Backups), to come back from a mistake or a damaged database. Unlike an export (B8) it
// is for this Square to be put back exactly as it was, so it holds what an export never does: its keys. It stays on
// the server, beside the data it copies (data/<handle>/backups, owner-only on disk), and so protects against a bad
// change or a damaged file, not against losing the server: copying it off the server is the owner's decision.
//
// - Each database copied from one consistent state, while the Square runs (SQLite's VACUUM INTO, on a read-only
//   connection of its own).
// - Artifacts are immutable and named by their hash: linked, not copied.
// - History's custody copies and any history inherited from a restore are copied too (QC33-3).
// - The keys in the secrets directory are copied (history keys, the seal key, the identity key, the Bank key). The
//   vault's key is a systemd credential outside it, kept by install.sh: it is named, not copied.
// - Every file listed in a manifest with its SHA-256, the whole flushed to disk, then published by one rename.
// - Seven kept (the newest), and the newest of each of the last seven days (M1-3); older ones removed.

export const KEEP = 7;
const DAY_MS = 86_400_000;
const KEY_FILES = ['history-keys.json', 'seal.key', IDENTITY_KEY_FILE, 'bank.key'];
const running = new WeakSet<Square>();

export interface BackupManifest {
  format: 'tensorsquare-backup/1';
  id: string;
  instance_id: string;
  handle: string;
  created_at: string;
  by: string;
  files: { path: string; size: number; sha256: string }[];
  not_included: string[];
}

export interface BackupView {
  id: string;
  created_at: string;
  size: number;
  files: number;
  /** Its last verification (M2-24): true or false, kept beside it (verified.json); null when it hasn't been verified. */
  verified: boolean | null;
}

/** How many backups that failed their verification are kept (each for a day) to look into (M2-24). */
const FAILED_KEPT = 3;
/** How many backups never checked are checked, besides the new one, each time one is made (M3-5): as many as can hold a place. */
const CATCH_UP = 2 * KEEP + 2;
const STATUS = 'verified.json';

/** The backup's last verification, if any: beside its manifest (not listed in it, so never part of what it checks). */
function verifiedOf(dir: string): boolean | null {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, STATUS), 'utf8')) as { ok?: unknown };
    return typeof s.ok === 'boolean' ? s.ok : null;
  } catch {
    return null;
  }
}

export function backupsDir(sq: Square): string {
  return path.join(sq.config.dataDir, 'backups');
}

const ID = /^bak_\d{8}T\d{6}Z_[0-9a-f]{6}$/;

/** A file's SHA-256, read 1 MB at a time (QC33-4): a database bigger than the process's memory cap hashes too. */
function sha256File(f: string): string {
  const h = createHash('sha256');
  const buf = Buffer.allocUnsafe(1 << 20);
  const fd = fs.openSync(f, 'r');
  try {
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function fsyncDir(d: string): void {
  const fd = fs.openSync(d, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** A consistent copy of a SQLite database, taken while it is in use. */
function snapshotDb(src: string, dest: string): void {
  const db = new Database(src, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    db.prepare('VACUUM INTO ?').run(dest);
  } finally {
    db.close();
  }
}

/**
 * Every artifact file the backup's square.db names (artifact_versions), against the backup's manifest (broad QC5-3): it
 * must be listed, its bytes' SHA-256 (as the manifest records it, from the file's bytes) must be its name, and its size
 * the size the version records. A blob deleted before the backup would otherwise be left out silently, and one damaged
 * in place would be authenticated as it is. Each named once; the database read row by row.
 */
function artifactProblems(dir: string, files: BackupManifest['files']): string[] {
  const dbFile = path.join(dir, 'square.db');
  if (!fs.existsSync(dbFile)) return [];
  const listed = new Map(files.map((f) => [f.path, f]));
  const problems: string[] = [];
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifact_versions'").get()) return [];
    // M1-10: left out of the export this Square was restored from, so absent by design (one there after all is checked).
    const absentByDesign = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'restore_absent_artifacts'").get() ? db.prepare('SELECT 1 FROM restore_absent_artifacts WHERE sha256 = ?') : null;
    const rows = db.prepare('SELECT sha256, MIN(size) AS size, COUNT(DISTINCT size) AS sizes, MIN(id) AS version FROM artifact_versions GROUP BY sha256 ORDER BY sha256').iterate() as IterableIterator<{ sha256: string; size: number; sizes: number; version: string }>;
    for (const r of rows) {
      const ok = /^[0-9a-f]{64}$/.test(r.sha256);
      const rel = ok ? path.join('artifacts', r.sha256.slice(0, 2), r.sha256) : `artifacts/${String(r.sha256).slice(0, 80)}`;
      const f = ok ? listed.get(rel) : undefined;
      const what = ok ? rel : 'an artifact';
      if (!ok) problems.push(`${what}: not a valid artifact name`);
      else if (!f && absentByDesign?.get(r.sha256)) continue;
      else if (!f) problems.push(`${what}: named by the Square but not in this backup`);
      else if (f.sha256 !== r.sha256) problems.push(`${what}: its bytes don’t match its hash (damaged)`);
      else if (r.sizes !== 1 || f.size !== r.size) problems.push(`${what}: its size doesn’t match the size recorded`);
    }
  } finally {
    db.close();
  }
  return problems;
}

/** History's own tables (packages/history journal.ts): a history.db without them is not one. */
const HISTORY_TABLES = ['meta', 'events', 'payloads', 'segments', 'checkpoints'];

/**
 * A backup folder's databases, read only, before anything opens them to write (a3-qc2 class R5, rc2-4, rc2-5): each
 * passes SQLite's integrity check; square.db carries this release's migration record (none newer than it knows);
 * history.db holds history's own tables; and every artifact the copied Square names is in the backup's manifest with
 * its recorded hash and size (each file against the manifest is the bundle check's: recovery.mjs). Returns
 * the problems (fixed text, never a value from the files).
 */
export function backupDatabaseProblems(dir: string): string[] {
  const problems: string[] = [];
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as BackupManifest;
  } catch {
    return ['manifest.json: unreadable'];
  }
  const open = (name: string) => {
    try {
      return new Database(path.join(dir, name), { readonly: true, fileMustExist: true });
    } catch {
      problems.push(`${name}: can't be opened as a database`);
      return null;
    }
  };
  const tableNames = (db: Database.Database) => new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
  for (const name of ['square.db', 'history.db']) {
    const db = open(name);
    if (!db) continue;
    try {
      const check = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
      if (check.length !== 1 || check[0]!.integrity_check !== 'ok') {
        problems.push(`${name}: fails SQLite's integrity check`);
        continue;
      }
      if (db.prepare('PRAGMA foreign_key_check').all().length) {
        problems.push(`${name}: holds rows whose references are missing (foreign keys)`);
        continue;
      }
      const tables = tableNames(db);
      if (name === 'square.db') {
        if (!tables.has('schema_migrations')) problems.push('square.db: not a database this Square made (no migration record)');
        else {
          const v = (db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number }).v;
          if (v < 1) problems.push('square.db: no migration applied');
          else if (v > MIGRATIONS.length) problems.push('square.db: made by a newer TensorSquare than this one (restore it with that version, or newer)');
        }
      } else {
        const missing = HISTORY_TABLES.filter((t) => !tables.has(t));
        if (missing.length) problems.push(`history.db: not a history this Square made (no ${missing.join(', ')})`);
      }
    } catch {
      problems.push(`${name}: can't be read`);
    } finally {
      db.close();
    }
  }
  if (!problems.length) problems.push(...artifactProblems(dir, manifest.files ?? []));
  return problems;
}

/**
 * Makes a backup now. `by`: the owner's id, or 'worker' for the daily one. One naming an artifact that is missing or
 * damaged is never published, so it never rotates out an older, whole one (broad QC5-3). It removes no older one itself
 * (M3-5: only one that passed its verification does, backupAndPrune); `_opts.prune` is accepted and has no effect.
 */
export function createBackup(sq: Square, by: string, _opts: { prune?: boolean } = {}): BackupView {
  if (running.has(sq)) throw new SquareError('CONFLICT', 'A backup is being made: wait for it.');
  running.add(sq);
  const stamp = new Date(sq.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const id = `bak_${stamp}_${randomBytes(3).toString('hex')}`;
  const root = backupsDir(sq);
  const tmp = path.join(root, `.${id}.tmp`);
  try {
    mkdirDurable(root);
    fs.mkdirSync(tmp, { mode: 0o700 });
    const files: BackupManifest['files'] = [];
    const add = (rel: string) => {
      const f = path.join(tmp, rel);
      ensureDurable(f);
      files.push({ path: rel, size: fs.statSync(f).size, sha256: sha256File(f) });
    };
    // history.db first (QC33-2): retention writes a summary into square.db before it removes the events it covers, so a
    // square.db copied after history.db has the summary of anything history.db no longer had. And square.db's write lock
    // is held across both copies (QC35-2): the other process can't commit to square.db in between, so nothing in the
    // copied square.db lacks its history (history is always written first: an owner's release is admitted before the
    // delivery it allows). History written in between (its state waiting for the lock) only adds audit. This process
    // does nothing else meanwhile (it is synchronous), and the copies take a moment, within the others' busy timeout.
    // What custody holds as history is copied (M2-18): kept in the backup whatever the copied history.db says, so a
    // history.db rolled back behind its custody is seen by the backup's own verification, as by the live one. Only what
    // arrives after this (shipped meanwhile, which the copy may not know) is left out of it.
    const custodyAtCopy = custodyInventory(sq.config.custodyDir);
    sq.db.exec('BEGIN IMMEDIATE');
    try {
      for (const name of ['history.db', 'square.db']) {
        const src = path.join(sq.config.dataDir, name);
        if (!fs.existsSync(src)) continue;
        snapshotDb(src, path.join(tmp, name));
      }
    } finally {
      sq.db.exec('ROLLBACK');
    }
    for (const name of ['history.db', 'square.db']) {
      if (!fs.existsSync(path.join(tmp, name))) continue;
      fs.chmodSync(path.join(tmp, name), 0o600);
      add(name);
    }
    const art = path.join(sq.config.dataDir, 'artifacts');
    if (fs.existsSync(art)) {
      for (const d of fs.readdirSync(art)) {
        if (!/^[0-9a-f]{2}$/.test(d)) continue;
        fs.mkdirSync(path.join(tmp, 'artifacts', d), { recursive: true, mode: 0o700 });
        for (const f of fs.readdirSync(path.join(art, d))) {
          if (!/^[0-9a-f]{64}$/.test(f)) continue;
          const rel = path.join('artifacts', d, f);
          try {
            fs.linkSync(path.join(art, d, f), path.join(tmp, rel));
          } catch {
            fs.copyFileSync(path.join(art, d, f), path.join(tmp, rel));
          }
          add(rel);
        }
        fsyncDir(path.join(tmp, 'artifacts', d));
      }
    }
    // History's custody copies and the history inherited from a restore (QC33-3): without them a Square put back from
    // this backup would hold shipped segments its custodian no longer has, and lose the restored archive. Then made to
    // agree with the copied history.db (QC34-1): shipping and retention may run meanwhile in the other process.
    for (const dir of [sq.config.custodyDir, path.join(sq.config.dataDir, 'restored')]) {
      if (!fs.existsSync(dir)) continue;
      const base = dir === sq.config.custodyDir ? 'custody' : 'restored';
      const walk = (from: string, rel: string) => {
        fs.mkdirSync(path.join(tmp, rel), { recursive: true, mode: 0o700 });
        for (const e of fs.readdirSync(from, { withFileTypes: true })) {
          if (e.name.startsWith('.')) continue;
          if (e.isDirectory()) walk(path.join(from, e.name), path.join(rel, e.name));
          else if (e.isFile()) {
            fs.copyFileSync(path.join(from, e.name), path.join(tmp, rel, e.name));
            add(path.join(rel, e.name));
          }
        }
        fsyncDir(path.join(tmp, rel));
      };
      walk(dir, base);
    }
    // Always, even with no custody directory at all (QC35-4): what the copied history names as shipped must be here.
    reconcileCustody(tmp, sq.config.custodyDir, files, custodyAtCopy);
    fs.mkdirSync(path.join(tmp, 'secrets'), { mode: 0o700 });
    for (const k of KEY_FILES) {
      // The Bank key under systemd is a credential from root's keys (QC64-1, QC65-2), not a file in the secrets: the one
      // in use is what is backed up.
      const cred = k === 'bank.key' && process.env.CREDENTIALS_DIRECTORY ? path.join(process.env.CREDENTIALS_DIRECTORY, 'bank-key') : null;
      const src = cred && fs.existsSync(cred) ? cred : path.join(sq.config.secretsDir, k);
      // A key the copied state needs is never left out (QC38-2): without it the backup can't be read back.
      if (!fs.existsSync(src)) {
        if (requiredFiles(sq).includes(path.join('secrets', k))) throw new SquareError('CONFLICT', `This Square’s ${k} is missing from its secrets: no backup can be made without it. Restore the file.`);
        continue;
      }
      fs.copyFileSync(src, path.join(tmp, 'secrets', k));
      fs.chmodSync(path.join(tmp, 'secrets', k), 0o600);
      add(path.join('secrets', k));
    }
    fsyncDir(path.join(tmp, 'secrets'));
    // Every artifact the copied Square names is here, whole (broad QC5-3), before anything is published or pruned.
    const damaged = artifactProblems(tmp, files);
    if (damaged.length) {
      throw new SquareError(
        'CONFLICT',
        `No backup was made, and no older one removed: ${damaged.length} artifact file(s) the Square names are missing or damaged. ${damaged.slice(0, 5).join('; ')}${damaged.length > 5 ? '; …' : ''}. Put each back from an older backup, then try again.`,
      );
    }
    const manifest: BackupManifest = {
      format: 'tensorsquare-backup/1',
      id,
      instance_id: instanceId(sq.db),
      handle: sq.config.handle,
      created_at: new Date(sq.now()).toISOString(),
      by,
      files,
      not_included: ['the vault key (a systemd credential kept by deploy/install.sh: keep its own copy)', 'TensorBank (its own daily encrypted backups: tensorsquare-bank-backup@)'],
    };
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    ensureDurable(path.join(tmp, 'manifest.json'));
    fsyncDir(tmp);
    fs.renameSync(tmp, path.join(root, id));
    fsyncDir(root);
    const actor = by === 'worker' ? 'system' : by;
    sq.log({ type: 'backup.created', actor, chain: [actor], subject: id, payload: { files: files.length, bytes: files.reduce((a, f) => a + f.size, 0) } });
    // Nothing older is removed here: only a backup that has passed its verification rotates others out (backupAndPrune).
    return view(sq, id)!;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    running.delete(sq);
  }
}

function readManifest(sq: Square, id: string): BackupManifest | null {
  if (!ID.test(id)) return null;
  const f = path.join(backupsDir(sq), id, 'manifest.json');
  if (!fs.existsSync(f)) return null;
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as BackupManifest;
  } catch {
    return null;
  }
}

function view(sq: Square, id: string): BackupView | null {
  const m = readManifest(sq, id);
  return m ? { id, created_at: m.created_at, size: m.files.reduce((a, f) => a + f.size, 0), files: m.files.length, verified: verifiedOf(path.join(backupsDir(sq), id)) } : null;
}

export function listBackups(sq: Square): BackupView[] {
  if (!fs.existsSync(backupsDir(sq))) return [];
  return fs
    .readdirSync(backupsDir(sq))
    .filter((d) => ID.test(d))
    .map((d) => view(sq, d))
    .filter((v): v is BackupView => v !== null)
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

/**
 * The newest KEEP are kept, and (M1-3) the newest of each UTC day in the last KEEP days: backups made more often than
 * daily (the half-hourly recovery points' backup:run) never push the earlier days out. Only backups that passed their
 * verification take those places (M2-24, M3-5): one that failed, or that was never checked, never keeps a good one out.
 * Those are kept apart (failedKeep). Older ones, and leftovers of a backup that never finished, go.
 */
export function pruneBackups(sq: Square): number {
  const root = backupsDir(sq);
  if (!fs.existsSync(root)) return 0;
  const all = listBackups(sq);
  const good = all.filter((b) => b.verified === true);
  const keep = failedKeep(sq, all);
  for (const b of good.slice(0, KEEP)) keep.add(b.id);
  const days = new Set<string>();
  for (const b of good) {
    if (sq.now() - Date.parse(b.created_at) >= KEEP * DAY_MS) continue;
    const day = b.created_at.slice(0, 10);
    if (days.has(day)) continue;
    days.add(day);
    keep.add(b.id);
  }
  let n = 0;
  for (const old of all) {
    if (keep.has(old.id)) continue;
    fs.rmSync(path.join(root, old.id), { recursive: true, force: true });
    n++;
  }
  return n + removeInterrupted(sq);
}

/**
 * Of the backups that haven't passed, those kept: every one not checked yet (backupAndPrune checks it first, a few each
 * time: never removed unchecked), and of those that failed, the newest FAILED_KEPT of the last day, to look into.
 */
function failedKeep(sq: Square, all: BackupView[]): Set<string> {
  const keep = new Set(all.filter((b) => b.verified === null).map((b) => b.id));
  for (const b of all.filter((x) => x.verified === false).slice(0, FAILED_KEPT)) if (sq.now() - Date.parse(b.created_at) < DAY_MS) keep.add(b.id);
  return keep;
}

/**
 * M3-11: after every attempt, whatever its verification said (or if it couldn't be checked), backups that didn't pass are
 * held to failedKeep's limit, so failures that last never pile up on the volume. Verified recovery points are left as
 * they are (only a passing backup rotates them, pruneBackups).
 */
export function pruneFailed(sq: Square): number {
  const root = backupsDir(sq);
  if (!fs.existsSync(root)) return 0;
  const all = listBackups(sq);
  const keep = failedKeep(sq, all);
  for (const b of all) if (b.verified === true) keep.add(b.id);
  let n = 0;
  for (const b of all) {
    if (keep.has(b.id)) continue;
    fs.rmSync(path.join(root, b.id), { recursive: true, force: true });
    n++;
  }
  return n;
}

/** A backup unfinished for this long was interrupted (the square and the worker may each be making one, so age decides). */
export const INTERRUPTED_MS = 6 * 3_600_000;

/**
 * Leftovers of backups that never finished (QC33-11): a process stopped mid-backup leaves its .bak_*.tmp directory.
 * Removed once old enough that no live backup, in either process, can still own it.
 */
export function removeInterrupted(sq: Square): number {
  const root = backupsDir(sq);
  if (!fs.existsSync(root)) return 0;
  let n = 0;
  for (const d of fs.readdirSync(root)) {
    if (!/^.bak_.*.tmp$/.test(d)) continue;
    const full = path.join(root, d);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs < INTERRUPTED_MS) continue;
      fs.rmSync(full, { recursive: true, force: true });
      n++;
    } catch {
      // gone meanwhile
    }
  }
  return n;
}

/**
 * A backup made now, then verified whole (its history too, M1-5) before any older one is removed: one that doesn't
 * verify stays for the owner to see, and rotates nothing out.
 */
export async function backupAndPrune(sq: Square, by: string): Promise<{ backup: BackupView; verified: boolean; problems: string[] }> {
  const backup = createBackup(sq, by);
  let v: { ok: boolean; problems: string[] };
  try {
    v = await verifyBackup(sq, backup.id);
  } catch (e) {
    v = { ok: false, problems: [`it couldn’t be checked (${(e as Error).message.slice(0, 120)})`] };
  }
  // M3-5: a backup never checked (made before results were kept, or its process stopped before checking it) is checked
  // now, a few each time, before it could take a place.
  for (const b of listBackups(sq).filter((x) => x.verified === null && x.id !== backup.id).slice(0, CATCH_UP)) {
    try {
      await verifyBackup(sq, b.id);
    } catch {
      // unreadable: it stays unchecked, and so takes no place
    }
  }
  if (v.ok) pruneBackups(sq);
  else pruneFailed(sq);
  if (!v.ok) sq.log({ type: 'backup.unverified', actor: 'system', chain: ['system'], subject: backup.id, payload: { problems: v.problems.slice(0, 5).map((p) => p.slice(0, 200)) } });
  return { backup, verified: v.ok, problems: v.problems };
}

/** Worker: a backup a day. */
export async function dailyBackup(sq: Square): Promise<{ backup: BackupView; verified: boolean; problems: string[] } | null> {
  removeInterrupted(sq);
  const newest = listBackups(sq)[0];
  if (newest && sq.now() - Date.parse(newest.created_at) < DAY_MS) return null;
  return backupAndPrune(sq, 'worker');
}

/**
 * The backup's own signed history verified as Activity → Verify would (M1-5): its chain, signatures, retention anchors
 * and checkpoints, and its copied custody against them. The manifest's hashes only say a file is as it was when the
 * backup was made, so a custody segment already damaged then (its name unchanged) would pass them. Run on scratch copies
 * (opening a history database writes to it), beside the backups so an interrupted check is removed like an interrupted
 * backup (removeInterrupted). Also for a backup opened from an off-host bundle (deploy/recovery.sh drill, through the
 * CLI's backup:verify-history).
 */
export async function historyProblems(dir: string, opts: { instanceId: string; retentionDays: number; clock?: () => number; scratchIn?: string }): Promise<string[]> {
  const hist = path.join(dir, 'history.db');
  const keyFile = path.join(dir, 'secrets', 'history-keys.json');
  if (!fs.existsSync(hist)) return [];
  if (!fs.existsSync(keyFile)) return ['history.db: its keys (secrets/history-keys.json) aren’t in this backup, so its history can’t be checked'];
  const scratch = path.join(opts.scratchIn ?? path.dirname(dir), `.bak_verify_${randomBytes(6).toString('hex')}.tmp`);
  fs.mkdirSync(scratch, { mode: 0o700 });
  try {
    fs.copyFileSync(hist, path.join(scratch, 'history.db'));
    fs.chmodSync(path.join(scratch, 'history.db'), 0o600);
    fs.copyFileSync(keyFile, path.join(scratch, 'history-keys.json'));
    fs.chmodSync(path.join(scratch, 'history-keys.json'), 0o600);
    for (const sub of ['segments', 'checkpoints']) {
      const from = path.join(dir, 'custody', sub);
      fs.mkdirSync(path.join(scratch, 'custody', sub), { recursive: true, mode: 0o700 });
      if (!fs.existsSync(from)) continue;
      for (const e of fs.readdirSync(from, { withFileTypes: true })) if (e.isFile()) fs.copyFileSync(path.join(from, e.name), path.join(scratch, 'custody', sub, e.name));
    }
    let j: Journal;
    try {
      j = new Journal({
        file: path.join(scratch, 'history.db'),
        instanceId: opts.instanceId,
        keys: loadOrCreateHistoryKeys(path.join(scratch, 'history-keys.json')),
        custody: new SpoolCustodyAdapter(path.join(scratch, 'custody')),
        limits: { retentionDays: opts.retentionDays },
        ...(opts.clock ? { clock: opts.clock } : {}),
      });
    } catch (e) {
      return [`history.db: can’t be opened to check (${(e as Error).message.slice(0, 120)})`];
    }
    try {
      const r = await j.verify();
      if (r.ok) return [];
      const listed = r.problems.map((p) => `history: ${p.detail}`);
      return listed.length ? listed : ['history: it doesn’t verify'];
    } finally {
      j.close();
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The backup's seal key opens what its square.db holds sealed under it (M3-3): the owner's authenticator and up to three
 * agents' delivery credentials, each in its own sealing context. The manifest's hash only says the key file is the one
 * copied; a seal.key replaced on disk while the Square ran on the original would pass it and restore nothing usable. Says
 * which kind failed, never anything opened.
 */
function sealProblems(dir: string): string[] {
  const keyFile = path.join(dir, 'secrets', 'seal.key');
  const dbFile = path.join(dir, 'square.db');
  if (!fs.existsSync(keyFile) || !fs.existsSync(dbFile)) return [];
  let sealer: ReturnType<typeof sealerFromKey>;
  try {
    sealer = sealerFromKey(Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'base64'));
  } catch {
    return ['secrets/seal.key: not a usable seal key'];
  }
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  const opens = (sealed: string, context: string) => {
    try {
      sealer.open(sealed, context);
      return true;
    } catch {
      return false;
    }
  };
  const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  try {
    const out: string[] = [];
    const totp = has('owner') ? (db.prepare('SELECT totp_secret FROM owner WHERE id = 1').get() as { totp_secret: string } | undefined) : undefined;
    if (totp?.totp_secret.startsWith('v1.') && !opens(totp.totp_secret, OWNER_TOTP_CONTEXT)) out.push('secrets/seal.key: it doesn’t open the owner’s authenticator sealed in square.db (not the key it was sealed with)');
    const creds = has('delivery_credentials') ? (db.prepare('SELECT principal_id, sealed FROM delivery_credentials ORDER BY principal_id LIMIT 3').all() as { principal_id: string; sealed: string }[]) : [];
    if (creds.some((c) => !opens(c.sealed, `delivery:${c.principal_id}`))) out.push('secrets/seal.key: it doesn’t open the agents’ delivery credentials sealed in square.db (not the key they were sealed with)');
    return out;
  } finally {
    db.close();
  }
}

/**
 * Every file of a backup is there and unchanged, every artifact it names is whole, and its history verifies (M1-5): the
 * owner checks one before relying on it, and an older one is removed only once a newer one passes this.
 */
export async function verifyBackup(sq: Square, id: string): Promise<{ ok: boolean; problems: string[] }> {
  const m = readManifest(sq, id);
  if (!m) throw new SquareError('NOT_FOUND', 'No such backup.');
  const problems: string[] = [];
  // QC-ab4-5: whatever throws while it is checked (an unreadable file, a database that won't open) is a problem recorded
  // like any other, so the backup is kept as failed (and limited), never left "unchecked" for good.
  try {
    // Whole (QC38-2): the databases and the keys they need are in it at all.
    const listed = new Set(m.files.map((f) => f.path));
    for (const need of requiredFiles(sq)) if (!listed.has(need)) problems.push(`${need}: not in this backup`);
    for (const f of m.files) {
      const full = path.join(backupsDir(sq), id, f.path);
      if (!full.startsWith(path.join(backupsDir(sq), id) + path.sep)) problems.push(`${f.path}: outside the backup`);
      else if (!fs.existsSync(full)) problems.push(`${f.path}: missing`);
      else if (sha256File(full) !== f.sha256) problems.push(`${f.path}: changed`);
    }
    // And every artifact its square.db names: listed, its recorded hash its name, its size as recorded (broad QC5-3). With
    // the hashes above (each file against the manifest, read 1 MB at a time) that is every artifact against its own hash.
    if (listed.has('square.db') && fs.existsSync(path.join(backupsDir(sq), id, 'square.db'))) {
      try {
        problems.push(...artifactProblems(path.join(backupsDir(sq), id), m.files));
      } catch (e) {
        problems.push(`square.db: its artifacts could not be checked (${(e as Error).message.slice(0, 120)})`);
      }
    }
    // Its history, only once every file is as recorded (a damaged one is already named above).
    if (!problems.length) {
      problems.push(...sealProblems(path.join(backupsDir(sq), id)));
      problems.push(...(await historyProblems(path.join(backupsDir(sq), id), { instanceId: m.instance_id, retentionDays: sq.config.retentionDays, clock: () => sq.now() })));
    }
  } catch (e) {
    problems.push(`it couldn’t be checked (${(e as Error).message.slice(0, 160)})`);
  }
  // Kept beside it (M2-24): pruning and Settings read it later (a backup that failed never takes a good one's place).
  try {
    const f = path.join(backupsDir(sq), id, STATUS);
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ ok: problems.length === 0, at: new Date(sq.now()).toISOString(), problems: problems.slice(0, 5).map((p) => p.slice(0, 300)) }), { mode: 0o600 });
    fs.renameSync(`${f}.tmp`, f);
  } catch {
    // A backup folder that can't be written to: its result is still returned; pruning sees it as never checked.
  }
  return { ok: problems.length === 0, problems };
}

/** Custody's segments and checkpoints by name ("segments/<id>", "checkpoints/<day>"), as they are now. */
function custodyInventory(dir: string): Set<string> {
  const out = new Set<string>();
  for (const sub of ['segments', 'checkpoints']) {
    const d = path.join(dir, sub);
    if (!fs.existsSync(d)) continue;
    for (const n of fs.readdirSync(d)) if (n.endsWith('.json')) out.add(`${sub}/${n.slice(0, -5)}`);
  }
  return out;
}

/**
 * The copied custody, made to agree with the copied history.db (QC34-1). The other process may ship a segment or a
 * checkpoint, or retention expire one, while the backup is made. So: what history.db doesn't know and custody didn't hold
 * when history.db was copied (`atCopy`: shipped after it) is left out; anything custody held then stays (M2-18: a
 * history.db rolled back behind its custody must fail the backup's verification, not be made to look whole); what it names as shipped but the copy lacks is fetched from the live custodian; if that is gone too
 * (retention expired it meanwhile), the backup fails and is tried again rather than kept inconsistent. What waits to be
 * expired (custody_expiry) is kept either way: expiring a missing file is harmless.
 */
function reconcileCustody(tmp: string, liveDir: string, files: BackupManifest['files'], atCopy: Set<string>): void {
  const copied = new Database(path.join(tmp, 'history.db'), { readonly: true, fileMustExist: true });
  let segments: Set<string>;
  let checkpoints: Set<string>;
  let expiring: Set<string>;
  try {
    segments = new Set((copied.prepare('SELECT id FROM segments WHERE shipped_at IS NOT NULL').all() as { id: string }[]).map((r) => r.id));
    checkpoints = new Set((copied.prepare('SELECT day FROM checkpoints WHERE receipt IS NOT NULL').all() as { day: string }[]).map((r) => r.day));
    expiring = new Set((copied.prepare('SELECT ref FROM custody_expiry').all() as { ref: string }[]).map((r) => r.ref));
  } finally {
    copied.close();
  }
  for (const [sub, wanted] of [
    ['segments', segments],
    ['checkpoints', checkpoints],
  ] as const) {
    const dir = path.join(tmp, 'custody', sub);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const have = new Set(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)));
    for (const name of have) {
      if (wanted.has(name) || expiring.has(name) || atCopy.has(`${sub}/${name}`)) continue;
      fs.rmSync(path.join(dir, `${name}.json`));
      const rel = path.join('custody', sub, `${name}.json`);
      const i = files.findIndex((f) => f.path === rel);
      if (i >= 0) files.splice(i, 1);
    }
    for (const name of wanted) {
      if (have.has(name)) continue;
      const live = path.join(liveDir, sub, `${name}.json`);
      if (!fs.existsSync(live)) throw new SquareError('CONFLICT', 'History moved on while the backup was being made. Try again.');
      fs.copyFileSync(live, path.join(dir, `${name}.json`));
      const rel = path.join('custody', sub, `${name}.json`);
      ensureDurable(path.join(tmp, rel));
      files.push({ path: rel, size: fs.statSync(path.join(tmp, rel)).size, sha256: sha256File(path.join(tmp, rel)) });
    }
    fsyncDir(dir);
  }
}

/** What every backup must hold to be read back: both databases, and the keys they are sealed or signed under. */
function requiredFiles(sq: Square): string[] {
  return ['history.db', 'square.db', path.join('secrets', 'history-keys.json'), path.join('secrets', 'seal.key'), path.join('secrets', IDENTITY_KEY_FILE), ...(sq.config.bank ? [path.join('secrets', 'bank.key')] : [])];
}
