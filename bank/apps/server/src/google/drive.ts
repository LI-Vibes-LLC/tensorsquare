import { storeArtifact } from '../artifacts.js';
import type { Config } from '../config.js';
import type { DB } from '../db/db.js';
import { applySourceProjectTo, canonicalProject, ingestSourceItem, syncCitations } from '../records.js';
import { admitItem, sourceRule } from '../sources.js';
import { collectionPaused } from '../settings.js';
import { isTombstone } from '../deletion.js';
import { findSecrets, redactSecrets } from '../secrets.js';
import { extractDocument, storable, UploadError } from '../uploads/extract.js';
import { keptOriginal } from '../uploads/index.js';
import { nowIso } from '../util.js';
import { GOOGLE, GoogleError, type GoogleApi } from './client.js';
import { logCollectionError } from '../diagnostics.js';

// Google Drive: the owner picks folders; everything under them that TensorBank can read becomes a
// record per file (source gdrive, type document), updated when the file changes in Drive. Google
// Docs are exported as Markdown, Sheets as CSV (first sheet), Slides as text; uploaded files go
// through the same converters as Import (PDF, Word, text, …).

export const DRIVE_SOURCE = 'gdrive';

export const DRIVE_LIMITS = {
  /** Files fetched per sync run; the rest wait for the next run. */
  filesPerRun: 100,
  /** Folders walked under one chosen folder. */
  foldersPerRoot: 500,
  /** Files listed under one chosen folder. */
  filesPerRoot: 5000,
  fileBytes: 50 << 20,
};

const FOLDER = 'application/vnd.google-apps.folder';

/** Google formats exported as text, and what they are exported to. */
const EXPORTS: Record<string, { mime: string; name: string }> = {
  'application/vnd.google-apps.document': { mime: 'text/markdown', name: '.md' },
  'application/vnd.google-apps.spreadsheet': { mime: 'text/csv', name: '.csv' },
  'application/vnd.google-apps.presentation': { mime: 'text/plain', name: '.txt' },
};

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime?: string;
  createdTime?: string;
  size?: string;
  webViewLink?: string;
}

export interface DriveFolderRow {
  folder_id: string;
  name: string;
  project: string | null;
  /** Which subfolders are collected: all of them, only those chosen, or all but those chosen. */
  subfolder_mode: 'all' | 'only' | 'except';
  /** The chosen subfolders (JSON: [{ id, name }]), anywhere under the folder. */
  subfolders: string;
  collect: number;
  files: number;
  synced_at: string | null;
  last_error: string | null;
}

/** A Drive file or folder name as stored and shown: credentials redacted in full, then cut. */
export function safeDriveName(name: string): string {
  return redactSecrets(redactSecrets(String(name ?? '')).text.slice(0, 200)).text.trim() || 'Untitled';
}

export function listFolders(db: DB): DriveFolderRow[] {
  return db.prepare('SELECT * FROM drive_folders ORDER BY name COLLATE NOCASE').all() as DriveFolderRow[];
}

/** Folders in the account whose name contains `q` (or the top-level ones), for the picker. */
export async function findFolders(api: GoogleApi, q: string): Promise<{ id: string; name: string }[]> {
  const term = q.trim().replace(/\\/g, '\\\\').replace(/'/g, "\\'").slice(0, 100);
  const query = term ? `mimeType='${FOLDER}' and trashed=false and name contains '${term}'` : `mimeType='${FOLDER}' and trashed=false and 'root' in parents`;
  const j = await api.json<{ files?: { id: string; name: string }[] }>(
    `${GOOGLE.drive}/files?${new URLSearchParams({ q: query, fields: 'files(id,name)', pageSize: '50', orderBy: 'name', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' })}`,
  );
  // Shown in the picker and saved as the folder's name: redacted in full first.
  return (j.files ?? []).map((f) => ({ id: f.id, name: safeDriveName(f.name) }));
}

export interface ChosenSubfolder {
  id: string;
  name: string;
}

export function saveFolder(
  db: DB,
  f: { folder_id: string; name: string; project: string | null; collect: boolean; subfolder_mode?: 'all' | 'only' | 'except' | undefined; subfolders?: ChosenSubfolder[] | undefined },
): void {
  if (findSecrets(f.folder_id).length) throw new GoogleError('That is not a Drive folder ID.', 400);
  if ((f.subfolders ?? []).some((s) => !/^[\w-]{5,200}$/.test(s.id) || findSecrets(s.id).length)) throw new GoogleError('That is not a Drive folder ID.', 400);
  db.prepare(
    `INSERT INTO drive_folders (folder_id, name, project, collect, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (folder_id) DO UPDATE SET name = excluded.name, project = excluded.project, collect = excluded.collect, updated_at = excluded.updated_at`,
  ).run(f.folder_id, safeDriveName(f.name), f.project, f.collect ? 1 : 0, nowIso());
  retryRuleSkipped(db, f.folder_id); // its project may now be one the rule takes
  // Subfolder choices only when given (adding or renaming a folder keeps them).
  if (f.subfolder_mode) {
    const chosen = (f.subfolders ?? []).slice(0, 200).map((s) => ({ id: s.id, name: safeDriveName(s.name) }));
    db.prepare('UPDATE drive_folders SET subfolder_mode = ?, subfolders = ? WHERE folder_id = ?').run(f.subfolder_mode, JSON.stringify(chosen), f.folder_id);
  }
}

/** A folder's subfolders (one level), for the subfolder picker. */
export async function subfoldersOf(api: GoogleApi, folderId: string): Promise<ChosenSubfolder[]> {
  const listing = await children(api, folderId);
  return listing.files.filter((f) => f.mimeType === FOLDER).map((f) => ({ id: f.id, name: safeDriveName(f.name) }));
}

export function removeFolder(db: DB, folderId: string): boolean {
  return db.prepare('DELETE FROM drive_folders WHERE folder_id = ?').run(folderId).changes > 0;
}

/** A folder's items, up to filesPerRoot (cut when there were more). */
async function children(api: GoogleApi, folderId: string): Promise<{ files: DriveFile[]; cut: boolean }> {
  const out: DriveFile[] = [];
  let token: string | undefined;
  do {
    const j = await api.json<{ files?: DriveFile[]; nextPageToken?: string }>(
      `${GOOGLE.drive}/files?${new URLSearchParams({
        q: `'${folderId.replace(/'/g, '')}' in parents and trashed=false`,
        fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,createdTime,size,webViewLink)',
        pageSize: '200',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        ...(token ? { pageToken: token } : {}),
      })}`,
    );
    out.push(...(j.files ?? []));
    token = j.nextPageToken;
  } while (token && out.length < DRIVE_LIMITS.filesPerRoot);
  return { files: out, cut: !!token };
}

/** The file's bytes as TensorBank reads them, and the name to read them by; null if it can't be read. */
async function content(api: GoogleApi, f: DriveFile): Promise<{ bytes: Buffer; name: string; mime: string } | { skip: string }> {
  const exp = EXPORTS[f.mimeType];
  if (exp) {
    const bytes = await api.bytes(`${GOOGLE.drive}/files/${encodeURIComponent(f.id)}/export?${new URLSearchParams({ mimeType: exp.mime })}`, DRIVE_LIMITS.fileBytes);
    return { bytes, name: `${f.name}${exp.name}`, mime: exp.mime };
  }
  if (f.mimeType.startsWith('application/vnd.google-apps.')) return { skip: 'a Google format TensorBank does not read' };
  if (Number(f.size ?? 0) > DRIVE_LIMITS.fileBytes) return { skip: 'larger than 50 MB' };
  const bytes = await api.bytes(`${GOOGLE.drive}/files/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`, DRIVE_LIMITS.fileBytes);
  return { bytes, name: f.name, mime: f.mimeType };
}

export interface DriveSyncResult {
  folders: number;
  fetched: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  failed: number;
  more: boolean;
}

/** A failed download waits this long before it is tried again (so it can't use every sync's budget). */
const RETRY_AFTER_MS = 6 * 3600_000;
const RETRY_PREFIX = 'retry after ';
/** A file Drive's rule (Sources) or its folder's project left out: read again once either changes. */
const RULE_PREFIX = 'left out by its rule: ';

/** Files the rule left out are read again on the next sync (the rule, or a folder's settings, changed). */
export function retryRuleSkipped(db: DB, folderId?: string): number {
  return db
    .prepare("UPDATE drive_files SET modified_time = '' WHERE substr(skipped, 1, length(?)) = ? AND (? IS NULL OR folder_id = ?)")
    .run(RULE_PREFIX, RULE_PREFIX, folderId ?? null, folderId ?? null).changes;
}
/** A file's checkpoint while it is being read: left in place only if reading it stops the service. */
const READING = 'stopped while being read (it may be too large or complex)';

/** One sync pass over the chosen folders, the least recently synced first. */
export async function syncDrive(db: DB, config: Pick<Config, 'artifactsDir'>, api: GoogleApi): Promise<DriveSyncResult> {
  const out: DriveSyncResult = { folders: 0, fetched: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0, more: false };
  const known = db.prepare('SELECT modified_time, record_id, skipped FROM drive_files WHERE file_id = ?');
  const remember = db.prepare(
    `INSERT INTO drive_files (file_id, folder_id, modified_time, record_id, skipped, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (file_id) DO UPDATE SET folder_id = excluded.folder_id, modified_time = excluded.modified_time, record_id = COALESCE(excluded.record_id, drive_files.record_id), skipped = excluded.skipped, updated_at = excluded.updated_at`,
  );
  // The folder as the owner has it set now: removed or turned off, Drive paused or turned off in Sources,
  // or its subfolder choice changed (sel: as the walk started) during the sync stops it; its current
  // project is the one applied.
  const folderNow = db.prepare('SELECT collect, project, subfolder_mode, subfolders FROM drive_folders WHERE folder_id = ?');
  const collecting = (id: string, sel?: string) => {
    const f = folderNow.get(id) as { collect: number; project: string | null; subfolder_mode: string; subfolders: string } | undefined;
    if (!f || f.collect !== 1 || sourceRule(db, DRIVE_SOURCE).mode !== 'collect' || collectionPaused(db)) return null;
    if (sel !== undefined && `${f.subfolder_mode}|${f.subfolders}` !== sel) return null;
    return f;
  };
  let budget = DRIVE_LIMITS.filesPerRun;
  const roots = listFolders(db)
    .filter((f) => f.collect === 1)
    .sort((a, b) => (a.synced_at ?? '').localeCompare(b.synced_at ?? ''));
  for (const root of roots) {
    // Once the budget is spent, the folders after this one wait, their sync time unchanged, so they
    // come first next time (the one that used the budget moves to the back).
    if (budget <= 0) {
      out.more = true;
      break;
    }
    out.folders++;
    let files = 0;
    let truncated = false;
    let cut = false;
    try {
      // Walk the folder tree (each folder once), oldest-changed files left for later runs if over budget.
      // Subfolders (Import → Google): all of them; only the chosen ones (each with everything under it; files
      // directly in the folder itself aren't taken); or all but the chosen ones (and what is under them).
      let chosen: string[] = [];
      try {
        chosen = (JSON.parse(root.subfolders || '[]') as ChosenSubfolder[]).map((s) => s.id);
      } catch {
        chosen = [];
      }
      // An empty 'only' list collects nothing (never everything).
      const only = root.subfolder_mode === 'only';
      const sel = `${root.subfolder_mode}|${root.subfolders}`;
      const skipped = new Set(root.subfolder_mode === 'except' ? chosen : []);
      const queue = only ? [...chosen] : [root.folder_id];
      const seenFolders = new Set([...queue, ...skipped]);
      let visited = 0;
      walk: while (queue.length) {
        if (visited >= DRIVE_LIMITS.foldersPerRoot) {
          truncated = true;
          break;
        }
        visited++;
        const id = queue.shift()!;
        const listing = await children(api, id);
        if (listing.cut) cut = true;
        for (const f of listing.files) {
          if (f.mimeType === FOLDER) {
            if (!seenFolders.has(f.id)) seenFolders.add(f.id), queue.push(f.id);
            continue;
          }
          files++;
          if (!collecting(root.folder_id, sel)) break walk; // the owner stopped collecting it, or changed its subfolders, meanwhile
          const prev = known.get(f.id) as { modified_time: string; record_id: string | null; skipped: string | null } | undefined;
          if (prev && f.modifiedTime && prev.modified_time === f.modifiedTime) {
            // Unchanged in Drive, but the folder's project may have changed: applied as a source's
            // project is (never over the owner's own choice).
            if (prev.record_id)
              db.transaction(() => {
                api.assertCurrent();
                const now_ = collecting(root.folder_id, sel);
                if (now_) applySourceProjectTo(db, prev.record_id!, now_.project);
              })();
            continue;
          }
          if (prev?.skipped?.startsWith(RETRY_PREFIX) && Date.parse(prev.skipped.slice(RETRY_PREFIX.length)) > Date.now()) continue;
          if (budget <= 0) {
            out.more = true;
            continue;
          }
          budget--;
          out.fetched++;
          let provisionalAt: string | null = null;
          try {
            const c = await content(api, f);
            if ('skip' in c) {
              out.skipped++;
              db.transaction(() => (api.assertCurrent(), remember.run(f.id, root.folder_id, f.modifiedTime ?? '', null, c.skip, nowIso())))();
              continue;
            }
            // Checkpointed as unreadable before reading: if reading it stops the service, it isn't
            // read again until it changes in Drive.
            provisionalAt = nowIso();
            db.transaction(() => (api.assertCurrent(), remember.run(f.id, root.folder_id, f.modifiedTime ?? '', null, READING, provisionalAt)))();
            const doc = await extractDocument(c.name, c.bytes);
            // Redacted before anything is cut to size; PDFs and Word files are kept as their text.
            const text = storable({ title: f.name.replace(/\.[a-z0-9]{1,5}$/i, '') || doc.title, body: doc.body });
            const kept = keptOriginal(c.bytes, doc, text.full, safeDriveName(c.name));
            const link = f.webViewLink && /^https:\/\/(docs|drive)\.google\.com\/[\w\-/?=&.%]+$/.test(f.webViewLink) ? `*[Open in Google Drive](${f.webViewLink})*\n\n` : '';
            // The original and the record are stored only if the sign-in the file came from is
            // still current (extraction awaited), with no await in between.
            const res = db.transaction(() => {
              api.assertCurrent();
              const now_ = collecting(root.folder_id, sel);
              if (!now_) return null; // removed, turned off or re-chosen while the file was read: not stored
              if (isTombstone(db, DRIVE_SOURCE, f.id)) {
                remember.run(f.id, root.folder_id, f.modifiedTime ?? '', null, 'deleted by the owner', nowIso());
                return 'skipped' as const;
              }
              // The rest of Drive's rule (Sources): its projects and smallest kept size.
              const admitted = admitItem(sourceRule(db, DRIVE_SOURCE), { project: canonicalProject(db, now_.project), chars: text.body.length });
              if (!admitted.ok) {
                remember.run(f.id, root.folder_id, f.modifiedTime ?? '', null, `${RULE_PREFIX}${admitted.reason}`, nowIso());
                return 'skipped' as const;
              }
              const art = storeArtifact(db, config.artifactsDir, kept.bytes, { mime: kept.mime, filename: kept.name });
              const res = ingestSourceItem(db, {
                source: DRIVE_SOURCE,
                sourceRef: f.id,
                type: 'document',
                title: text.title,
                bodyMd: link + text.body,
                project: now_.project,
                originalSha256: art.sha256,
                tags: ['gdrive', doc.format],
                sourceCreatedAt: f.createdTime ?? null,
                sourceModifiedAt: f.modifiedTime ?? null,
              });
              remember.run(f.id, root.folder_id, f.modifiedTime ?? '', res.recordId, null, nowIso());
              // What the whole file names as extracted, before redaction (ids aren't secrets) and beyond the kept part.
              syncCitations(db, res.recordId, f.name, doc.cites);
              return res;
            })();
            if (!res) {
              // Its provisional checkpoint is undone, so it is read if the folder is collected again.
              db.prepare("UPDATE drive_files SET modified_time = '' WHERE file_id = ? AND skipped = ? AND updated_at = ?").run(f.id, READING, provisionalAt);
              break walk;
            }
            if (res === 'skipped') out.skipped++;
            else if (res.status === 'created') out.created++;
            else if (res.status === 'unchanged') out.unchanged++;
            else out.updated++;
          } catch (err) {
            if ((err instanceof GoogleError && (err.status === 401 || err.status === 409)) || !api.current()) {
              // Stopped by the sync, not by the file: its provisional checkpoint is undone (only if
              // it is still this attempt's), so the file is read again next time.
              if (provisionalAt) db.prepare("UPDATE drive_files SET modified_time = '' WHERE file_id = ? AND skipped = ? AND updated_at = ?").run(f.id, READING, provisionalAt);
              throw err instanceof GoogleError ? err : new GoogleError('The Google sign-in changed during the sync; it will run again.', 409);
            }
            if (err instanceof UploadError) {
              out.skipped++;
              // The reason may quote the file's name: redacted in full before it is cut and stored.
              remember.run(f.id, root.folder_id, f.modifiedTime ?? '', null, redactSecrets(redactSecrets(err.message).text.slice(0, 200)).text, nowIso());
            } else {
              out.failed++;
              logCollectionError('drive', 'read file', err);
              // Tried again after a while, not on every sync.
              remember.run(f.id, root.folder_id, '', null, `${RETRY_PREFIX}${new Date(Date.now() + RETRY_AFTER_MS).toISOString()}`, nowIso());
            }
          }
        }
      }
      db.prepare('UPDATE drive_folders SET files = ?, synced_at = ?, last_error = ?, updated_at = ? WHERE folder_id = ?').run(
        files,
        nowIso(),
        truncated
          ? `More than ${DRIVE_LIMITS.foldersPerRoot} folders under this one: only the first ${DRIVE_LIMITS.foldersPerRoot} are collected. Add deeper folders separately.`
          : cut
            ? `A folder here has more than ${DRIVE_LIMITS.filesPerRoot} items: only the first ${DRIVE_LIMITS.filesPerRoot} are collected. Split it into subfolders to collect the rest.`
            : null,
        nowIso(),
        root.folder_id,
      );
    } catch (err) {
      const msg = err instanceof GoogleError ? err.message : 'Sync failed; see the server log.';
      if (!(err instanceof GoogleError)) logCollectionError('drive', 'sync folder', err);
      db.prepare('UPDATE drive_folders SET last_error = ?, synced_at = ?, updated_at = ? WHERE folder_id = ?').run(msg.slice(0, 300), nowIso(), nowIso(), root.folder_id);
      out.failed++; // a folder that couldn't be read counts as a failure (and raises the sync error)
      if (err instanceof GoogleError && (err.status === 401 || err.status === 409)) throw err;
    }
  }
  return out;
}
