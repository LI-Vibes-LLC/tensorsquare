import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';

// Artifacts (ArtifactVersion): what work produces. Every version is immutable: its bytes are stored
// once, by their SHA-256, in the instance's artifacts directory, and a version row (author, parent, media type, size,
// hash) is never updated. A changed artifact is a new version; a result names the exact versions it submits.

export const MAX_ARTIFACT_BYTES = 700 * 1024;

export const MEDIA_TYPES = ['text/plain', 'text/markdown', 'text/csv', 'text/html', 'application/json', 'image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

export const isText = (m: string) => m.startsWith('text/') || m === 'application/json';

export interface ArtifactVersion {
  id: string;
  artifact_id: string;
  seq: number;
  parent_id: string | null;
  media_type: MediaType;
  sha256: string;
  size: number;
  author_id: string;
  note: string | null;
  proposed: number;
  created_at: string;
}

export interface ArtifactRef {
  artifact_id: string;
  version_id: string;
  sha256: string;
}

function dir(sq: Square): string {
  return path.join(sq.config.dataDir, 'artifacts');
}

function fileOf(sq: Square, sha: string): string {
  return path.join(dir(sq), sha.slice(0, 2), sha);
}

/** Stores bytes once (write-once, by hash). */
function store(sq: Square, bytes: Buffer): string {
  const sha = createHash('sha256').update(bytes).digest('hex');
  const f = fileOf(sq, sha);
  if (!fs.existsSync(f)) {
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    // Durable before anything names it (QC19-10): the bytes flushed, then renamed into place, then the directory
    // entry flushed. A version row is committed only after this returns.
    const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o400);
      try {
        // Every byte, or a failure (QC23-3): a short write is never published.
        for (let off = 0; off < bytes.length; ) off += fs.writeSync(fd, bytes, off, bytes.length - off);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, f);
    } catch (e) {
      // Nothing half-written stays behind (QC24-8).
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    // The blob's directory, the artifacts directory and the data directory: any of them may have just been created (QC20-16).
    for (const d of [path.dirname(f), path.dirname(path.dirname(f)), sq.config.dataDir]) {
      const dfd = fs.openSync(d, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    }
  } else {
    // Already there: touched, so the sweep of unnamed files (an hour old) leaves it while a version naming it commits.
    const now = new Date();
    fs.utimesSync(f, now, now);
  }
  return sha;
}

/** The bytes of a version, checked against its hash (a changed file is never served as the version). */
export function versionBytes(sq: Square, v: ArtifactVersion): Buffer {
  const f = fileOf(sq, v.sha256);
  if (!fs.existsSync(f)) throw new SquareError('NOT_FOUND', 'Its bytes are missing.');
  const bytes = fs.readFileSync(f);
  if (createHash('sha256').update(bytes).digest('hex') !== v.sha256) throw new SquareError('CONFLICT', 'Its stored bytes no longer match their hash: not served.');
  return bytes;
}

export function decodeContent(raw: { text?: unknown; base64?: unknown }, media: string): Buffer {
  let bytes: Buffer;
  if (typeof raw.text === 'string') {
    if (!isText(media)) throw new SquareError('INVALID_REQUEST', 'Binary files are sent as base64.');
    bytes = Buffer.from(raw.text, 'utf8');
  } else if (typeof raw.base64 === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(raw.base64)) bytes = Buffer.from(raw.base64, 'base64');
  else throw new SquareError('INVALID_REQUEST', 'Give the content as text or base64.');
  if (bytes.length === 0) throw new SquareError('INVALID_REQUEST', 'An artifact needs content.');
  if (bytes.length > MAX_ARTIFACT_BYTES) throw new SquareError('PAYLOAD_TOO_LARGE', 'An artifact version is at most 700 KB.');
  // Text is UTF-8, exactly (QC20-15): bytes that aren't would be changed by every reading of them.
  if (isText(media)) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new SquareError('INVALID_REQUEST', 'Text files must be UTF-8.');
    }
  }
  // Credentials never become an artifact (they would be kept, shown and exported).
  if (isText(media) && findSecrets(bytes.toString('utf8')).length) throw new SquareError('INVALID_REQUEST', 'It contains a password, key or token. Remove it first.');
  return bytes;
}

export function getVersion(sq: Square, id: string): ArtifactVersion | null {
  if (typeof id !== 'string' || !/^arv_[0-9a-z]{26}$/.test(id)) return null;
  return (sq.db.prepare('SELECT * FROM artifact_versions WHERE id = ?').get(id) as ArtifactVersion | undefined) ?? null;
}

export function artifactOf(sq: Square, id: string): { id: string; work_id: string; name: string; created_by: string; created_at: string } | null {
  if (typeof id !== 'string' || !/^art_[0-9a-z]{26}$/.test(id)) return null;
  return (sq.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as { id: string; work_id: string; name: string; created_by: string; created_at: string } | undefined) ?? null;
}

/** The latest version that is part of the artifact (not a proposal waiting to be accepted). */
export function currentVersion(sq: Square, artifactId: string): ArtifactVersion | null {
  return (sq.db.prepare('SELECT * FROM artifact_versions WHERE artifact_id = ? AND proposed = 0 ORDER BY seq DESC LIMIT 1').get(artifactId) as ArtifactVersion | undefined) ?? null;
}

export function listArtifacts(sq: Square, workId: string, versionsEach?: number) {
  const arts = sq.db.prepare('SELECT * FROM artifacts WHERE work_id = ? ORDER BY created_at').all(workId) as { id: string; name: string; created_by: string; created_at: string }[];
  // The newest versions of each (all of them for an export), oldest first, always with the current one named and
  // included however many alternatives came after it (QC21-8).
  return arts.map((a) => {
    const versions = sq.db.prepare('SELECT * FROM (SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq').all(a.id, versionsEach ?? 1_000_000) as ArtifactVersion[];
    const cur = currentVersion(sq, a.id);
    if (cur && !versions.some((v) => v.id === cur.id)) versions.unshift(cur);
    const total = (sq.db.prepare('SELECT COUNT(*) AS n FROM artifact_versions WHERE artifact_id = ?').get(a.id) as { n: number }).n;
    return { ...a, current_version_id: cur?.id ?? null, versions_total: total, versions };
  });
}

/**
 * Adds a version (a new artifact, or a new version of one, naming the version it was made from: a stale parent is a
 * conflict, never a silent overwrite). `proposed` versions are suggested edits: kept, not current until accepted.
 */
export function putVersion(
  sq: Square,
  author: Principal,
  input: { workId: string; name?: string; artifactId?: string; parentId?: string | null; mediaType: MediaType; bytes: Buffer; note?: string | null; proposed?: boolean; alsoInTx?: (versionId: string) => void },
): ArtifactVersion {
  if (input.note && findSecrets(input.note).length) throw new SquareError('INVALID_REQUEST', 'The note contains a password, key or token.');
  if (input.name && findSecrets(input.name).length) throw new SquareError('INVALID_REQUEST', 'The name contains a password, key or token.');
  if (input.name && !/^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,99}$/.test(input.name)) throw new SquareError('INVALID_REQUEST', 'Name it (letters, digits, spaces, ".", "_", "-", up to 100).');
  if (input.artifactId) {
    const a = artifactOf(sq, input.artifactId);
    if (!a || a.work_id !== input.workId) throw new SquareError('NOT_FOUND', 'No such artifact.');
  }
  // Everything that can refuse it, before a byte is stored (QC23-6): a refused upload leaves nothing on disk.
  if (!input.artifactId) {
    if (!input.name) throw new SquareError('INVALID_REQUEST', 'Name it.');
    if (sq.db.prepare('SELECT 1 FROM artifacts WHERE work_id = ? AND name = ?').get(input.workId, input.name)) throw new SquareError('CONFLICT', 'There is already an artifact with that name: add a version to it (artifact_id) instead.');
  }
  // In history before it is visible (QC19-9), within the custody bound (QC21-1): if not, nothing is published.
  sq.assertMayExpand();
  const iso = new Date(sq.now()).toISOString();
  const sha = store(sq, input.bytes);
  const id = newId('artifactVersion');
  const newArtifact = input.artifactId ? null : newId('artifact');
  sq.log({ type: input.proposed ? 'artifact.proposed' : 'artifact.versioning', actor: author.id, chain: sq.chainFor(author), subject: input.artifactId ?? newArtifact, payload: { work: input.workId, version: id, sha256: sha, size: input.bytes.length, media_type: input.mediaType, parent: input.parentId ?? null } });
  let conflict = false;
  try {
    sq.db
      .transaction(() => {
        let artifactId = input.artifactId;
        if (!artifactId) {
          const have = sq.db.prepare('SELECT id FROM artifacts WHERE work_id = ? AND name = ?').get(input.workId, input.name ?? '') as { id: string } | undefined;
          if (have) throw new SquareError('CONFLICT', 'There is already an artifact with that name: add a version to it (artifact_id) instead.');
          if (!input.name) throw new SquareError('INVALID_REQUEST', 'Name it.');
          artifactId = newArtifact!;
          sq.db.prepare('INSERT INTO artifacts (id, work_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(artifactId, input.workId, input.name, author.id, iso);
        } else if (!input.proposed) {
          // A new version names the one it was made from. Made from one no longer current, it is kept as an alternative
          // (never current, readable and exportable) and the caller told (AC-05, QC19-14).
          const cur = currentVersion(sq, artifactId);
          conflict = (input.parentId ?? null) !== (cur?.id ?? null);
        }
        // Under the write lock the sweeper also takes (QC24-3): if the bytes were swept since they were stored, they are
        // stored again before anything names them.
        if (!fs.existsSync(fileOf(sq, sha))) store(sq, input.bytes);
        // M2-16: the bytes are here (on disk, before the version that names them commits): a restore's note that they were
        // left out of its export no longer applies, so a later loss of them is a missing file again.
        sq.db.prepare('DELETE FROM restore_absent_artifacts WHERE sha256 = ?').run(sha);
        const seq =((sq.db.prepare('SELECT MAX(seq) AS s FROM artifact_versions WHERE artifact_id = ?').get(artifactId) as { s: number | null }).s ?? 0) + 1;
        sq.db
          .prepare('INSERT INTO artifact_versions (id, artifact_id, seq, parent_id, media_type, sha256, size, author_id, note, proposed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, artifactId, seq, input.parentId ?? null, input.mediaType, sha, input.bytes.length, author.id, input.note ?? null, input.proposed ? 1 : conflict ? 2 : 0, iso);
        if (!input.proposed && !conflict) {
          // A new current version changes what the work is (AC-06, QC20-6): the item's revision moves on (a screen opened
          // before can't accept unseen), and reviews of results naming an earlier version of it stop counting.
          sq.db.prepare('UPDATE work_items SET rev = rev + 1, updated_at = ? WHERE id = ?').run(iso, input.workId);
          sq.db
            .prepare("UPDATE work_reviews SET superseded_at = ? WHERE work_id = ? AND superseded_at IS NULL AND result_id IN (SELECT id FROM work_results WHERE work_id = ? AND artifacts LIKE ? AND artifacts NOT LIKE ?)")
            .run(iso, input.workId, input.workId, `%"artifact_id":"${artifactId}"%`, `%"version_id":"${id}"%`);
          input.alsoInTx?.(id);
        }
      })
      .immediate();
  } catch (e) {
    sq.logAfterRestrictive({ type: 'artifact.version_aborted', actor: author.id, chain: sq.chainFor(author), subject: input.artifactId ?? newArtifact, payload: { version: id } });
    throw e;
  }
  if (conflict) {
    sq.log({ type: 'artifact.alternative', actor: author.id, chain: sq.chainFor(author), subject: input.artifactId!, payload: { version: id, parent: input.parentId ?? null } });
    throw new SquareError('CONFLICT', `That artifact changed since you read it. Yours is kept as an alternative (${id}), not current: read the current version and make yours from it, or propose your edit.`);
  }
  return getVersion(sq, id)!;
}

/** Reading a version's bytes is recorded per reader: a review must come from someone who looked. */
export function readVersion(sq: Square, reader: Principal, v: ArtifactVersion): Buffer {
  const bytes = versionBytes(sq, v);
  recordRead(sq, reader, v);
  return bytes;
}

/** That a reader was sent a version (a reviewer must read what it reviews). */
export function recordRead(sq: Square, reader: Principal, v: ArtifactVersion): void {
  sq.db.prepare('INSERT OR IGNORE INTO artifact_reads (version_id, principal_id, first_at) VALUES (?, ?, ?)').run(v.id, reader.id, new Date(sq.now()).toISOString());
}

export function hasRead(sq: Square, readerId: string, versionId: string): boolean {
  return sq.db.prepare('SELECT 1 FROM artifact_reads WHERE version_id = ? AND principal_id = ?').get(versionId, readerId) !== undefined;
}

/**
 * Worker: files no version names, an hour after they were stored (a commit that failed after its bytes were written,
 * QC23-6). An hour, so a version being added right now is never touched.
 */
export function sweepUnreferencedBlobs(sq: Square, maxPerPass = 500): number {
  const root = path.join(sq.config.dataDir, 'artifacts');
  if (!fs.existsSync(root)) return 0;
  const named = sq.db.prepare('SELECT 1 FROM artifact_versions WHERE sha256 = ? LIMIT 1');
  let n = 0;
  for (const d of fs.readdirSync(root)) {
    if (!/^[0-9a-f]{2}$/.test(d)) continue;
    for (const f of fs.readdirSync(path.join(root, d))) {
      if (n >= maxPerPass) return n;
      const full = path.join(root, d, f);
      const old = () => sq.now() - fs.statSync(full).mtimeMs >= 3_600_000;
      // A temporary file an hour old belongs to a write that died (QC24-8).
      if (/^[0-9a-f]{64}\.\d+\.\d+\.tmp$/.test(f)) {
        if (old()) {
          fs.rmSync(full, { force: true });
          n++;
        }
        continue;
      }
      if (!/^[0-9a-f]{64}$/.test(f) || !old() || named.get(f)) continue;
      // Checked again and removed under the database's write lock (QC24-3): a version naming it commits either
      // before (and is seen here) or after (and stores the bytes again itself).
      const removed = sq.db
        .transaction(() => {
          if (named.get(f)) return false;
          fs.rmSync(full, { force: true });
          return true;
        })
        .immediate();
      if (removed) n++;
    }
  }
  return n;
}
