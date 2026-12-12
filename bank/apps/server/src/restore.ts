import Database from 'better-sqlite3';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BACKUP_DIR, isBackupName, readMasterKey, restoreBackup, verifyBackup, type BackupHeader } from './backup.js';
import type { Config } from './config.js';
import { openDb, type DB } from './db/db.js';
import { MIGRATIONS } from './db/migrations.js';
import { tryBankExclusive } from './banklock.js';
import { DELETION_LIMITS, requestDeletion } from './deletion.js';
import { EDGE_ORIGINS, type EdgeOrigin } from './relations.js';
import { indexRecord } from './search/indexer.js';
import { copiedItemTexts, forgetVoiceTexts, scrubCopies, voiceItemTexts, type VoiceItemRow } from './voice.js';
import { retagCalendarEvents } from './google/calendar.js';
import { HOLD_RANK_SQL, retirePending } from './briefstate.js';
import { setSetting, SETTING_KEYS } from './settings.js';
import { newId, nowIso, sha256hex } from './util.js';
import { followReplacements } from './workchain.js';

// The restore wizard (Operations → Restore). Never over live data, and never in place:
//  1. stage: the chosen backup (one of the nightly ones, or one uploaded) is authenticated with the
//     backup key the owner types in (held in memory for this step only), decrypted into a private staging folder,
//     and checked: database integrity, schema compatibility, counts against the header, a sample of bodies and
//     originals against their hashes. The preview compares it with the live bank (what would be lost).
//  2. activate (password and authenticator again): a marker is written and the service restarts. Before it opens
//     the database, applyPendingRestore moves the live database and originals aside (kept, not deleted) and the
//     staged ones into place, under a journal (an interrupted swap is undone on the next start). Then, before
//     anything is served, finishRestore: collection and AI work paused; credentials and access rules as they were
//     in the earlier bank; every deletion it knew made again; a restore report kept. No other content is merged.
// The emergency route, when this screen can't be reached, is the runbook's (backup:restore on the server).

export const UPLOAD_DIR = 'uploaded';
const STAGE_ROOT = '.restore';
const BODY_SAMPLE = 200;
const ORIGINAL_SAMPLE = 50;

export class RestoreError extends Error {}

export interface StageInfo {
  id: string;
  file: string;
  staged_at: string;
  header: BackupHeader;
  ok: boolean;
  problems: string[];
  restored: { records: number; revisions: number; connections: number; originals: number };
  live: { records: number; revisions: number; connections: number; originals: number };
  /** Records in the live bank made after the backup: what restoring it gives up. */
  lost_since_backup: number;
  /** Deletions made after the backup, made again after restoring. */
  deletions_to_reapply: number;
}

export interface RestoreReport {
  restored_at: string;
  backup_file: string;
  backup_created_at: string;
  previous_kept_in: string;
  deletions_reapplied: number;
  records: number;
}

const root = (config: Pick<Config, 'dataDir'>) => path.join(config.dataDir, STAGE_ROOT);
const stageDir = (config: Pick<Config, 'dataDir'>, id: string) => path.join(root(config), `stage-${id}`);
const pendingFile = (config: Pick<Config, 'dataDir'>) => path.join(root(config), 'pending.json');

/** The backups that can be restored: the nightly ones and the uploaded ones, newest first. */
export function restorableBackups(config: Pick<Config, 'backupsDir'>): { file: string; where: 'nightly' | 'uploaded'; bytes: number; modified: string }[] {
  const out: { file: string; where: 'nightly' | 'uploaded'; bytes: number; modified: string }[] = [];
  for (const where of ['nightly', 'uploaded'] as const) {
    const dir = path.join(config.backupsDir, where === 'nightly' ? BACKUP_DIR : UPLOAD_DIR);
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of names.filter(isBackupName)) {
      const st = fs.statSync(path.join(dir, f));
      out.push({ file: f, where, bytes: st.size, modified: st.mtime.toISOString() });
    }
  }
  return out.sort((a, b) => (a.file < b.file ? 1 : -1));
}

function backupPath(config: Pick<Config, 'backupsDir'>, file: string, where: 'nightly' | 'uploaded'): string {
  if (!isBackupName(file)) throw new RestoreError('That is not a TensorBank backup name.');
  const p = path.join(config.backupsDir, where === 'nightly' ? BACKUP_DIR : UPLOAD_DIR, file);
  if (!fs.existsSync(p)) throw new RestoreError('No such backup.');
  return p;
}

/** Counts for the preview, from a database of any schema TensorBank has had (a backup's may be older: not migrated). */
function counts(db: Database.Database | DB) {
  const has = (table: string, col?: string) =>
    col ? columnsOf(db, table).includes(col) : !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const n = (table: string, where = '') => (has(table) ? (db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number }).n : 0);
  return {
    records: n('records'),
    revisions: n('revisions'),
    connections: n('principals', has('principals', 'removed_at') ? 'WHERE removed_at IS NULL' : ''),
    originals: n('artifacts'),
  };
}

const sha256File = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** Authenticates, decrypts and checks a backup into a fresh staging folder (any earlier one is discarded). */
/** db: the live bank (read only here), or null when it can't be opened (the emergency route, cli.ts restore:prepare). */
export async function stageRestore(db: DB | null, config: Pick<Config, 'dataDir' | 'backupsDir' | 'artifactsDir'>, file: string, where: 'nightly' | 'uploaded', keyText: string): Promise<StageInfo> {
  // One restore operation at a time (two tabs, or a retry), and none once activation has been asked for: staging
  // replaces any earlier stage, which must never be the one about to be put in place.
  if (staging) throw new RestoreError('Another backup is being checked; wait for it to finish.');
  refuseIfActivating(config);
  staging = true;
  try {
    return await stageLocked(db, config, file, where, keyText);
  } finally {
    staging = false;
  }
}

let staging = false;

/** Whether a backup is being checked (staged) right now: discarding the stage waits for it. */
export function stagingInProgress(): boolean {
  return staging;
}

function refuseIfActivating(config: Pick<Config, 'dataDir'>): void {
  if (fs.existsSync(pendingFile(config)) || fs.existsSync(journalFile(config))) throw new RestoreError('A restore is being put in place (TensorBank is restarting); nothing else can be done until it has.');
}

async function stageLocked(db: DB | null, config: Pick<Config, 'dataDir' | 'backupsDir' | 'artifactsDir'>, file: string, where: 'nightly' | 'uploaded', keyText: string): Promise<StageInfo> {
  const src = backupPath(config, file, where);
  let master: Buffer;
  try {
    master = readMasterKey(keyText);
  } catch {
    throw new RestoreError('That is not a backup key (it is 44 characters of base64, from your password manager).');
  }
  try {
    await verifyBackup(src, master);
  } catch {
    throw new RestoreError('The key does not open this backup, or the backup was altered.');
  }
  refuseIfActivating(config); // asked for while this backup was being verified
  discardStage(config);
  const id = randomBytes(8).toString('hex');
  const dest = stageDir(config, id);
  fs.mkdirSync(root(config), { recursive: true, mode: 0o700 });
  const header = await restoreBackup(src, master, dest);
  const problems: string[] = [];
  const dbFile = path.join(dest, 'tensorbank.db');
  let restored = { records: 0, revisions: 0, connections: 0, originals: 0 };
  let reapply = 0;
  if (!fs.existsSync(dbFile)) problems.push('The backup holds no database.');
  else {
    const r = new Database(dbFile, { readonly: true });
    try {
      const ic = (r.pragma('integrity_check') as { integrity_check: string }[]).map((x) => x.integrity_check);
      if (!(ic.length === 1 && ic[0] === 'ok')) problems.push(`Database check: ${ic.slice(0, 3).join('; ')}`);
      const schema = (r.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number }).v;
      const newest = MIGRATIONS.at(-1)!.version;
      if (schema > newest) problems.push(`It was made by a newer TensorBank (schema ${schema}; this one has ${newest}). Update TensorBank first.`);
      restored = counts(r);
      if (restored.records !== header.records) problems.push(`${restored.records} records, the backup's header says ${header.records}.`);
      let bad = 0;
      for (const row of r.prepare(`SELECT body_md, body_sha256 FROM records ORDER BY random() LIMIT ${BODY_SAMPLE}`).all() as { body_md: string; body_sha256: string }[]) {
        if (sha256hex(row.body_md) !== row.body_sha256) bad++;
      }
      if (bad) problems.push(`${bad} sampled records don't match their content hash.`);
      let missing = 0;
      const base = path.basename(config.artifactsDir);
      const originals = columnsOf(r, 'artifacts').length ? (r.prepare(`SELECT sha256, storage FROM artifacts ORDER BY random() LIMIT ${ORIGINAL_SAMPLE}`).all() as { sha256: string; storage: string }[]) : [];
      for (const a of originals) {
        const f = path.join(dest, base, a.storage);
        if (!fs.existsSync(f) || sha256File(f) !== a.sha256) missing++;
      }
      if (missing) problems.push(`${missing} sampled originals are missing or altered.`);
      const stillHere = r.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
      if (db) for (const { record_id } of db.prepare('SELECT record_id FROM deletions').all() as { record_id: string }[]) if (stillHere.get(record_id)) reapply++;
    } finally {
      r.close();
    }
  }
  const live = db ? counts(db) : { records: 0, revisions: 0, connections: 0, originals: 0 };
  const lost = db && fs.existsSync(dbFile) ? lostRecords(db, dbFile) : 0;
  const info: StageInfo = { id, file, staged_at: nowIso(), header, ok: problems.length === 0, problems, restored, live, lost_since_backup: lost, deletions_to_reapply: reapply };
  // Everything staged (database, originals) on disk before the stage is published: the swap only renames these files,
  // and a rename doesn't flush their contents. stage.json, what makes the stage resumable and activatable, is written
  // (durably) only after; a failed flush leaves no stage at all.
  try {
    syncTree(dest);
    writeDurable(path.join(dest, 'stage.json'), JSON.stringify(info));
    syncDir(root(config));
  } catch (err) {
    fs.rmSync(dest, { recursive: true, force: true });
    throw err;
  }
  return info;
}

/**
 * Records in the bank now (not deleted) that a staged database doesn't have: what activating it would take away. By id,
 * not by the backup's time (its snapshot began before the header's time was set, so a record made in between is in
 * neither), and counted again whenever the stage is shown (records made since staging count too).
 */
export function lostRecords(db: DB, stagedDbFile: string): number {
  const r = new Database(stagedDbFile, { readonly: true });
  let staged: Set<string>;
  try {
    staged = new Set(r.prepare('SELECT id FROM records').pluck().all() as string[]);
  } finally {
    r.close();
  }
  let n = 0;
  for (const id of db.prepare("SELECT id FROM records WHERE lifecycle_state NOT IN ('deleted', 'deletion_pending')").pluck().iterate() as Iterable<string>) if (!staged.has(id)) n++;
  return n;
}

/** The staged restore as the Restore screen shows it: its records-lost count as of now. */
export function stagePreview(db: DB, config: Pick<Config, 'dataDir'>): StageInfo | null {
  const stage = currentStage(config);
  if (!stage) return null;
  const file = path.join(stageDir(config, stage.id), 'tensorbank.db');
  try {
    if (fs.existsSync(file)) stage.lost_since_backup = lostRecords(db, file);
  } catch {
    // shown as staged (the count from then)
  }
  return stage;
}

/** The staged restore waiting to be activated, if any. */
export function currentStage(config: Pick<Config, 'dataDir'>): StageInfo | null {
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root(config)).filter((d) => d.startsWith('stage-'));
  } catch {
    return null;
  }
  for (const d of dirs) {
    try {
      return JSON.parse(fs.readFileSync(path.join(root(config), d, 'stage.json'), 'utf8')) as StageInfo;
    } catch {
      // an interrupted stage: discarded on the next one
    }
  }
  return null;
}

/** Removes any staged restore (never one whose activation has been asked for: that is refused). */
export function discardStage(config: Pick<Config, 'dataDir'>): void {
  refuseIfActivating(config);
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root(config)).filter((d) => d.startsWith('stage-'));
  } catch {
    return;
  }
  for (const d of dirs) fs.rmSync(path.join(root(config), d), { recursive: true, force: true });
}

/** Asks for the staged restore to be put in place when the service next starts (the caller then exits). */
export function requestActivation(db: DB | null, config: Pick<Config, 'dataDir'>, stageId: string): void {
  if (staging) throw new RestoreError('Another backup is being checked; wait for it to finish.');
  refuseIfActivating(config);
  const stage = currentStage(config);
  if (!stage || stage.id !== stageId) throw new RestoreError('That staged restore is gone; stage it again.');
  if (!stage.ok) throw new RestoreError('This backup failed its checks; it cannot be restored.');
  // Every deletion the bank knows of, kept as a fallback only: the restore reconciles against the earlier database as
  // it was when the service stopped (finishRestore), which includes deletions accepted after this point.
  const deletions = db ? (db.prepare('SELECT record_id FROM deletions').all() as { record_id: string }[]).map((d) => d.record_id) : [];
  writeDurable(pendingFile(config), JSON.stringify({ stage_id: stageId, requested_at: nowIso(), deletions }));
}

/** Writes a file so that it is either wholly there or not at all, and on disk before this returns. */
function writeDurable(file: string, text: string): void {
  const tmpFile = `${file}.tmp`;
  const fd = fs.openSync(tmpFile, 'w', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpFile, file);
  syncDir(path.dirname(file));
}

/**
 * Syncs a folder's entries to disk. A failure is thrown (a move then stops before its source goes), except where
 * folders can't be synced at all: Windows (skipped), and a filesystem that says it doesn't support it (EINVAL).
 */
function syncDir(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EINVAL') throw err;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Moves a file or folder. A rename where it can; across filesystems, a copy to `<to>.partial` renamed into place,
 * then the source renamed to `<from>.gone` and removed: so at any moment, whichever of `from` and `to` exists is
 * complete (both, briefly, are), and an interrupted move can be finished or undone from what is on disk.
 */
function move(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    fs.rmSync(`${to}.partial`, { recursive: true, force: true });
    fs.cpSync(from, `${to}.partial`, { recursive: true, preserveTimestamps: true });
    // The copy is on disk (every file and folder in it, then its place) before the source goes.
    syncTree(`${to}.partial`);
    fs.renameSync(`${to}.partial`, to);
    syncDir(path.dirname(to));
    fs.renameSync(from, `${from}.gone`);
    syncDir(path.dirname(from));
    fs.rmSync(`${from}.gone`, { recursive: true, force: true });
  }
  // Both folders' entries on disk before the journal moves on (a rename is atomic, not durable, until then).
  syncDir(path.dirname(to));
  syncDir(path.dirname(from));
}

/** Syncs a file, or a folder and everything in it, to disk. */
function syncTree(p: string): void {
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    for (const e of fs.readdirSync(p)) syncTree(path.join(p, e));
    syncDir(p);
    return;
  }
  const fd = fs.openSync(p, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Undoes the moves the journal says were started (`started`: moves before it completed, it perhaps in progress;
 * later ones never touched, so their paths are left alone), newest first, from what is on disk. Each destination
 * was empty before its move (what was there had been moved aside by an earlier one), so for a started move: a
 * destination with no source is moved back; both present means a copy was interrupted after it completed (the
 * source is whole), and the copy goes. After each move is undone, `progress` records it (the journal's `started`
 * drops below it), so a repeat after a crash part-way never revisits a move already undone (whose destination a
 * later undo may have filled again). Throws if a move can't be undone.
 */
function undoMoves(moves: [string, string][], started: number, progress: (started: number) => void): void {
  for (let i = Math.min(started, moves.length - 1); i >= 0; i--) {
    const [a, b] = moves[i]!;
    for (const p of [a, b]) {
      fs.rmSync(`${p}.partial`, { recursive: true, force: true });
      fs.rmSync(`${p}.gone`, { recursive: true, force: true });
    }
    if (fs.existsSync(b)) {
      if (fs.existsSync(a)) {
        fs.rmSync(b, { recursive: true, force: true });
        syncDir(path.dirname(b)); // the removal on disk before the journal says this move is undone
      } else move(b, a);
    }
    progress(i - 1);
  }
}

/** The restore journal: on disk from the first move until the restored bank has been reconciled (finishRestore). */
export interface RestoreJournal {
  phase: 'swap' | 'reconcile';
  /** In the swap: the move being made (those before it are done; those after it untouched). */
  started: number;
  stage_id: string;
  before: string;
  moves: [string, string][];
  report: RestoreReport;
  /** Fallback when the earlier database can't be read: the deletions known when activation was asked for. */
  deletions: string[];
}

const journalFile = (config: Pick<Config, 'dataDir'>) => path.join(root(config), 'journal.json');

function readJournal(config: Pick<Config, 'dataDir'>): RestoreJournal | null {
  try {
    return JSON.parse(fs.readFileSync(journalFile(config), 'utf8')) as RestoreJournal;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`The restore journal can't be read (${(err as Error).message.slice(0, 120)}); see the runbook (Recovering the server).`);
  }
}

/**
 * At startup, before the database is opened: puts a requested restore in place, or finishes or undoes one a crash
 * interrupted. The live database and originals are moved aside into .restore/before-<time> (kept for the owner to
 * remove), the staged ones moved in, all recorded in a journal first. A failure (or a crash) part-way undoes the
 * moves, and the live bank stays as it was; if they can't be undone, this throws and the service doesn't start (it
 * tries again on the next start). Once in place, the journal waits for main.ts to reconcile the restored bank
 * (finishRestore) before anything is served.
 */
export function applyPendingRestore(
  config: Pick<Config, 'dataDir' | 'dbFile' | 'artifactsDir'>,
): { journal: RestoreJournal; release: () => void } | { error: string } | { deferred: string } | null {
  if (!fs.existsSync(journalFile(config)) && !fs.existsSync(pendingFile(config))) return null;
  // Nothing else may have the bank open while it is swapped (a backup archiving originals, the PC's ingest): the
  // bank lock, exclusively; held (by main.ts) until the restored bank is reconciled.
  const release = tryBankExclusive(config);
  if (!release) return { deferred: 'Another TensorBank process (a backup, or the PC sending sessions) has the bank open; the restore is put in place once it finishes.' };
  let out: { journal: RestoreJournal } | { error: string } | null;
  try {
    out = applyLocked(config);
  } catch (err) {
    release();
    throw err;
  }
  if (out && 'journal' in out) return { journal: out.journal, release };
  release();
  return out;
}

function applyLocked(config: Pick<Config, 'dataDir' | 'dbFile' | 'artifactsDir'>): { journal: RestoreJournal } | { error: string } | null {
  const existing = readJournal(config);
  if (existing?.phase === 'reconcile') return { journal: existing };
  if (existing?.phase === 'swap') {
    undoMoves(existing.moves, existing.started ?? -1, (n) => writeDurable(journalFile(config), JSON.stringify({ ...existing, started: n }))); // throws: the service doesn't start half-swapped
    fs.rmSync(journalFile(config), { force: true });
    fs.rmSync(pendingFile(config), { force: true });
    return { error: 'The restore was interrupted while being put in place; the live bank was put back.' };
  }
  let pending: { stage_id: string; deletions: string[] };
  try {
    pending = JSON.parse(fs.readFileSync(pendingFile(config), 'utf8')) as { stage_id: string; deletions: string[] };
  } catch {
    return null;
  }
  const stage = currentStage(config);
  const sdir = stageDir(config, pending.stage_id);
  if (!stage || stage.id !== pending.stage_id || !fs.existsSync(path.join(sdir, 'tensorbank.db'))) {
    fs.rmSync(pendingFile(config), { force: true });
    return { error: 'The staged restore was gone; nothing was changed.' };
  }
  const at = nowIso().replace(/[-:.]/g, '');
  const before = path.join(root(config), `before-${at}`);
  const base = path.basename(config.artifactsDir);
  fs.mkdirSync(path.join(before, base), { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.artifactsDir, { recursive: true });
  const moves: [string, string][] = [];
  for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(config.dbFile + suffix)) moves.push([config.dbFile + suffix, path.join(before, path.basename(config.dbFile) + suffix)]);
  for (const e of fs.readdirSync(config.artifactsDir)) moves.push([path.join(config.artifactsDir, e), path.join(before, base, e)]);
  moves.push([path.join(sdir, 'tensorbank.db'), config.dbFile]);
  const staged = path.join(sdir, base);
  if (fs.existsSync(staged)) for (const e of fs.readdirSync(staged)) moves.push([path.join(staged, e), path.join(config.artifactsDir, e)]);
  const report: RestoreReport = {
    restored_at: nowIso(),
    backup_file: stage.file,
    backup_created_at: stage.header.created_at,
    previous_kept_in: before,
    deletions_reapplied: 0,
    records: stage.restored.records,
  };
  // started -1: nothing moved yet. Before each move the journal names it, so an undo touches only moves begun.
  const journal: RestoreJournal = { phase: 'swap', started: -1, stage_id: stage.id, before, moves, report, deletions: pending.deletions };
  writeDurable(journalFile(config), JSON.stringify(journal));
  fs.rmSync(pendingFile(config), { force: true }); // the journal carries it from here
  try {
    for (let i = 0; i < moves.length; i++) {
      journal.started = i;
      writeDurable(journalFile(config), JSON.stringify(journal));
      move(moves[i]![0], moves[i]![1]);
    }
  } catch (err) {
    undoMoves(moves, journal.started, (n) => {
      journal.started = n;
      writeDurable(journalFile(config), JSON.stringify(journal));
    }); // throws: the journal stays and the next start tries again
    fs.rmSync(journalFile(config), { force: true });
    return { error: `The restore could not be put in place (${(err as Error).message.slice(0, 160)}); the live bank was put back.` };
  }
  syncDir(path.dirname(config.dbFile));
  journal.phase = 'reconcile';
  writeDurable(journalFile(config), JSON.stringify(journal));
  fs.rmSync(sdir, { recursive: true, force: true });
  return { journal };
}

// The credentials and access rules the restored bank takes from the earlier one (as it was when the service stopped):
// a restore brings back content, never a revoked token, a removed connection, a broader read policy or an old
// password. Rows only the restored bank has are revoked; rows only the earlier one has are carried over.
const CREDENTIALS: { table: string; key: string; revoke?: string; replace?: boolean }[] = [
  { table: 'owner', key: 'id', replace: true },
  { table: 'recovery_codes', key: 'code_hash', replace: true },
  { table: 'principals', key: 'id', revoke: "status = 'disabled', removed_at = COALESCE(removed_at, @now)" },
  { table: 'agent_profiles', key: 'principal_id', revoke: 'connect_until = NULL' },
  { table: 'oauth_clients', key: 'client_id' },
  { table: 'oauth_tokens', key: 'token_hash', revoke: 'revoked_at = COALESCE(revoked_at, @nowSec)' },
  { table: 'oauth_codes', key: 'code_hash', replace: true },
  { table: 'admin_sessions', key: 'token_hash', revoke: 'revoked_at = COALESCE(revoked_at, @nowSec)' },
  { table: 'devices', key: 'id', revoke: "status = 'revoked', token_hash = NULL, revoked_at = COALESCE(revoked_at, @now)" },
  { table: 'device_pairings', key: 'code_hash', replace: true },
  // Connector credentials (sealed with this server's connector key) and collection rules: as they are now; one
  // cleared since stays cleared.
  { table: 'google_connection', key: 'id', replace: true },
  { table: 'github_connection', key: 'id', replace: true },
  { table: 'openrouter', key: 'id', replace: true },
  { table: 'work_triggers', key: 'id', replace: true },
  // Which worker may do which task (routing.ts): as now; a task restricted since stays restricted.
  { table: 'work_routing', key: 'task', replace: true },
  // Which bots may ask the Librarian: as now; one turned off since stays off.
  { table: 'librarian_access', key: 'principal_id', replace: true },
  { table: 'source_rules', key: 'source', replace: true },
  // Project names as the owner has them now (a rename since keeps mapping the old name: records.ts applySourceProject).
  { table: 'project_aliases', key: 'alias_folded', replace: true },
  // What OpenRouter has cost: the monthly cap counts this ledger, so a restore can't hand back money already spent.
  { table: 'openrouter_calls', key: 'id', replace: true },
  // Items allowed back in after a deletion, not yet sent again.
  { table: 'reimport_allowed', key: 'record_id', replace: true },
  // Review decisions with their times (as-of freshness), as the earlier bank has them with today's review states.
  { table: 'review_events', key: 'id', replace: true },
];

// Sharing and collection switches on restored sources: as they are now for each one the earlier bank has, off for
// the rest (never broader than now).
// cols: taken from the earlier bank for every row it has (sharing, collection, what is collected and the project it
// goes to); off: set for a row it lacks (collection and sharing off; the rest then doesn't matter).
const GRANTS: { table: string; key: string; cols: string[]; off: Record<string, number> }[] = [
  { table: 'gmail_labels', key: 'label_id', cols: ['share_apps', 'collect'], off: { share_apps: 0, collect: 0 } },
  { table: 'calendars', key: 'calendar_id', cols: ['bots', 'collect', 'project'], off: { bots: 0, collect: 0 } },
  { table: 'drive_folders', key: 'folder_id', cols: ['collect', 'project', 'subfolder_mode', 'subfolders'], off: { collect: 0 } },
  { table: 'github_repos', key: 'repo', cols: ['enabled', 'issues', 'pulls', 'project'], off: { enabled: 0 } },
];

function reconcileGrants(db: DB, prev: Database.Database): void {
  // An earlier bank older than a table or column has no current setting for it: off.
  const has = (table: string, col: string) => columnsOf(prev, table).includes(col);
  for (const g of GRANTS) {
    const avail = g.cols.filter((c) => has(g.table, c));
    const now = new Map(
      has(g.table, g.key) ? (prev.prepare(`SELECT ${g.key} AS k${avail.map((c) => `, ${c}`).join('')} FROM ${g.table}`).all() as Record<string, unknown>[]).map((r) => [r.k, r]) : [],
    );
    const here = new Set(columnsOf(db, g.table));
    for (const { k } of db.prepare(`SELECT ${g.key} AS k FROM ${g.table}`).all() as { k: unknown }[]) {
      const p = now.get(k);
      // A row the earlier bank has: its values (where it has the column); one it lacks, or a switch it has no column
      // for: off.
      const set: [string, unknown][] = p
        ? [...avail.filter((c) => here.has(c)).map((c): [string, unknown] => [c, p[c]]), ...Object.entries(g.off).filter(([c]) => !avail.includes(c))]
        : Object.entries(g.off);
      if (set.length) db.prepare(`UPDATE ${g.table} SET ${set.map(([c]) => `${c} = ?`).join(', ')} WHERE ${g.key} = ?`).run(...set.map(([, v]) => v), k);
    }
  }
  // Bots read a calendar's events by its owner-only tags, not its switch: events of a calendar not shared now are
  // tagged owner-only again (the backup's may predate the owner turning sharing off). Tags are only added here.
  // Every calendar the restored events belong to, listed or not (a removed calendar's events stay): shared with bots
  // only if the earlier bank shares it now.
  const sharedNow = has('calendars', 'bots') ? prev.prepare('SELECT 1 FROM calendars WHERE calendar_id = ? AND bots = 1') : null;
  for (const { calendar_id } of db.prepare('SELECT DISTINCT calendar_id FROM calendar_events').all() as { calendar_id: string }[]) {
    if (!sharedNow?.get(calendar_id)) retagCalendarEvents(db, calendar_id, false);
  }
  // A thread's labels (what shares it) as Gmail had them in the earlier bank; a thread it lacks is in none.
  const prevLabels = has('gmail_thread_labels', 'label_id') ? prev.prepare('SELECT label_id FROM gmail_thread_labels WHERE thread_id = ?') : null;
  for (const { thread_id } of db.prepare('SELECT DISTINCT thread_id FROM gmail_thread_labels').all() as { thread_id: string }[]) {
    db.prepare('DELETE FROM gmail_thread_labels WHERE thread_id = ?').run(thread_id);
    for (const { label_id } of (prevLabels?.all(thread_id) ?? []) as { label_id: string }[]) db.prepare('INSERT OR IGNORE INTO gmail_thread_labels (thread_id, label_id) VALUES (?, ?)').run(thread_id, label_id);
  }
  // Apps read a shared Gmail thread only while its record shows the thread as Gmail has it (content_current): kept
  // only where the earlier bank vouched for the very same text.
  const prevCurrent = has('gmail_threads', 'content_current')
    ? prev.prepare(
        "SELECT r.body_sha256 AS sha FROM gmail_threads t JOIN records r ON r.source = 'gmail' AND r.source_ref = t.thread_id AND r.kind = 'source' WHERE t.thread_id = ? AND t.content_current = 1",
      )
    : null;
  for (const t of db
    .prepare("SELECT t.thread_id, r.body_sha256 AS sha FROM gmail_threads t LEFT JOIN records r ON r.source = 'gmail' AND r.source_ref = t.thread_id AND r.kind = 'source' WHERE t.content_current = 1")
    .all() as { thread_id: string; sha: string | null }[]) {
    const p = prevCurrent?.get(t.thread_id) as { sha: string } | undefined;
    if (!p || !t.sha || p.sha !== t.sha) db.prepare('UPDATE gmail_threads SET content_current = 0 WHERE thread_id = ?').run(t.thread_id);
  }
}

/** The work item a withdrawn-and-replaced one became, in either bank (as work.ts currentWorkId follows it). */
function currentIn(d: Database.Database | DB, id: string): string {
  return followReplacements(d, id);
}

/**
 * A repeatable job's standing grant after a restore (jobs.ts): never more than either bank gave it. With the earlier
 * bank, the fewer runs and the earlier end of the two (none if either had none, or the job is gone there); without it,
 * none: the owner grants runs again.
 */
export function reconcileJobs(db: DB, prev: Database.Database | null): void {
  // A run the backup has queued that wasn't queued on the earlier bank (withdrawn, done, or never there) is closed,
  // and its work withdrawn: restored work runs on no grant but the one it had then (QC396-6). Without the earlier
  // bank, every queued run is.
  // A run is kept only if, on the earlier bank, its work as it stands (the item it became, if replaced) was still
  // pending: its run status there is refreshed only hourly (QC397-1). Withdrawn, its work as it stands here (following
  // replacements in the restored bank too: QC397-2) is cancelled.
  const prevRun = prev && columnsOf(prev, 'job_runs').length ? prev.prepare('SELECT work_id, state FROM job_runs WHERE id = ?') : null;
  const prevPending = (workId: string): boolean => {
    if (!prev) return false;
    const w = prev.prepare('SELECT status FROM work_items WHERE id = ?').get(currentIn(prev, workId)) as { status: string } | undefined;
    return w?.status === 'pending';
  };
  const now = nowIso();
  for (const r of db.prepare("SELECT id, work_id FROM job_runs WHERE state = 'queued'").all() as { id: string; work_id: string | null }[]) {
    const before = prevRun?.get(r.id) as { work_id: string | null; state: string } | undefined;
    // Both: still open there, and its work still pending there.
    if (before?.state === 'queued' && before.work_id && prevPending(before.work_id)) continue;
    db.prepare("UPDATE job_runs SET state = 'missed', detail = 'Withdrawn by a restore.', finished_at = ? WHERE id = ?").run(now, r.id);
    if (r.work_id) db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'restored', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, currentIn(db, r.work_id));
  }
  if (!prev || !columnsOf(prev, 'jobs').length) {
    db.prepare('UPDATE jobs SET grant_runs_left = NULL, grant_until = NULL, granted_at = NULL').run();
    return;
  }
  const before = prev.prepare('SELECT grant_runs_left AS runs, grant_until AS until FROM jobs WHERE id = ?');
  for (const j of db.prepare('SELECT id, grant_runs_left AS runs, grant_until AS until FROM jobs').all() as { id: string; runs: number | null; until: string | null }[]) {
    const p = before.get(j.id) as { runs: number | null; until: string | null } | undefined;
    if (!p || p.runs === null || p.until === null || j.runs === null || j.until === null) {
      db.prepare('UPDATE jobs SET grant_runs_left = NULL, grant_until = NULL, granted_at = NULL WHERE id = ?').run(j.id);
      continue;
    }
    db.prepare('UPDATE jobs SET grant_runs_left = ?, grant_until = ? WHERE id = ?').run(Math.min(p.runs, j.runs), p.until < j.until ? p.until : j.until, j.id);
  }
}

/** A lesson scoped to one bot on the earlier bank stays scoped (lessons.ts: read by that bot alone, of all bots). */
function reconcileLessons(db: DB, prev: Database.Database): void {
  if (!columnsOf(prev, 'lesson_scopes').length) return;
  const here = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const keep = db.prepare('INSERT INTO lesson_scopes (record_id, principal_id) VALUES (?, ?) ON CONFLICT (record_id) DO UPDATE SET principal_id = excluded.principal_id');
  for (const s of prev.prepare('SELECT record_id, principal_id FROM lesson_scopes').all() as { record_id: string; principal_id: string }[]) {
    if (here.get(s.record_id)) keep.run(s.record_id, s.principal_id);
  }
}

/**
 * What bots may read of project briefs, after a restore (QC390-2, QC391-2 and 3): never more than either bank allowed.
 * - Bots read the newest brief only if both banks let them (without the earlier bank, or with an older one: the
 *   accepted one).
 * - Every hold is the stricter of the two banks' (accepted < waiting < rejected or retired); a waiting brief held
 *   more strictly now is retired here too (archived, no longer the project's waiting brief).
 * - A project whose briefs waited for the owner on either bank still does, whether or not its accepted brief is in
 *   the backup (the next brief is then held until accepted); one whose current brief the owner has confirmed by now
 *   (reconcileRecordAccess brought today's review state) counts as accepted.
 */
export function reconcileBriefs(db: DB, prev: Database.Database | null): void {
  const prevNewest =
    !!prev && columnsOf(prev, 'app_settings').length > 0 && (prev.prepare('SELECT value FROM app_settings WHERE key = ?').get(SETTING_KEYS.briefsBotsRead) as { value: string } | undefined)?.value === 'newest';
  if (!prevNewest) setSetting(db, SETTING_KEYS.briefsBotsRead, null);
  if (prev && columnsOf(prev, 'brief_proposals').length) {
    const here = db.prepare('SELECT 1 FROM records WHERE id = ?');
    const hold = db.prepare(
      `INSERT INTO brief_proposals (record_id, state, created_at, decided_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (record_id) DO UPDATE SET state = excluded.state, decided_at = excluded.decided_at WHERE ${HOLD_RANK_SQL('brief_proposals.state')} < ${HOLD_RANK_SQL('excluded.state')}`,
    );
    for (const p of prev.prepare("SELECT record_id, state, created_at, decided_at FROM brief_proposals WHERE state <> 'accepted'").all() as {
      record_id: string;
      state: string;
      created_at: string;
      decided_at: string | null;
    }[]) {
      if (here.get(p.record_id)) hold.run(p.record_id, p.state, p.created_at, p.decided_at);
    }
  }
  // A waiting brief here whose hold is now rejected or retired is no longer anyone's to review.
  for (const { project_folded } of db
    .prepare("SELECT b.project_folded FROM briefs b JOIN brief_proposals p ON p.record_id = b.pending_record_id WHERE p.state IN ('rejected', 'retired')")
    .all() as { project_folded: string }[]) {
    retirePending(db, project_folded);
  }
  // The review requirement: the earlier bank's (or, from before brief_review, its accepted briefs'), and today's
  // confirmations.
  if (prev && columnsOf(prev, 'brief_review').length) {
    const add = db.prepare('INSERT OR IGNORE INTO brief_review (project_folded, since) VALUES (?, ?)');
    for (const r of prev.prepare('SELECT project_folded, since FROM brief_review').all() as { project_folded: string; since: string }[]) add.run(r.project_folded, r.since);
  } else if (prev && columnsOf(prev, 'briefs').includes('accepted_at')) {
    const add = db.prepare('INSERT OR IGNORE INTO brief_review (project_folded, since) VALUES (?, ?)');
    for (const r of prev.prepare('SELECT project_folded, accepted_at FROM briefs WHERE accepted_at IS NOT NULL').all() as { project_folded: string; accepted_at: string }[]) {
      add.run(r.project_folded, r.accepted_at);
    }
  }
  db.prepare(
    `UPDATE briefs SET accepted_at = (SELECT COALESCE(r.verified_at, r.updated_at) FROM records r WHERE r.id = briefs.brief_record_id)
      WHERE accepted_at IS NULL AND EXISTS (SELECT 1 FROM records r WHERE r.id = briefs.brief_record_id AND r.review_state = 'confirmed' AND r.lifecycle_state = 'active')
        AND NOT EXISTS (SELECT 1 FROM brief_proposals p WHERE p.record_id = briefs.brief_record_id AND p.state <> 'accepted')`,
  ).run();
  db.prepare("INSERT OR IGNORE INTO brief_review (project_folded, since) SELECT project_folded, accepted_at FROM briefs WHERE accepted_at IS NOT NULL").run();
}

/**
 * Voice profiles as the owner has them now. A profile, item or guide the backup holds that the earlier bank doesn't was
 * deleted since (everything in the backup existed then): deleted here too. Who may read or record each profile
 * (voice_access) is the earlier bank's, for the profiles and connections both have; whether a profile is paused, its
 * channels and settings, an item's marks (not learned from, claims flag, exemplar, the stated reason) and the owner's decisions on
 * guides are as they are now.
 */
function reconcileVoice(db: DB, prev: Database.Database): void {
  const prevHas = (table: string) => columnsOf(prev, table).length > 0;
  // What goes, noted first: the copies of its texts in work history and evaluation cases go with it (voice.ts scrubCopies).
  const gone = { profiles: [] as string[], items: [] as { id: string; profile_id: string }[] };
  // And their words, by profile: guides, other items' notes and work copies quoting them lose them too (forgetVoiceTexts).
  const goneTexts = new Map<string, string[]>();
  // What came of a draft deleted since (its pair, its rejection) holds a copy of its text in work snapshots too: those
  // items' copies are scrubbed as well (the pair itself comes over as the original the earlier bank made it).
  if (prevHas('voice_items')) {
    const keepItems = new Set((prev.prepare('SELECT id FROM voice_items').all() as { id: string }[]).map((r) => r.id));
    for (const d of db.prepare("SELECT d.id AS draft, x.id, x.profile_id FROM voice_items d JOIN voice_items x ON x.draft_item_id = d.id WHERE d.kind = 'draft'").all() as { draft: string; id: string; profile_id: string }[]) {
      if (!keepItems.has(d.draft)) gone.items.push({ id: d.id, profile_id: d.profile_id });
    }
  }
  for (const table of ['voice_profiles', 'voice_guides', 'voice_items']) {
    const keep = new Set(prevHas(table) ? (prev.prepare(`SELECT id FROM ${table}`).all() as { id: string }[]).map((r) => r.id) : []);
    const drop = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    const cols = table === 'voice_profiles' ? 'id, id AS profile_id' : 'id, profile_id';
    for (const r of db.prepare(`SELECT ${cols} FROM ${table}`).all() as { id: string; profile_id: string }[]) {
      if (keep.has(r.id)) continue;
      if (table === 'voice_profiles') gone.profiles.push(r.id);
      else if (table === 'voice_items') {
        gone.items.push(r);
        const texts = voiceItemTexts(db.prepare('SELECT draft_text, final_text, note FROM voice_items WHERE id = ?').get(r.id) as Pick<VoiceItemRow, 'draft_text' | 'final_text' | 'note'>);
        goneTexts.set(r.profile_id, [...(goneTexts.get(r.profile_id) ?? []), ...texts]);
      }
      drop.run(r.id);
    }
  }
  // What work and evaluation cases were given of them before (an earlier note or text): forgotten too, read before the
  // copies are scrubbed; of a pair whose draft went, only that draft (its post comes over) (QC350-1).
  const deleted = new Set(gone.items.filter((it) => !db.prepare('SELECT 1 FROM voice_items WHERE id = ?').get(it.id)).map((it) => it.id));
  for (const it of gone.items) {
    if (gone.profiles.includes(it.profile_id)) continue;
    const copied = deleted.has(it.id) ? copiedItemTexts(db, it.profile_id, [it.id]) : copiedItemTexts(db, it.profile_id, [it.id], ['draft']);
    goneTexts.set(it.profile_id, [...(goneTexts.get(it.profile_id) ?? []), ...copied]);
  }
  for (const p of gone.profiles) scrubCopies(db, p);
  for (const it of gone.items) if (!gone.profiles.includes(it.profile_id)) scrubCopies(db, it.profile_id, it.id);
  // What the backup's copies (work params, guides, other items' notes) still quote of what was deleted since goes; a
  // restored pending distillation given such words is withdrawn (QC349-3). (Guides and notes the earlier bank has are
  // then carried over as it has them: scrubbed when the deletion happened.)
  for (const [profileId, texts] of goneTexts) if (!gone.profiles.includes(profileId)) forgetVoiceTexts(db, profileId, texts);
  db.prepare('DELETE FROM voice_access').run();
  if (!prevHas('voice_profiles')) return;
  const carry = (table: string, wanted: string[], adjust: (row: Record<string, unknown>) => void = () => {}) => {
    // Only columns the earlier bank has (it may predate one: an upgrade between).
    const theirs = new Set(columnsOf(prev, table));
    const cols = wanted.filter((c) => theirs.has(c));
    if (!cols.length) return;
    const get = prev.prepare(`SELECT ${cols.join(', ')} FROM ${table} WHERE id = ?`);
    const set = db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`);
    for (const { id } of db.prepare(`SELECT id FROM ${table}`).all() as { id: string }[]) {
      const row = get.get(id) as Record<string, unknown> | undefined;
      if (row) {
        adjust(row);
        set.run({ ...row, id });
      }
    }
  };
  carry('voice_profiles', ['description', 'channels', 'paused', 'settings']); // not the name: two renamed since could clash midway
  carry('voice_items', ['learn', 'claims_flag', 'exemplar', 'exemplar_reason', 'note', 'status', 'kind', 'draft_item_id', 'draft_key', 'draft_text', 'match_method', 'match_confidence', 'edit_class', 'char_edit_ratio', 'token_edit_ratio', 'length_delta', 'distilled_in', 'updated_at'], (row) => {
    // Settled since against a draft recorded after the backup: the pairing (its text, the decision) stays, the link to a
    // draft this bank doesn't hold goes.
    if (row.draft_item_id && !db.prepare('SELECT 1 FROM voice_items WHERE id = ?').get(row.draft_item_id)) row.draft_item_id = null;
  });
  carry('voice_guides', ['status', 'guide_md', 'rules', 'exemplars', 'changelog_md', 'decided_at']);
  // An item counts as learned only up to the guide this bank has confirmed (the newest confirmed one): one learned into a
  // later guide (confirmed after the backup, so not here), or into any while none is, is to be learned again.
  db.prepare(
    "UPDATE voice_items SET distilled_in = NULL WHERE distilled_in IS NOT NULL AND distilled_in > COALESCE((SELECT MAX(g.version) FROM voice_guides g WHERE g.profile_id = voice_items.profile_id AND g.status = 'confirmed'), 0)",
  ).run();
  const add = db.prepare('INSERT OR IGNORE INTO voice_access (profile_id, principal_id, role) SELECT @profile_id, @principal_id, @role WHERE EXISTS (SELECT 1 FROM voice_profiles WHERE id = @profile_id) AND EXISTS (SELECT 1 FROM principals WHERE id = @principal_id)');
  for (const r of prev.prepare('SELECT profile_id, principal_id, role FROM voice_access').all()) add.run(r);
}

const columnsOf = (db: Database.Database | DB, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

/**
 * MCP event subscriptions are credentials of their apps, tied to sign-ins: a restore keeps none, the backup's or today's
 * (each app subscribes again when it reconnects), and their deliveries still to come are called off (QC384-5).
 */
function clearEventSubscriptions(db: DB): void {
  db.prepare("UPDATE wake_deliveries SET outcome = 'cancelled', error = 'TensorBank was restored from a backup.', next_attempt_at = NULL, lease_until = NULL WHERE route = 'mcp-events' AND outcome IN ('retrying', 'sending')").run();
  db.prepare('DELETE FROM event_subscriptions').run();
  db.prepare('DELETE FROM event_verifications').run();
}

function reconcileCredentials(db: DB, prev: Database.Database): void {
  clearEventSubscriptions(db);
  const now = nowIso();
  const nowSec = Math.floor(Date.now() / 1000);
  for (const t of CREDENTIALS) {
    const prevCols = new Set(columnsOf(prev, t.table));
    // An earlier bank older than this table (an upgrade since): nothing current to carry, so nothing restored is kept.
    if (!prevCols.size) {
      if (t.replace) db.prepare(`DELETE FROM ${t.table}`).run();
      else if (t.revoke) db.prepare(`UPDATE ${t.table} SET ${t.revoke}`).run({ now, nowSec });
      continue;
    }
    const cols = columnsOf(db, t.table).filter((c) => prevCols.has(c));
    const rows = prev.prepare(`SELECT ${cols.join(', ')} FROM ${t.table}`).all() as Record<string, unknown>[];
    const keys = new Set(rows.map((r) => r[t.key]));
    // Replaced even by nothing: an owner reset since (no owner now) leaves the restored bank without one too.
    if (t.replace) db.prepare(`DELETE FROM ${t.table}`).run();
    else if (t.revoke) {
      for (const { k } of db.prepare(`SELECT ${t.key} AS k FROM ${t.table}`).all() as { k: unknown }[]) {
        if (!keys.has(k)) db.prepare(`UPDATE ${t.table} SET ${t.revoke} WHERE ${t.key} = @k`).run({ k, now, nowSec });
      }
    }
    const set = cols.filter((c) => c !== t.key).map((c) => `${c} = excluded.${c}`);
    const upsert = db.prepare(
      `INSERT INTO ${t.table} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')}) ON CONFLICT (${t.key}) DO ${set.length ? `UPDATE SET ${set.join(', ')}` : 'NOTHING'}`,
    );
    for (const r of rows) {
      try {
        db.transaction(() => upsert.run(r))(); // a savepoint: one row that can't be carried over doesn't stop the rest
      } catch {
        // a clash (a connection's name, a vanished client): left out, so the app reconnects; never kept broader
        if (t.revoke && db.prepare(`SELECT 1 FROM ${t.table} WHERE ${t.key} = ?`).get(r[t.key])) db.prepare(`UPDATE ${t.table} SET ${t.revoke} WHERE ${t.key} = @k`).run({ k: r[t.key], now, nowSec });
      }
    }
  }
  // Triggers are as they are now, but the handoffs and wake deliveries are the backup's: a handoff checkpoint from now
  // could have moved past a handoff whose wake the backup doesn't hold. Each handoff trigger starts afresh, waking
  // once for the restored bank's open handoffs (QC405-2).
  if (columnsOf(db, 'work_triggers').includes('handoff_since')) db.prepare('UPDATE work_triggers SET handoff_since = NULL, handoff_since_rid = NULL').run();
}

/**
 * Doc Press presses as the owner has them now (QC375-1): one removed since goes again, with its runs and pending work;
 * one the earlier bank has takes its status, trigger, patterns, project and branch from it (so a pause or a narrower
 * pattern made since stands). An earlier bank older than Doc Press has none: every restored press is paused.
 */
export function reconcileDocPresses(db: DB, prev: Database.Database): void {
  if (!columnsOf(prev, 'doc_presses').length) {
    db.prepare("UPDATE doc_presses SET status = 'paused'").run();
    return;
  }
  const kept = new Map((prev.prepare('SELECT id, status, trigger, include, exclude, project, branch FROM doc_presses').all() as Record<string, unknown>[]).map((r) => [r.id, r]));
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'invalid', updated_at = ? WHERE task = 'doc-press' AND status = 'pending' AND json_extract(params, '$.press_id') = ?");
  const update = db.prepare('UPDATE doc_presses SET status = @status, trigger = @trigger, include = @include, exclude = @exclude, project = @project, branch = @branch WHERE id = @id');
  for (const { id } of db.prepare('SELECT id FROM doc_presses').all() as { id: string }[]) {
    const now = kept.get(id);
    if (!now) {
      cancel.run(nowIso(), id);
      db.prepare('DELETE FROM doc_presses WHERE id = ?').run(id);
    } else update.run(now);
  }
}

/** When the earlier database can't be read: every restored credential is revoked (apps and devices reconnect). */
function revokeAllCredentials(db: DB): void {
  const now = nowIso();
  const nowSec = Math.floor(Date.now() / 1000);
  db.prepare('UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?)').run(nowSec);
  db.prepare('UPDATE admin_sessions SET revoked_at = COALESCE(revoked_at, ?)').run(nowSec);
  db.prepare('DELETE FROM oauth_codes').run();
  db.prepare("UPDATE devices SET status = 'revoked', token_hash = NULL, revoked_at = COALESCE(revoked_at, ?)").run(now);
  db.prepare('DELETE FROM device_pairings').run();
  // Connector credentials cleared (sign in or add the key again), sharing off, no Gmail thread vouched current.
  db.prepare('UPDATE google_connection SET token_sealed = NULL').run();
  db.prepare('UPDATE github_connection SET token_sealed = NULL').run();
  // The spending ledger is the backup's, so this month's spend is unknown: the cap goes to $0 until the owner sets it
  // again, so adding the key back never silently reopens a budget already spent (QC350-6).
  db.prepare('UPDATE openrouter SET key_sealed = NULL, enabled = 0, monthly_cap_usd = 0').run();
  db.prepare('UPDATE work_triggers SET enabled = 0').run();
  // Event subscriptions are credentials of their apps: gone (each app subscribes again when it reconnects).
  clearEventSubscriptions(db);
  // What the owner switched off since can't be known: every source is paused and every folder, calendar, label and
  // repository stops collecting, so nothing collects again until the owner turns it back on (QC350-5). (Worker routes
  // stay as the backup had them: every connection is revoked above, so none works until the owner reconnects it.)
  db.prepare("UPDATE source_rules SET mode = 'paused' WHERE mode = 'collect'").run();
  db.prepare(
    `INSERT OR IGNORE INTO source_rules (source, mode, interval_minutes, include, exclude, default_project, tags, privacy, review, min_chars, last_run_at, updated_at)
     SELECT DISTINCT source, 'paused', NULL, '[]', '[]', NULL, '[]', 'normal', 'unreviewed', 0, NULL, ? FROM records WHERE kind = 'source'`,
  ).run(now);
  db.prepare('UPDATE drive_folders SET collect = 0').run();
  db.prepare('UPDATE calendars SET collect = 0').run();
  db.prepare('UPDATE gmail_labels SET collect = 0').run();
  db.prepare('UPDATE github_repos SET enabled = 0').run();
  db.prepare("UPDATE doc_presses SET status = 'paused'").run(); // Doc Press too (QC375-1)
  db.prepare('UPDATE gmail_labels SET share_apps = 0').run();
  db.prepare('UPDATE calendars SET bots = 0').run();
  for (const { calendar_id } of db.prepare('SELECT DISTINCT calendar_id FROM calendar_events').all() as { calendar_id: string }[]) retagCalendarEvents(db, calendar_id, false);
  db.prepare('UPDATE gmail_threads SET content_current = 0').run();
  // No bot reads or records a voice profile, and none is learned from, until the owner says so again.
  db.prepare('DELETE FROM voice_access').run();
  db.prepare('UPDATE voice_profiles SET paused = 1').run();
  // The owner's sign-in from the backup may be one replaced since (an old password, authenticator or unused
  // recovery codes): it goes, and the owner is set up again on the server (tb owner:create; runbook).
  db.prepare('DELETE FROM recovery_codes').run();
  db.prepare('DELETE FROM owner').run();
}

/**
 * Deletions: every record deleted in the earlier bank is deleted in the restored one too, whenever it was deleted
 * (not by a cut-off time). A deleted record the backup doesn't hold comes over as a tombstone (no content), so its
 * source can't send it back. Returns how many restored records were marked for deletion.
 */
function reconcileDeletions(db: DB, prev: Database.Database | null, fallback: string[]): number {
  type Gone = { id: string; kind: string; type: string; source: string; source_ref: string | null; origin_kind: string; created_at: string };
  const gone: Gone[] = prev
    ? (prev
        .prepare(
          `SELECT r.id, r.kind, r.type, r.source, r.source_ref, r.origin_kind, r.created_at FROM records r
           WHERE r.lifecycle_state IN ('deleted', 'deletion_pending')${columnsOf(prev, 'deletions').length ? ' OR r.id IN (SELECT record_id FROM deletions)' : ''}`,
        )
        .all() as Gone[])
    : fallback.map((id) => ({ id, kind: '', type: '', source: '', source_ref: null, origin_kind: '', created_at: '' }));
  const empty = sha256hex('');
  const now = nowIso();
  const toDelete: string[] = [];
  for (const g of gone) {
    const here = db.prepare('SELECT lifecycle_state FROM records WHERE id = ?').get(g.id) as { lifecycle_state: string } | undefined;
    if (here) {
      if (here.lifecycle_state !== 'deleted' && here.lifecycle_state !== 'deletion_pending') toDelete.push(g.id);
      // The owner let the source send it again (allowReimport) after the backup: so does the restored tombstone.
      if (prev && g.source_ref === null) {
        // With the restored Drive checkpoint for it gone, so the next sync reads the file again (as allowReimport does).
        const was = db.prepare("SELECT source, source_ref FROM records WHERE id = ? AND kind = 'source'").get(g.id) as { source: string; source_ref: string | null } | undefined;
        if (was?.source === 'gdrive' && was.source_ref) db.prepare('DELETE FROM drive_files WHERE file_id = ?').run(was.source_ref);
        db.prepare("UPDATE records SET source_ref = NULL WHERE id = ? AND kind = 'source'").run(g.id);
      }
      continue;
    }
    if (!prev || g.kind !== 'source' || !g.source_ref) continue;
    // The same source item under another id here (collected again after an earlier restore): deleted too, and its
    // tombstone holds the reference, so none is inserted.
    const same = db.prepare("SELECT id, lifecycle_state FROM records WHERE source = ? AND source_ref = ? AND kind = 'source'").get(g.source, g.source_ref) as
      | { id: string; lifecycle_state: string }
      | undefined;
    if (same) {
      if (same.lifecycle_state !== 'deleted' && same.lifecycle_state !== 'deletion_pending') toDelete.push(same.id);
      continue;
    }
    db.prepare(
      `INSERT OR IGNORE INTO records (id, kind, type, title, source, source_ref, body_md, body_sha256, origin_kind, lifecycle_state, created_at, updated_at)
       VALUES (?, 'source', ?, 'Deleted record', ?, ?, '', ?, ?, 'deleted', ?, ?)`,
    ).run(g.id, g.type, g.source, g.source_ref, empty, g.origin_kind, g.created_at, now);
    db.prepare("INSERT INTO deletions (record_id, requested_at, status, completed_at) VALUES (?, ?, 'done', ?) ON CONFLICT (record_id) DO NOTHING").run(g.id, now, now);
    indexRecord(db, g.id);
  }
  let marked = 0;
  for (let i = 0; i < toDelete.length; i += DELETION_LIMITS.perRequest) marked += requestDeletion(db, toDelete.slice(i, i + DELETION_LIMITS.perRequest));
  return marked;
}

/**
 * What decides who may read a record (bot policies and app limits go by project, type and tags; owner-only and
 * rejected keep bots out): for every record both banks hold, as the earlier bank has it now. A restore brings back
 * text, not access: a record restricted since stays restricted. Tags keep their origins; exclusions come too.
 */
function reconcileRecordAccess(db: DB, prev: Database.Database): void {
  // The project with how it was set (by the owner, or as the source said), so the next collection applies a source's
  // project exactly as it would have on the earlier bank (records.ts applySourceProject).
  type Meta = { id: string; project: string | null; type: string; review_state: string; verified_at: string | null; project_owner_set: number; source_project: string | null; source_project_known: number };
  // With the review state, when it was confirmed (as-of freshness counts a confirmation from then: search.ts).
  const COLS = 'project, type, review_state, verified_at, project_owner_set, source_project, source_project_known';
  // Columns an older earlier bank lacks: read as NULL there, and the restored value is kept for them.
  const prevHas = new Set(columnsOf(prev, 'records'));
  const prevCols = COLS.split(', ')
    .map((c) => (prevHas.has(c) ? c : `NULL AS ${c}`))
    .join(', ');
  const optional = ['project_owner_set', 'source_project', 'source_project_known'].filter((c) => !prevHas.has(c)) as (keyof Meta)[];
  const tagsOf = (d: Database.Database | DB) => {
    const m = new Map<string, { tag: string; origin: string; created_at: string }[]>();
    for (const t of d.prepare('SELECT record_id, tag, origin, created_at FROM record_tags ORDER BY record_id, tag').all() as { record_id: string; tag: string; origin: string; created_at: string }[]) {
      const list = m.get(t.record_id) ?? [];
      list.push(t);
      m.set(t.record_id, list);
    }
    return m;
  };
  const exclusionsOf = (d: Database.Database | DB) => {
    const m = new Map<string, string[]>();
    if (!columnsOf(d, 'record_tag_exclusions').length) return m;
    for (const t of d.prepare('SELECT record_id, tag FROM record_tag_exclusions ORDER BY record_id, tag').all() as { record_id: string; tag: string }[]) m.set(t.record_id, [...(m.get(t.record_id) ?? []), t.tag]);
    return m;
  };
  const prevTags = tagsOf(prev);
  const hereTags = tagsOf(db);
  // An earlier bank without exclusions (older): the restored ones stay.
  const prevEx = columnsOf(prev, 'record_tag_exclusions').length ? exclusionsOf(prev) : null;
  const hereEx = exclusionsOf(db);
  const key = (l: { tag: string; origin: string }[] | undefined) => (l ?? []).map((t) => `${t.tag}\u001f${t.origin}`).join('\u001e');
  const here = db.prepare(`SELECT ${COLS} FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')`);
  for (const p of prev.prepare(`SELECT id, ${prevCols} FROM records WHERE lifecycle_state NOT IN ('deleted', 'deletion_pending')`).all() as Meta[]) {
    const h = here.get(p.id) as Omit<Meta, 'id'> | undefined;
    if (!h) continue;
    for (const c of optional) (p as Record<string, unknown>)[c] = (h as Record<string, unknown>)[c];
    let changed = false;
    if (h.project !== p.project || h.type !== p.type || h.review_state !== p.review_state) changed = true;
    if (changed || h.verified_at !== p.verified_at || h.project_owner_set !== p.project_owner_set || h.source_project !== p.source_project || h.source_project_known !== p.source_project_known) {
      db.prepare('UPDATE records SET project = ?, type = ?, review_state = ?, verified_at = ?, project_owner_set = ?, source_project = ?, source_project_known = ? WHERE id = ?').run(
        p.project,
        p.type,
        p.review_state,
        p.verified_at,
        p.project_owner_set,
        p.source_project,
        p.source_project_known,
        p.id,
      );
    }
    if (key(prevTags.get(p.id)) !== key(hereTags.get(p.id))) {
      db.prepare('DELETE FROM record_tags WHERE record_id = ?').run(p.id);
      for (const t of prevTags.get(p.id) ?? []) db.prepare('INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, ?, ?)').run(p.id, t.tag, t.origin, t.created_at);
      changed = true;
    }
    if (prevEx && (prevEx.get(p.id) ?? []).join('\u001e') !== (hereEx.get(p.id) ?? []).join('\u001e')) {
      db.prepare('DELETE FROM record_tag_exclusions WHERE record_id = ?').run(p.id);
      for (const tag of prevEx.get(p.id) ?? []) db.prepare('INSERT INTO record_tag_exclusions (record_id, tag, created_at) VALUES (?, ?, ?)').run(p.id, tag, nowIso());
    }
    if (changed) indexRecord(db, p.id);
  }
}

/**
 * When records were released from lineage holds (records.ts lineage_releases): a citation turning up later is held if
 * what cites it began before a release (holdOlderCitations), so a restore keeps every release the earlier bank knew of as
 * well as the restored bank's own. An earlier bank that can't be read (or predates them): every collected record counts
 * as released now, as migration 133 did when nothing was known.
 */
function reconcileReleases(db: DB, prev: Database.Database | null): void {
  if (prev && columnsOf(prev, 'lineage_releases').length) {
    const have = db.prepare('SELECT 1 FROM lineage_releases WHERE record_id = ? AND released_at = ?');
    const add = db.prepare('INSERT INTO lineage_releases (record_id, released_at) VALUES (?, ?)');
    for (const r of prev.prepare('SELECT record_id, released_at FROM lineage_releases').all() as { record_id: string; released_at: string }[]) {
      if (!have.get(r.record_id, r.released_at)) add.run(r.record_id, r.released_at);
    }
    return;
  }
  db.prepare("INSERT INTO lineage_releases (record_id, released_at) SELECT id, ? FROM records WHERE kind = 'source' AND source <> 'manual'").run(nowIso());
}

/**
 * What a record depends on bounds who may read it (agents.ts withLineage reads cites and derived_from edges; holds are
 * lineage_pending): for every record both banks hold, the earlier bank's dependencies and holds are kept, add-only. A
 * dependency on a record the restored bank lacks becomes an unresolved reason (the record stays out of every app's reach
 * until that record is there), never dropped.
 */
function reconcileLineage(db: DB, prev: Database.Database): void {
  const here = db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')");
  const exists = db.prepare('SELECT 1 FROM records WHERE id = ?');
  const has = db.prepare('SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = ?');
  const edge = db.prepare('INSERT INTO edges (id, src_id, dst_id, rel, created_at, origin, principal_id) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const hold = db.prepare('INSERT OR IGNORE INTO lineage_pending (record_id, reason, sha256, since) VALUES (?, ?, ?, ?)');
  const tag = db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, 'lineage-incomplete', 'rule', ?) ON CONFLICT (record_id, tag) DO UPDATE SET origin = 'rule'");
  const now = nowIso();
  // Who asserted each, as the earlier bank had it (one from before provenance: a result's inputs are TensorBank's own, a
  // citation the text's).
  const prevEdges = new Set(columnsOf(prev, 'edges'));
  const provenance = prevEdges.has('origin') ? 'origin, principal_id' : "CASE rel WHEN 'derived_from' THEN 'system' ELSE 'source' END AS origin, NULL AS principal_id";
  for (const e of prev.prepare(`SELECT src_id, dst_id, rel, created_at, ${provenance} FROM edges WHERE rel IN ('cites', 'derived_from') AND src_id <> dst_id`).all() as {
    src_id: string;
    dst_id: string;
    rel: string;
    created_at: string;
    origin: string;
    principal_id: string | null;
  }[]) {
    if (!here.get(e.src_id)) continue;
    if (exists.get(e.dst_id)) {
      if (!has.get(e.src_id, e.dst_id, e.rel)) edge.run(newId('edg'), e.src_id, e.dst_id, e.rel, e.created_at, EDGE_ORIGINS.includes(e.origin as EdgeOrigin) ? e.origin : 'source', e.principal_id);
    } else (hold.run(e.src_id, 'unresolved', e.dst_id, now), tag.run(e.src_id, now));
  }
  // People's notes and commitments carry their own restrictions (what they cite, private, held, the names a note may use):
  // for every entity and commitment both banks hold, the earlier bank's are joined to the restored ones, never dropped.
  const union = (a: string | null, b: string | null) => JSON.stringify([...new Set([...(JSON.parse(a || '[]') as string[]), ...(JSON.parse(b || '[]') as string[])])]);
  const prevEnt = new Set(columnsOf(prev, 'entities'));
  if (prevEnt.has('note_cites')) {
    const cols = ['note_cites', 'note_names', 'note_private', 'note_held'].map((c) => (prevEnt.has(c) ? c : `NULL AS ${c}`)).join(', ');
    const cur = db.prepare('SELECT note_cites, note_names, note_private, note_held FROM entities WHERE id = ?');
    for (const p of prev.prepare(`SELECT id, ${cols} FROM entities`).all() as { id: string; note_cites: string | null; note_names: string | null; note_private: number | null; note_held: number | null }[]) {
      const h = cur.get(p.id) as { note_cites: string | null; note_names: string | null; note_private: number; note_held: number } | undefined;
      if (!h) continue;
      db.prepare('UPDATE entities SET note_cites = ?, note_names = ?, note_private = MAX(note_private, ?), note_held = MAX(note_held, ?) WHERE id = ?').run(
        union(h.note_cites, p.note_cites),
        union(h.note_names, p.note_names),
        p.note_private ?? 0,
        p.note_held ?? 0,
        p.id,
      );
    }
  }
  // A restored entity with a note that the earlier bank doesn't hold by id (a backup from before migration 110 gets new
  // random ids when migrated; or one the earlier bank merged or lost) can't be matched to restrictions added since: its
  // note is held (shown to the owner only) until the owner reviews it, rather than served on what the backup knew.
  if (columnsOf(prev, 'entities').length) {
    const known = new Set((prev.prepare('SELECT id FROM entities').all() as { id: string }[]).map((r) => r.id));
    for (const { id } of db.prepare('SELECT id FROM entities WHERE note IS NOT NULL AND note_held = 0').all() as { id: string }[]) {
      if (!known.has(id)) db.prepare('UPDATE entities SET note_held = 1 WHERE id = ?').run(id);
    }
  }
  const prevCmt = new Set(columnsOf(prev, 'commitments'));
  if (prevCmt.has('cites')) {
    const cols = ['cites', 'private', 'held', 'result_record_id'].map((c) => (prevCmt.has(c) ? c : `NULL AS ${c}`)).join(', ');
    const cur = db.prepare('SELECT cites, result_record_id FROM commitments WHERE id = ?');
    for (const p of prev.prepare(`SELECT id, ${cols} FROM commitments`).all() as { id: string; cites: string | null; private: number | null; held: number | null; result_record_id: string | null }[]) {
      const h = cur.get(p.id) as { cites: string | null; result_record_id: string | null } | undefined;
      if (!h) continue;
      // The reading it was from in the earlier bank (a reread since moved it) stays a dependency too, present here or
      // not: a restriction on it still bounds the item (missing, it keeps the item from every connection).
      const carried = p.result_record_id && p.result_record_id !== h.result_record_id ? JSON.stringify([p.result_record_id]) : '[]';
      db.prepare('UPDATE commitments SET cites = ?, private = MAX(private, ?), held = MAX(held, ?) WHERE id = ?').run(union(union(h.cites, p.cites), carried), p.private ?? 0, p.held ?? 0, p.id);
    }
  }
  if (!columnsOf(prev, 'lineage_pending').length) return;
  for (const p of prev.prepare('SELECT record_id, reason, sha256, since FROM lineage_pending').all() as { record_id: string; reason: string; sha256: string; since: string }[]) {
    if (here.get(p.record_id)) (hold.run(p.record_id, p.reason, p.sha256, p.since), tag.run(p.record_id, now));
  }
}

/** Whether the earlier bank passes SQLite's own check (a reconciliation that failed reading it falls back if not). */
function earlierBankHealthy(prev: Database.Database): boolean {
  try {
    const r = prev.pragma('quick_check') as { quick_check: string }[];
    return r.length === 1 && r[0]!.quick_check === 'ok';
  } catch {
    return false;
  }
}

/**
 * Once the restored database is open, before anything is served: it starts paused (no collection, no AI work) until
 * the owner has checked it; credentials and access rules come from the earlier bank; deletions are made again. All in
 * one transaction, then the journal goes. If this fails, it throws and the service doesn't start: the next start
 * runs it again (it is safe to repeat).
 */
export function finishRestore(db: DB, config: Pick<Config, 'dataDir' | 'dbFile'>, journal: RestoreJournal): RestoreReport {
  let prev: Database.Database | null = null;
  try {
    prev = new Database(path.join(journal.before, path.basename(config.dbFile)), { readonly: true, fileMustExist: true });
    prev.prepare('SELECT 1 FROM records LIMIT 1').get();
  } catch {
    prev?.close();
    prev = null; // the earlier bank is damaged (perhaps why it is being restored): the safe fallbacks below
  }
  // With a readable earlier bank, unless reading it fails part-way (a damaged page in a table the probe didn't
  // touch): then the transaction is rolled back and, if the earlier bank doesn't pass its own check, done again with
  // the fallbacks (as if it couldn't be opened). A failure that isn't the earlier bank's is thrown as it is.
  const reconcile = (prev: Database.Database | null) =>
    db.transaction(() => {
      setSetting(db, SETTING_KEYS.pauseCollection, '1');
      setSetting(db, SETTING_KEYS.pauseAi, '1');
      // No hold on work survives a restore (work.ts WORK_LEASE). An item handed out when the backup was made may have been
      // done since, and paid for: a restore can't tell, so it is withdrawn, never handed out again (QC-a1-rc-38); what
      // asked for it asks again if it still matters. Every other pending item is free once AI work resumes.
      db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'restored', lease_by = NULL, lease_until = NULL, updated_at = ? WHERE status = 'pending' AND lease_by IS NOT NULL").run(nowIso());
      db.prepare('UPDATE work_items SET lease_by = NULL, lease_until = NULL WHERE lease_by IS NOT NULL').run();
      if (prev) {
        reconcileCredentials(db, prev);
        reconcileRecordAccess(db, prev);
        reconcileLineage(db, prev);
        reconcileGrants(db, prev); // after: it only adds restrictions (owner-only on calendars not shared now)
        reconcileVoice(db, prev);
        reconcileDocPresses(db, prev);
        reconcileLessons(db, prev);
      } else revokeAllCredentials(db);
      reconcileBriefs(db, prev); // after reconcileRecordAccess: today's review states
      reconcileJobs(db, prev);
      reconcileReleases(db, prev);
      const n = reconcileDeletions(db, prev, journal.deletions);
      const out: RestoreReport = { ...journal.report, deletions_reapplied: n };
      setSetting(db, 'restore.last', JSON.stringify({ ...out, credentials: prev ? 'carried over' : 'revoked' }));
      setSetting(db, 'restore.error', null);
      return out;
    }).immediate();
  // The reconciliation is on disk before the journal goes (synchronous FULL syncs the WAL at commit; then a
  // checkpoint into the database file): a power cut can't keep the journal's removal and lose the reconciliation,
  // which the next start would then not repeat.
  db.pragma('synchronous = FULL');
  try {
    let report: RestoreReport;
    try {
      report = reconcile(prev);
    } catch (err) {
      if (!prev || earlierBankHealthy(prev)) throw err;
      prev.close();
      prev = null;
      report = reconcile(null);
    }
    db.pragma('wal_checkpoint(FULL)');
    fs.writeFileSync(path.join(journal.before, 'restore.json'), JSON.stringify(report), { mode: 0o600 });
    fs.rmSync(journalFile(config), { force: true });
    syncDir(root(config));
    return report;
  } finally {
    db.pragma('synchronous = NORMAL');
    prev?.close();
  }
}

/**
 * restore:apply (cli.ts): with the service stopped, the prepared restore (restore:prepare) is put in place and
 * reconciled now, exactly as the service's next start would do it (main.ts), so a host restoring a lost bank is done
 * before anything serves. The caller holds the server lock. Throws when nothing is prepared or it could not be put in
 * place (the live bank put back); the report otherwise.
 */
export function applyRestoreNow(config: Pick<Config, 'dataDir' | 'dbFile' | 'artifactsDir' | 'backupsDir'>): RestoreReport {
  const applied = applyPendingRestore(config);
  if (!applied) throw new RestoreError('No restore is prepared (restore:prepare first).');
  if ('deferred' in applied) throw new RestoreError(applied.deferred);
  if ('error' in applied) throw new RestoreError(applied.error);
  try {
    const db = openDb(config.dbFile, { backupDir: config.backupsDir });
    try {
      return finishRestore(db, config, applied.journal);
    } finally {
      db.close();
    }
  } finally {
    applied.release();
  }
}

/** Earlier data kept aside by restores, with sizes (removable once the restored bank is checked). */
export function previousData(config: Pick<Config, 'dataDir'>): { dir: string; bytes: number }[] {
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root(config)).filter((d) => d.startsWith('before-'));
  } catch {
    return [];
  }
  const size = (p: string): number => {
    const st = fs.statSync(p);
    return st.isDirectory() ? fs.readdirSync(p).reduce((n, e) => n + size(path.join(p, e)), 0) : st.size;
  };
  return dirs.map((d) => ({ dir: d, bytes: size(path.join(root(config), d)) }));
}

export function removePreviousData(config: Pick<Config, 'dataDir'>, dir: string): boolean {
  if (!/^before-[0-9TZ]+$/.test(dir)) return false;
  const p = path.join(root(config), dir);
  if (!fs.existsSync(p)) return false;
  fs.rmSync(p, { recursive: true, force: true });
  return true;
}
