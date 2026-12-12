import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { purgeDeletedArtifacts } from './artifacts.js';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import { nowIso } from './util.js';
import { reclaimInterrupted } from './square/backups.js'; // TensorSquare fork (docs/fork-ledger.md)
import { syncDirOf, syncFile } from './square/backups.js'; // TensorSquare fork (docs/fork-ledger.md)

// Encrypted backups. A backup is a gzipped tar of a consistent database snapshot (VACUUM INTO)
// and the originals directory, encrypted with AES-256-CBC and authenticated with HMAC-SHA256
// (encrypt-then-MAC), so it can also be checked and opened on the owner's Windows PC without
// extra software. File layout:
//
//   "TBBK1\n" | header JSON | "\n" | IV (16 bytes) | ciphertext | HMAC-SHA256 (32 bytes)
//
// The HMAC covers everything before it. Both keys derive from one 32-byte master key kept in
// secrets/backup.key, which the main service cannot read. Nothing is decrypted before the HMAC
// has been checked over the whole file.

const MAGIC = Buffer.from('TBBK1\n');
const MAC_LEN = 32;
const IV_LEN = 16;
export const BACKUP_DIR = 'nightly';
const NAME_RE = /^tensorbank-\d{8}T\d{6}Z\.tbbk$/;

export interface BackupHeader {
  format: 1;
  created_at: string;
  app_version: string;
  schema_version: number;
  records: number;
  artifacts: number;
  cipher: 'aes-256-cbc+hmac-sha256';
}

export function keyFile(config: Pick<Config, 'secretsDir'>): string {
  return path.join(config.secretsDir, 'backup.key');
}

/**
 * The master key. In production the backup job receives it as a systemd credential
 * (TB_BACKUP_KEY_FILE) because the key file is root-owned; elsewhere (development, tests) it is
 * created on first use in the secrets directory (mode 0400). Never printed or logged.
 */
export function ensureBackupKey(config: Pick<Config, 'secretsDir'>, env: NodeJS.ProcessEnv = process.env): Buffer {
  if (env.TB_BACKUP_KEY_FILE) return readMasterKey(fs.readFileSync(env.TB_BACKUP_KEY_FILE, 'utf8'));
  const file = keyFile(config);
  if (!fs.existsSync(file)) {
    // In a Square's container every key was made at its first start: never here (QC-a2-rc-4). // TensorSquare fork (docs/fork-ledger.md)
    if (env.TB_SQUARE_MODE === '1' && env.TB_KEYS === 'prepared') throw new Error('A key this Bank needs is missing (backup.key): in a container, keys are made only at the first start on an empty volume.'); // TensorSquare fork (docs/fork-ledger.md)
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${randomBytes(32).toString('base64')}\n`, { mode: 0o400, flag: 'wx' });
  }
  return readMasterKey(fs.readFileSync(file, 'utf8'));
}

export function readMasterKey(text: string): Buffer {
  const key = Buffer.from(text.trim(), 'base64');
  if (key.length !== 32) throw new Error('backup key must be 32 bytes, base64-encoded');
  return key;
}

function subKeys(master: Buffer): { enc: Buffer; mac: Buffer } {
  return {
    enc: createHmac('sha256', master).update('tensorbank-backup-enc-v1').digest(),
    mac: createHmac('sha256', master).update('tensorbank-backup-mac-v1').digest(),
  };
}

function stamp(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err.trim().slice(0, 300)}`))));
  });
}

export interface BackupResult {
  file: string;
  bytes: number;
  header: BackupHeader;
}

/**
 * One backup at a time across processes (the timer and a manual `backup:run` could overlap and
 * write the same file). Maintenance that replaces originals (redact:stored) takes it too, so no
 * original is deleted between a backup's database snapshot and its archiving of the originals. The lock is an exclusive SQLite transaction on a small lock file: the
 * operating system holds it (fcntl), across connections and processes alike, and drops it when
 * the process exits, so a crashed run never leaves a lock to clean up.
 */
export function acquireBackupLock(dir: string): () => void {
  const lock = new Database(path.join(dir, '.backup-lock.db'), { timeout: 0 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    lock.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY') throw new Error('another backup is already running');
    throw err;
  }
  return () => {
    try {
      lock.exec('ROLLBACK');
    } finally {
      lock.close();
    }
  };
}

/** Makes one encrypted backup in backupsDir/nightly and prunes old ones. */
export async function runBackup(db: DB, config: Config, appVersion: string, master: Buffer): Promise<BackupResult> {
  fs.mkdirSync(config.backupsDir, { recursive: true, mode: 0o750 });
  const release = acquireBackupLock(config.backupsDir);
  try {
    reclaimInterrupted(config.backupsDir); // TensorSquare fork (docs/fork-ledger.md)
    return await runBackupLocked(db, config, appVersion, master);
  } finally {
    release();
  }
}

async function runBackupLocked(db: DB, config: Config, appVersion: string, master: Buffer): Promise<BackupResult> {
  const outDir = path.join(config.backupsDir, BACKUP_DIR);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o750 });
  const stage = fs.mkdtempSync(path.join(config.backupsDir, '.stage-'));
  const name = `tensorbank-${stamp()}.tbbk`;
  const final = path.join(outDir, name);
  const tmp = `${final}.partial`;
  // Never overwrite: a backup with this second's name already exists (or is being written).
  if (fs.existsSync(final) || fs.existsSync(tmp)) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw new Error(`a backup named ${name} already exists; try again in a second`);
  }
  let ownsTmp = false;
  try {
    // Originals queued for deletion (replaced by redacted versions) are deleted now, under the
    // lock. (They have no artifact rows, so they are never archived either way.)
    purgeDeletedArtifacts(db, config.artifactsDir);
    const snapshotFile = path.join(stage, 'tensorbank.db');
    db.prepare('VACUUM INTO ?').run(snapshotFile);
    // The archive holds exactly the originals the snapshot refers to, named from the snapshot
    // itself: originals are immutable, so no live directory is walked (where ingestion creates and
    // renames temporary files) and no deleted or half-written file can be picked up. Counts come
    // from the snapshot too.
    const snap = new Database(snapshotFile, { readonly: true });
    let storages: string[];
    let header: BackupHeader;
    try {
      storages = (snap.prepare('SELECT storage FROM artifacts ORDER BY storage').all() as { storage: string }[]).map((r) => r.storage);
      header = {
        format: 1,
        created_at: nowIso(),
        app_version: appVersion,
        schema_version: (snap.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v,
        records: (snap.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n,
        artifacts: storages.length,
        cipher: 'aes-256-cbc+hmac-sha256',
      };
    } finally {
      snap.close();
    }
    if (storages.some((s) => !/^[0-9a-f]{2}\/[0-9a-f]{64}$/.test(s.replaceAll('\\', '/')))) throw new Error('unexpected original storage path in the database');
    const base = path.basename(config.artifactsDir);
    const list = path.join(stage, 'originals.list');
    fs.writeFileSync(list, storages.map((s) => `${base}/${s.replaceAll('\\', '/')}\n`).join(''), { mode: 0o600 });
    const head = Buffer.concat([MAGIC, Buffer.from(JSON.stringify(header)), Buffer.from('\n')]);

    const tarArgs = ['-czf', '-', '-C', stage, 'tensorbank.db'];
    if (storages.length) tarArgs.push('-C', path.dirname(config.artifactsDir), '--verbatim-files-from', '--files-from', list);
    const tar = spawn('tar', tarArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let tarErr = '';
    tar.stderr.on('data', (d: Buffer) => (tarErr += d.toString()));
    const tarDone = new Promise<void>((resolve, reject) => {
      tar.on('error', reject);
      tar.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${tarErr.trim().slice(0, 300)}`))));
    });

    const keys = subKeys(master);
    const iv = randomBytes(IV_LEN);
    const mac = createHmac('sha256', keys.mac).update(head).update(iv);
    let started = false;
    const frame = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (!started) {
          started = true;
          this.push(head);
          this.push(iv);
        }
        mac.update(chunk);
        cb(null, chunk);
      },
      flush(cb) {
        if (!started) {
          this.push(head);
          this.push(iv);
        }
        cb(null, mac.digest());
      },
    });
    const out = fs.createWriteStream(tmp, { mode: 0o640, flags: 'wx' });
    out.once('open', () => (ownsTmp = true));
    await Promise.all([pipeline(tar.stdout, createCipheriv('aes-256-cbc', keys.enc, iv), frame, out), tarDone]);
    syncFile(tmp); // TensorSquare fork (docs/fork-ledger.md): on disk before it is published (QC60-4)
    fs.linkSync(tmp, final); // fails rather than replacing an existing backup
    fs.rmSync(tmp);
    ownsTmp = false;
    syncDirOf(final); // TensorSquare fork (docs/fork-ledger.md): its name durable before older backups are pruned (QC60-4)
    // The newest backup a restore drill proved good is never pruned: if drills start failing (a damaged
    // original makes every new backup fail too), it stays the copy to recover from.
    prune(outDir, config.backupKeep, lastGoodBackup(db));
    prunePreMigrate(config.backupsDir, 3);
    return { file: name, bytes: fs.statSync(final).size, header };
  } catch (err) {
    if (ownsTmp) fs.rmSync(tmp, { force: true }); // only a partial file this run created
    throw err;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function prune(dir: string, keep: number, protect: string | null): void {
  // Never all of them (config.ts refuses such a setting; this holds whatever a caller passes).
  if (!Number.isInteger(keep) || keep < 1) return;
  const files = fs.readdirSync(dir).filter((f) => NAME_RE.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) if (f !== protect) fs.rmSync(path.join(dir, f), { force: true });
}

/** The newest backup whose restore drill passed (ops.ts), if any. */
export function lastGoodBackup(db: DB): string | null {
  const r = db.prepare("SELECT detail FROM ops_checks WHERE kind = 'drill' AND outcome = 'ok' ORDER BY id DESC LIMIT 1").get() as { detail: string | null } | undefined;
  const file = r?.detail ? (JSON.parse(r.detail) as { file?: unknown }).file : null;
  return typeof file === 'string' && NAME_RE.test(file) ? file : null;
}

/** Plain (unencrypted) copies taken before schema migrations stay on the VPS; keep the newest few. */
function prunePreMigrate(dir: string, keep: number): void {
  const files = fs.readdirSync(dir).filter((f) => /^pre-migrate-v\d+-.*\.db$/.test(f)).sort((a, b) => fs.statSync(path.join(dir, a)).mtimeMs - fs.statSync(path.join(dir, b)).mtimeMs);
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
}

export function listBackups(config: Pick<Config, 'backupsDir'>): { file: string; bytes: number; modified: string }[] {
  const dir = path.join(config.backupsDir, BACKUP_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => NAME_RE.test(f))
    .sort()
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { file: f, bytes: st.size, modified: st.mtime.toISOString() };
    });
}

/**
 * The backup files on disk, read strictly: a folder that is missing or can't be read throws rather than looking empty
 * (retention keeps runs of files on disk, and must not take "couldn't look" for "none there": QC340-2).
 */
export function backupFilesStrict(config: Pick<Config, 'backupsDir'>): string[] {
  return fs.readdirSync(path.join(config.backupsDir, BACKUP_DIR)).filter((f) => NAME_RE.test(f));
}

export function isBackupName(name: string): boolean {
  return NAME_RE.test(name);
}

/** Reads the header and checks the HMAC over the whole file. Throws if the file was altered or the key is wrong. */
export async function verifyBackup(file: string, master: Buffer): Promise<{ header: BackupHeader; headerBytes: number }> {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  let head: Buffer;
  try {
    const probe = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, probe, 0, probe.length, 0);
    if (!probe.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a TensorBank backup');
    const end = probe.indexOf(0x0a, MAGIC.length);
    if (end < 0) throw new Error('backup header is damaged');
    head = probe.subarray(0, end + 1);
  } finally {
    fs.closeSync(fd);
  }
  if (size < head.length + IV_LEN + 16 + MAC_LEN) throw new Error('backup is truncated');
  const keys = subKeys(master);
  const mac = createHmac('sha256', keys.mac);
  for await (const chunk of fs.createReadStream(file, { start: 0, end: size - MAC_LEN - 1 })) mac.update(chunk as Buffer);
  const expected = Buffer.alloc(MAC_LEN);
  const fd2 = fs.openSync(file, 'r');
  try {
    fs.readSync(fd2, expected, 0, MAC_LEN, size - MAC_LEN);
  } finally {
    fs.closeSync(fd2);
  }
  if (!timingSafeEqual(mac.digest(), expected)) throw new Error('backup failed its integrity check (altered, truncated, or a different key)');
  return { header: JSON.parse(head.subarray(MAGIC.length).toString('utf8')) as BackupHeader, headerBytes: head.length };
}

/**
 * Decrypts and unpacks a backup into an empty directory; never touches live data. The bytes are
 * first copied to a private staging file while being authenticated; only that authentic copy is
 * decrypted. So nothing unauthenticated is ever decrypted, even if the file changes mid-restore.
 */
export async function restoreBackup(file: string, master: Buffer, destDir: string): Promise<BackupHeader> {
  fs.mkdirSync(destDir, { recursive: true });
  if (fs.readdirSync(destDir).length) throw new Error(`${destDir} is not empty`);
  // A staging folder of this restore's own (unique, mode 0700): cleanup removes only it, never a
  // file another restore or process created in the destination.
  const work = fs.mkdtempSync(path.join(destDir, '.restore-'));
  fs.chmodSync(work, 0o700);
  const tmp = path.join(work, 'backup.tar.gz');
  const staged = path.join(work, 'backup.tbbk');
  const keys = subKeys(master);
  try {
    // Pass 1: copy the authenticated region into a private file while MACing exactly those bytes.
    // Nothing is decrypted until the whole copy is known to be authentic.
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size < MAGIC.length + 2 + IV_LEN + 16 + MAC_LEN) throw new Error('backup is truncated');
      const mac = createHmac('sha256', keys.mac);
      // pipeline() propagates a write failure (disk full, permissions) as a rejection.
      await pipeline(
        fs.createReadStream('', { fd, start: 0, end: size - MAC_LEN - 1, autoClose: false }),
        new Transform({
          transform(chunk: Buffer, _enc, cb) {
            mac.update(chunk);
            cb(null, chunk);
          },
        }),
        fs.createWriteStream(staged, { mode: 0o600, flags: 'wx' }),
      );
      const tag = Buffer.alloc(MAC_LEN);
      fs.readSync(fd, tag, 0, MAC_LEN, size - MAC_LEN);
      if (!timingSafeEqual(mac.digest(), tag)) throw new Error('backup failed its integrity check (altered, truncated, or a different key)');
    } finally {
      fs.closeSync(fd);
    }
    // Pass 2: the private copy is authentic; read its header and IV and decrypt it.
    const probe = Buffer.alloc(Math.min(fs.statSync(staged).size, 4096));
    const sfd = fs.openSync(staged, 'r');
    try {
      fs.readSync(sfd, probe, 0, probe.length, 0);
    } finally {
      fs.closeSync(sfd);
    }
    if (!probe.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a TensorBank backup');
    const end = probe.indexOf(0x0a, MAGIC.length);
    if (end < 0 || probe.length < end + 1 + IV_LEN) throw new Error('backup header is damaged');
    const header = JSON.parse(probe.subarray(MAGIC.length, end).toString('utf8')) as BackupHeader;
    const iv = probe.subarray(end + 1, end + 1 + IV_LEN);
    await pipeline(fs.createReadStream(staged, { start: end + 1 + IV_LEN }), createDecipheriv('aes-256-cbc', keys.enc, iv), fs.createWriteStream(tmp, { mode: 0o600, flags: 'wx' }));
    fs.rmSync(staged, { force: true });
    // -k: fail rather than replace a file that appeared in the folder during the restore.
    await run('tar', ['-xkzf', tmp, '-C', destDir]);
    return header;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ run log (backup_runs)

export function recordRunStart(db: DB): number {
  return Number(db.prepare("INSERT INTO backup_runs (started_at, outcome) VALUES (?, 'running')").run(nowIso()).lastInsertRowid);
}

export function recordRunEnd(db: DB, id: number, r: { file: string; bytes: number } | { error: string }): void {
  if ('error' in r) db.prepare("UPDATE backup_runs SET finished_at = ?, outcome = 'error', error = ? WHERE id = ?").run(nowIso(), r.error.slice(0, 500), id);
  else db.prepare("UPDATE backup_runs SET finished_at = ?, outcome = 'ok', file = ?, bytes = ? WHERE id = ?").run(nowIso(), r.file, r.bytes, id);
}

export function markPulled(db: DB, file: string): boolean {
  return db.prepare('UPDATE backup_runs SET pulled_at = ? WHERE file = ?').run(nowIso(), file).changes > 0;
}

export interface BackupStatus {
  last_ok: { finished_at: string; file: string; bytes: number; pulled_at: string | null } | null;
  last_error: { finished_at: string; error: string } | null;
  last_pulled_at: string | null;
  runs: { id: number; started_at: string; finished_at: string | null; file: string | null; bytes: number | null; outcome: string; error: string | null; pulled_at: string | null }[];
}

export function backupStatus(db: DB): BackupStatus {
  const lastOk = db.prepare("SELECT finished_at, file, bytes, pulled_at FROM backup_runs WHERE outcome = 'ok' ORDER BY id DESC LIMIT 1").get() as BackupStatus['last_ok'] | undefined;
  const lastError = db.prepare("SELECT finished_at, error FROM backup_runs WHERE outcome = 'error' ORDER BY id DESC LIMIT 1").get() as BackupStatus['last_error'] | undefined;
  const pulled = (db.prepare('SELECT MAX(pulled_at) AS at FROM backup_runs').get() as { at: string | null }).at;
  const runs = db.prepare('SELECT * FROM backup_runs ORDER BY id DESC LIMIT 20').all() as BackupStatus['runs'];
  return { last_ok: lastOk ?? null, last_error: lastError ?? null, last_pulled_at: pulled, runs };
}
