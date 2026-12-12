import fs from 'node:fs';
import path from 'node:path';
import type { DB } from './db/db.js';
import { newId, nowIso, sha256hex } from './util.js';

// Layer 1: originals exactly as received. Content-addressed, written once, never modified.

export interface ArtifactRow {
  sha256: string;
  size: number;
  mime: string;
  filename: string | null;
  storage: string;
  created_at: string;
}

export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

function relPath(sha: string): string {
  return path.join(sha.slice(0, 2), sha);
}

/**
 * Stores bytes (deduplicated by hash) and returns the artifact row. Safe to call repeatedly. The file check, write
 * and row are one immediate transaction: the database's write lock (held across processes) orders it with
 * purgeDeletedArtifacts, so a purge never unlinks a file between this finding it and publishing its row.
 */
export function storeArtifact(db: DB, dir: string, bytes: Buffer, meta: { mime: string; filename?: string | null }): ArtifactRow {
  if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error(`Original exceeds ${MAX_ARTIFACT_BYTES} bytes`);
  const sha = sha256hex(bytes);
  return db.transaction(() => storeLocked(db, dir, bytes, sha, meta)).immediate();
}

function storeLocked(db: DB, dir: string, bytes: Buffer, sha: string, meta: { mime: string; filename?: string | null }): ArtifactRow {
  const existing = getArtifact(db, sha);
  if (existing) return existing;
  const rel = placeFile(dir, bytes, sha).rel;
  registerArtifact(db, { sha256: sha, size: bytes.length, mime: meta.mime, filename: meta.filename ?? null, storage: rel, created_at: nowIso() });
  return getArtifact(db, sha)!;
}

/** Writes an original's file where its hash puts it, unless it is there; `created` if this call wrote it. */
function placeFile(dir: string, bytes: Buffer, sha: string): { rel: string; created: boolean } {
  const rel = relPath(sha);
  const file = path.join(dir, rel);
  let published = false;
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o750 });
    const tmp = path.join(path.dirname(file), `.${newId('tmp')}`);
    let fd: number | undefined;
    let owned = false;
    try {
      fd = fs.openSync(tmp, 'wx', 0o440); // exclusive: this call owns tmp from here
      owned = true;
      fs.writeFileSync(fd, bytes);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, file);
      published = true;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      // A failed write (disk full) or rename must not leave a partial file behind; only a file
      // this call created is removed.
      if (owned && !published) fs.rmSync(tmp, { force: true });
    }
  }
  return { rel, created: published };
}

function registerArtifact(db: DB, row: ArtifactRow): void {
  db.prepare('INSERT OR IGNORE INTO artifacts (sha256, size, mime, filename, storage, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    row.sha256,
    row.size,
    row.mime,
    row.filename,
    row.storage,
    row.created_at,
  );
}

/**
 * An original's file written ahead of the transaction that will name it (packages.ts: a package's originals, before
 * the one transaction that imports everything, QC400-17). Nothing in the database yet: `commitStaged`, inside that
 * transaction, registers it; `discardStaged` removes the file again if the transaction fails (only if this call wrote it).
 */
export interface StagedArtifact {
  row: ArtifactRow;
  created: boolean;
}

export function stageArtifact(dir: string, bytes: Buffer, meta: { mime: string; filename?: string | null; created_at?: string }): StagedArtifact {
  if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error(`Original exceeds ${MAX_ARTIFACT_BYTES} bytes`);
  const sha = sha256hex(bytes);
  const { rel, created } = placeFile(dir, bytes, sha);
  return { row: { sha256: sha, size: bytes.length, mime: meta.mime, filename: meta.filename ?? null, storage: rel, created_at: meta.created_at ?? nowIso() }, created };
}

/** Registers staged originals, in the caller's transaction: each file still there and no longer queued for deletion. */
export function commitStaged(db: DB, dir: string, staged: StagedArtifact[]): void {
  for (const s of staged) {
    // A deletion queued for this file (an original removed meanwhile with the same bytes) would unlink it after this
    // commits: taken off the queue, under the write lock purgeDeletedArtifacts takes too.
    db.prepare('DELETE FROM artifact_deletions WHERE storage = ?').run(s.row.storage);
    if (!fs.existsSync(path.join(dir, s.row.storage))) throw new Error('An original was removed while the package was being imported: import it again.');
    registerArtifact(db, s.row);
  }
}

/** Removes the files staging wrote, after the transaction that would have named them failed (none another row names). */
export function discardStaged(db: DB, dir: string, staged: StagedArtifact[]): void {
  // Under the write lock storeArtifact takes (QC401-6): another writer can't register the file between the check and
  // the unlink.
  db.transaction(() => {
    for (const s of staged) {
      if (!s.created || getArtifact(db, s.row.sha256)) continue;
      fs.rmSync(path.join(dir, s.row.storage), { force: true });
    }
  }).immediate();
}

/**
 * Deletes original files queued in artifact_deletions (see maintenance.ts). A queued file is kept
 * if an artifact row uses it again (the same content stored anew). Returns the files still queued
 * (an unlink failed): backups exclude them. Callers hold the backup lock.
 */
export function purgeDeletedArtifacts(db: DB, dir: string): string[] {
  const left: string[] = [];
  for (const { storage } of db.prepare('SELECT storage FROM artifact_deletions').all() as { storage: string }[]) {
    // Checked and unlinked under the write lock storeArtifact takes too (another process may be storing it again).
    const kept = db
      .transaction(() => {
        if (!db.prepare('SELECT 1 FROM artifact_deletions WHERE storage = ?').get(storage)) return true;
        if (!db.prepare('SELECT 1 FROM artifacts WHERE storage = ?').get(storage)) {
          try {
            fs.rmSync(path.join(dir, storage), { force: true });
          } catch {
            return false;
          }
        }
        db.prepare('DELETE FROM artifact_deletions WHERE storage = ?').run(storage);
        return true;
      })
      .immediate();
    if (!kept) left.push(storage);
  }
  return left;
}

/**
 * An original stored for a record that then wasn't created: its row goes and its file is queued for deletion, unless
 * a record or revision uses it (the same content was already in the bank).
 */
export function dropUnusedArtifact(db: DB, sha: string): void {
  // Immediate: the write lock is held from the reference check on (another process can't commit a reference between).
  db.transaction(() => {
    if (db.prepare('SELECT 1 FROM records WHERE original_sha256 = ? UNION ALL SELECT 1 FROM revisions WHERE original_sha256 = ? LIMIT 1').get(sha, sha)) return;
    const a = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(sha) as { storage: string } | undefined;
    // No row: its transaction rolled back after the file was written; the file is queued all the same.
    if (a) db.prepare('DELETE FROM artifacts WHERE sha256 = ?').run(sha);
    db.prepare('INSERT OR IGNORE INTO artifact_deletions (storage, created_at) VALUES (?, ?)').run(a?.storage ?? relPath(sha), nowIso());
  }).immediate();
}

/**
 * Originals no record or revision uses, stored more than a day ago (left by an interrupted import, a cleanup that
 * failed, or older versions): queued for deletion like a purge's. With the originals folder, also files there older
 * than a day with no row at all (a transaction rolled back, or a crash, after the file was written; an interrupted
 * write's temporary file). Returns how many were queued.
 */
export function sweepUnusedArtifacts(db: DB, dir?: string, nowMs = Date.now()): number {
  const before = new Date(nowMs - 24 * 3600_000).toISOString();
  // Candidates are counted only once known to have no row, so files in use never crowd out the orphans after them.
  const hasRow = db.prepare('SELECT 1 FROM artifacts WHERE storage = ?');
  const orphans = dir ? orphanFiles(dir, nowMs - 24 * 3600_000, (storage) => !!hasRow.get(storage)) : [];
  return db
    .transaction(() => {
      const unused = db
        .prepare(
          `SELECT a.sha256, a.storage FROM artifacts a WHERE a.created_at < ?
             AND NOT EXISTS (SELECT 1 FROM records r WHERE r.original_sha256 = a.sha256)
             AND NOT EXISTS (SELECT 1 FROM revisions v WHERE v.original_sha256 = a.sha256) LIMIT 500`,
        )
        .all(before) as { sha256: string; storage: string }[];
      for (const a of unused) {
        db.prepare('DELETE FROM artifacts WHERE sha256 = ?').run(a.sha256);
        db.prepare('INSERT OR IGNORE INTO artifact_deletions (storage, created_at) VALUES (?, ?)').run(a.storage, nowIso());
      }
      // Rechecked under the write lock: a file whose row appeared since (stored again meanwhile) stays.
      let files = 0;
      for (const storage of orphans) {
        if (db.prepare('SELECT 1 FROM artifacts WHERE storage = ?').get(storage)) continue;
        db.prepare('INSERT OR IGNORE INTO artifact_deletions (storage, created_at) VALUES (?, ?)').run(storage, nowIso());
        files++;
      }
      return unused.length + files;
    })
    .immediate();
}

/** Files in the originals folder (`ab/<sha>`, or a `.tmp` one) older than `beforeMs` with no row, at most 2000 a pass. */
function orphanFiles(dir: string, beforeMs: number, known: (storage: string) => boolean): string[] {
  const out: string[] = [];
  let shards: string[] = [];
  try {
    shards = fs.readdirSync(dir).filter((d) => /^[0-9a-f]{2}$/.test(d));
  } catch {
    return out;
  }
  for (const s of shards) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(dir, s));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!(new RegExp(`^${s}[0-9a-f]{62}$`).test(n) || n.startsWith('.tmp'))) continue;
      try {
        if (fs.statSync(path.join(dir, s, n)).mtimeMs >= beforeMs) continue;
      } catch {
        continue;
      }
      const storage = path.join(s, n);
      if (known(storage)) continue;
      out.push(storage);
      if (out.length >= 2000) return out;
    }
  }
  return out;
}

export function getArtifact(db: DB, sha: string): ArtifactRow | undefined {
  return db.prepare('SELECT * FROM artifacts WHERE sha256 = ?').get(sha) as ArtifactRow | undefined;
}

/** Reads an original back and checks it still matches its hash. */
export function readArtifact(dir: string, a: ArtifactRow): Buffer {
  const bytes = fs.readFileSync(path.join(dir, a.storage));
  if (sha256hex(bytes) !== a.sha256) throw new Error(`Artifact ${a.sha256} failed its integrity check`);
  return bytes;
}
