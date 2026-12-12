import { readFilter } from './agents.js';
import { audit } from './audit.js';
import { sourceRule } from './sources.js';
import { getRoute, mayTake } from './routing.js';
import { aiPaused } from './settings.js';
import type { DB } from './db/db.js';
import { citedRecords } from './memory.js';
import { currentPrincipal, type Principal } from './principals.js';
import { addEdge, addRecordTag, insertRecord, normalizeTags, RecordError } from './records.js';
import { findSecrets } from './secrets.js';
import { newId, nowIso, sha256hex } from './util.js';
import { createWorkItem } from './work.js';

// Importing what ChatGPT remembers about the owner. The owner starts an import in the admin GUI
// (a memory-import work item), then asks ChatGPT to run it (playbooks/memory-import.md). Entries
// are saved as confirmed: the owner chose to trust them. That trust is tied to an import the owner
// started, so an ordinary chat (or text injected into one) can't write confirmed records: without
// a pending import, tensorbank_import_memories refuses.

export const IMPORT_TASK = 'memory-import';
export const IMPORT_SOURCE = 'chatgpt-memory';

export const IMPORT_LIMITS = {
  entriesPerCall: 25,
  perHour: 500,
  maxAgeMs: 7 * 24 * 3600_000,
  titleMax: 200,
  contentMax: 20_000,
  projectMax: 80,
  guidanceMax: 2000,
  modelMax: 100,
};

export interface ImportEntry {
  title: string;
  content_md: string;
  project?: string | null | undefined;
  type?: string | undefined;
  tags?: string[] | undefined;
  /** When it happened or was learned, if known (ISO date). */
  occurred_at?: string | undefined;
  /** Personal, financial, health, family, legal or security matters, or anything not for outreach. */
  sensitive?: boolean | undefined;
}

export function startImport(db: DB, opts: { project: string | null; guidance: string | null }): string {
  return createWorkItem(db, IMPORT_TASK, [], false, { project: opts.project, guidance: opts.guidance, started_at: nowIso() });
}

export interface ImportRow {
  work_id: string;
  status: 'pending' | 'done' | 'cancelled';
  project: string | null;
  guidance: string | null;
  saved: number;
  created_at: string;
  completed_at: string | null;
}

/** Cancels imports older than their 7 days, so they stop counting (and being handed out) as pending work. */
export function expireImports(db: DB): void {
  db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'expired', updated_at = ? WHERE task = ? AND status = 'pending' AND created_at < ?").run(
    nowIso(),
    IMPORT_TASK,
    new Date(Date.now() - IMPORT_LIMITS.maxAgeMs).toISOString(),
  );
}

export function listImports(db: DB): ImportRow[] {
  expireImports(db);
  return db
    .prepare(
      `SELECT w.id AS work_id, w.status, json_extract(w.params, '$.project') AS project, json_extract(w.params, '$.guidance') AS guidance, w.created_at, w.completed_at,
         (SELECT COUNT(*) FROM records r WHERE r.source = ? AND r.source_ref LIKE w.id || '/%' AND r.lifecycle_state <> 'deleted') AS saved
       FROM work_items w WHERE w.task = ? ORDER BY w.created_at DESC LIMIT 20`,
    )
    .all(IMPORT_SOURCE, IMPORT_TASK) as ImportRow[];
}

export function cancelImport(db: DB, workId: string): boolean {
  return db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'owner', updated_at = ? WHERE id = ? AND task = ? AND status = 'pending'").run(nowIso(), workId, IMPORT_TASK).changes > 0;
}

function normalizeType(t: string | undefined): string {
  const v = (t ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  // Checked as stored: the rewrite (ghp\_… to ghp-…) can make a credential.
  return v && !findSecrets(v).length ? v : 'fact';
}

export type ImportOutcome =
  | { status: 'refused'; error: string }
  | {
      status: 'ok';
      work_id: string;
      saved: { index: number; record_id: string }[];
      duplicates: { index: number; record_id: string }[];
      rejected: { index: number; errors: string[] }[];
      finished: boolean;
      total_saved: number;
    };

/** Saves a batch of remembered entries for a pending import, as confirmed records. */
/**
 * Saves a batch of ChatGPT memories into a pending import. All in one immediate transaction, with the
 * connection as it is now: one disabled or removed since its request was authenticated imports nothing,
 * and the import's state and limits are read in the same transaction as the inserts.
 */
export function importMemories(db: DB, principal: Principal, input: { work_id: string; entries: ImportEntry[]; model?: string | undefined; done?: boolean | undefined }): ImportOutcome {
  return db
    .transaction((): ImportOutcome => {
      const fresh = currentPrincipal(db, principal);
      const inactive = (p: Principal): boolean => p.status !== 'active' || !!p.removed_at || (!!p.ceiling && inactive(p.ceiling));
      if (inactive(fresh)) {
        audit(db, { actor: principal.id, action: 'memory.import', target: /^wrk_[0-9a-z]{26}$/.test(input.work_id) ? input.work_id : '(not a work id)', outcome: 'denied', detail: { error: 'connection disabled' } });
        return { status: 'refused', error: 'This connection is disabled.' };
      }
      return importLocked(db, fresh, input);
    })
    .immediate();
}

function importLocked(db: DB, principal: Principal, input: { work_id: string; entries: ImportEntry[]; model?: string | undefined; done?: boolean | undefined }): ImportOutcome {
  const workRef = /^wrk_[0-9a-z]{26}$/.test(input.work_id) ? input.work_id : '(not a work id)';
  const refuse = (error: string): ImportOutcome => {
    audit(db, { actor: principal.id, action: 'memory.import', target: workRef, outcome: 'denied', detail: { error } });
    return { status: 'refused', error };
  };
  if (principal.kind === 'agent') return refuse('Bots cannot import memories.');
  if (principal.kind !== 'chatgpt') return refuse('Memory imports are for ChatGPT, recalling what it knows of the owner.');
  // An import carries the owner's guidance and target project, which no record bounds: never for a connection the owner
  // limited (work.ts carriesOwnerContext keeps it from being offered one).
  const limited = (p: Principal): boolean => !!p.read_limits || (!!p.ceiling && limited(p.ceiling));
  if (limited(principal)) return refuse('This connection is limited by the owner, so it cannot take memory imports. Leave this import for an unlimited ChatGPT connection.');
  if (aiPaused(db)) return refuse('AI work is paused in TensorBank; try again once the owner resumes it.');
  if (sourceRule(db, IMPORT_SOURCE).mode !== 'collect') return refuse("ChatGPT memory imports are paused or turned off in TensorBank's Sources.");
  expireImports(db);
  const item = db.prepare('SELECT id, task, status, params, created_at FROM work_items WHERE id = ?').get(input.work_id) as
    | { id: string; task: string; status: string; params: string | null; created_at: string }
    | undefined;
  if (!item || item.task !== IMPORT_TASK) return refuse('There is no memory import with that work_id. The owner starts imports in TensorBank (Agents → Import from ChatGPT).');
  if (item.status !== 'pending') return refuse('This import is finished, was cancelled, or is more than 7 days old. Ask the owner to start a new one in TensorBank.');
  // Routed (Operations → Workers): only a worker the route gives it to now may save into it.
  if (!mayTake(getRoute(db, IMPORT_TASK), principal.id, item.created_at)) return refuse('This import is routed to another worker.');
  if (input.entries.length > IMPORT_LIMITS.entriesPerCall) return refuse(`At most ${IMPORT_LIMITS.entriesPerCall} entries per call; send the rest in further calls.`);
  const params = (item.params ? JSON.parse(item.params) : {}) as { project?: string | null };
  const since = new Date(Date.now() - 3600_000).toISOString();
  const recent = (db.prepare('SELECT COUNT(*) AS n FROM records WHERE source = ? AND origin_principal_id = ? AND created_at >= ?').get(IMPORT_SOURCE, principal.id, since) as { n: number }).n;
  if (recent + input.entries.length > IMPORT_LIMITS.perHour) {
    return refuse(`${recent} entries were imported in the last hour; the limit is ${IMPORT_LIMITS.perHour}. Continue in an hour with the remaining entries.`);
  }
  const model = input.model?.trim().slice(0, IMPORT_LIMITS.modelMax) || null;
  if (model && findSecrets(model).length) return refuse('The model name must not contain a credential.');

  const saved: { index: number; record_id: string }[] = [];
  const duplicates: { index: number; record_id: string }[] = [];
  const rejected: { index: number; errors: string[] }[] = [];
  db.transaction(() => {
    input.entries.forEach((e, index) => {
      const title = e.title.trim();
      const content = e.content_md.trim();
      const project = (e.project ?? params.project ?? null)?.trim() || null;
      const errors: string[] = [];
      if (!title || title.length > IMPORT_LIMITS.titleMax) errors.push(`title must be 1-${IMPORT_LIMITS.titleMax} characters.`);
      if (!content || content.length > IMPORT_LIMITS.contentMax) errors.push(`content_md must be 1-${IMPORT_LIMITS.contentMax} characters.`);
      if (project && project.length > IMPORT_LIMITS.projectMax) errors.push(`project must be at most ${IMPORT_LIMITS.projectMax} characters.`);
      // Reported without the value: a credential is never echoed back or logged.
      const secrets = findSecrets([title, content, project ?? '', e.type ?? '', ...(e.tags ?? []), e.occurred_at ?? ''].join('\n'));
      if (secrets.length) errors.push(`It appears to contain ${secrets.join(' and ')}. TensorBank does not store credentials; leave them out.`);
      // Cited records, as for saves (memory.ts citedRecords): an import quoting shared mail is as private as it.
      const cited = citedRecords(db, principal, title, content, errors);
      let tags: string[] = [];
      try {
        tags = normalizeTags([...(e.tags ?? []), IMPORT_SOURCE, ...(e.sensitive ? ['sensitive'] : [])]);
      } catch (err) {
        errors.push(err instanceof RecordError ? err.message : String(err));
      }
      if (errors.length) return void rejected.push({ index, errors });
      // Only a duplicate this connection may read counts (one it may not is as good as absent: its id
      // and existence aren't disclosed, and it isn't tagged).
      const rf = readFilter(currentPrincipal(db, principal));
      const dup = db
        .prepare(`SELECT r.id FROM records r WHERE r.source = ? AND r.title = ? AND r.body_sha256 = ? AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND ${rf.sql} LIMIT 1`)
        .get(IMPORT_SOURCE, title, sha256hex(content), ...rf.args) as { id: string } | undefined;
      if (dup) {
        // A duplicate sent as sensitive is a restriction the existing record must get too (only
        // ever added here: tags that widen access are not changed by a duplicate).
        if (e.sensitive) {
          try {
            addRecordTag(db, dup.id, 'sensitive', 'ai');
          } catch (err) {
            // Its own entry's problem (the tag limit): that entry is rejected, the others stand.
            if (!(err instanceof RecordError)) throw err;
            return void rejected.push({ index, errors: [err.message] });
          }
        }
        return void duplicates.push({ index, record_id: dup.id });
      }
      try {
        const id = db.transaction(() => {
          const id = insertRecord(db, {
            kind: 'source',
            type: normalizeType(e.type),
            title,
            project,
            source: IMPORT_SOURCE,
            sourceRef: `${item.id}/${newId('imp')}`,
            bodyMd: content,
            originKind: 'ai',
            originPrincipalId: principal.id,
            actor: principal.id,
            reviewState: 'confirmed',
            tags,
            tagOrigin: 'ai',
            sourceCreatedAt: e.occurred_at?.trim() || null,
            note: `Imported from ChatGPT's memory by ${principal.name}${model ? ` (${model})` : ''}`,
          });
          for (const r of cited) addEdge(db, id, r, 'cites', { origin: 'source' });
          return id;
        })();
        saved.push({ index, record_id: id });
      } catch (err) {
        if (!(err instanceof RecordError)) throw err;
        rejected.push({ index, errors: [err.message] });
      }
    });
    // A final batch with rejected entries leaves the import open, so they can be fixed and sent again
    // (a call with done and no entries finishes it).
    if (input.done && rejected.length === 0) db.prepare("UPDATE work_items SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), item.id);
  })();
  const finished = !!input.done && rejected.length === 0;
  // Of the import's records, those this connection may read (another connection's, outside its limits, aren't counted).
  const tf = readFilter(currentPrincipal(db, principal));
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.source = ? AND r.source_ref LIKE ? || '/%' AND r.lifecycle_state NOT IN ('deleted', 'deletion_pending') AND ${tf.sql}`).get(IMPORT_SOURCE, item.id, ...tf.args) as { n: number }
  ).n;
  audit(db, {
    actor: principal.id,
    action: 'memory.import',
    target: item.id,
    outcome: 'ok',
    detail: { saved: saved.length, duplicates: duplicates.length, rejected: rejected.length, finished, model },
  });
  return { status: 'ok', work_id: item.id, saved, duplicates, rejected, finished, total_saved: total };
}
