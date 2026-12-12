import { purgeDeletedArtifacts, sweepUnusedArtifacts } from './artifacts.js';
import fs from 'node:fs';
import { audit } from './audit.js';
import { acquireBackupLock } from './backup.js';
import type { Config } from './config.js';
import type { DB } from './db/db.js';
import { forgetRecordMentions } from './people.js';
import { dropDeletedWords, indexRecord } from './search/indexer.js';
import { safeErrorText } from './secrets.js';
import { getSetting, setSetting, SETTING_KEYS } from './settings.js';
import { nowIso, sha256hex } from './util.js';

// Deleting records. Distinct from archiving (kept, out of the way) and from pausing a source (nothing
// new arrives). A deletion request takes effect at once: the record is deletion_pending, which every reader
// (search, apps, bots, exports) leaves out, and through lineage so is everything built on it (the records_deleted
// trigger marks it stale). Then the purge removes its content: text and title, every revision, tags, index entries,
// vectors, neighbours, people mentions and commitments drawn from it, and original files no other record keeps.
// What stays is a tombstone (no content) holding its source and source reference, so the next collection doesn't
// bring it back; allowReimport lets the source send it again. Backups keep earlier copies until they age out.

export const DELETION_LIMITS = { perRequest: 500, perPurge: 200, attempts: 5, retryAfterMs: 24 * 3600_000 };

export interface DeletionStatus {
  pending: number;
  done: number;
  failed: number;
  /** Every deletion, for paging through (recent is one page of them). */
  total: number;
  /** reimportable: deleted, collected from a source, and still holding its reference (Allow re-import applies). */
  recent: { record_id: string; source: string | null; requested_at: string; status: string; completed_at: string | null; reimportable: 0 | 1 }[];
}

/** Marks records for deletion (they leave every reader at once); returns how many were newly marked. */
export function requestDeletion(db: DB, ids: string[], ip?: string | null): number {
  if (ids.length > DELETION_LIMITS.perRequest) throw new RangeError(`At most ${DELETION_LIMITS.perRequest} records at a time.`);
  const now = nowIso();
  let marked = 0;
  db.transaction(() => {
    for (const id of new Set(ids)) {
      // Asked again for one already being deleted whose purge kept failing: tried afresh.
      db.prepare("UPDATE deletions SET status = 'pending', attempts = 0, error = NULL WHERE record_id = ? AND status = 'failed'").run(id);
      const changed = db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending', pinned = 0, updated_at = ? WHERE id = ? AND lifecycle_state NOT IN ('deleted', 'deletion_pending')").run(now, id).changes;
      if (!changed) continue;
      // What apps asked that quotes it is cleared at once, not only when it is purged: Access → What was provided shows
      // those words (QC386-1).
      scrubAuditQuotes(db, id, true);
      // Lessons resting on it that weren't adopted go at once (QC394-4): none can be adopted from an open lane meanwhile.
      db.prepare("DELETE FROM memory_proposals WHERE status <> 'adopted' AND EXISTS (SELECT 1 FROM proposal_deps d WHERE d.proposal_id = memory_proposals.id AND d.record_id = ?)").run(id);
      db.prepare("INSERT INTO deletions (record_id, requested_at, status) VALUES (?, ?, 'pending') ON CONFLICT (record_id) DO UPDATE SET requested_at = excluded.requested_at, status = 'pending', completed_at = NULL, error = NULL, attempts = 0").run(id, now);
      indexRecord(db, id);
      marked++;
    }
    // Its words leave the keyword index's own data at the request, not only its rows.
    if (marked) dropDeletedWords(db);
  })();
  if (marked) audit(db, { actor: 'owner', action: 'record.delete', outcome: 'ok', detail: { records: marked }, ip: ip ?? null });
  return marked;
}

/** Removes one pending record's content, leaving a tombstone. Inside the caller's transaction. */
/**
 * Work that was given the record, or names it, keeps no copy of what it said: a digest's title and project
 * (copied from the record), a briefing's commitments (text and names from the records they came from) and a bot
 * index request's catalog (titles of recent records and syntheses, project and tag names) and a worker's reason for
 * setting the item aside go;
 * identifiers and fingerprints (hashes) stay for provenance. Pending work is withdrawn as usual once it lost what it
 * needs (work.ts: nextWork, and the schedules' withdrawInvalidPending).
 */
function scrubWork(db: DB, id: string): void {
  const rows = db
    .prepare(
      `SELECT id, params FROM work_items
        WHERE EXISTS (SELECT 1 FROM json_each(work_items.input_record_ids) j WHERE j.value = ?) OR instr(COALESCE(params, ''), ?) > 0`,
    )
    .all(id, id) as { id: string; params: string | null }[];
  // A worker's reason for setting it aside (work.ts holdWork) may quote the record: it goes too, the hold stays.
  const save = db.prepare("UPDATE work_items SET params = ?, hold_reason = CASE WHEN hold_reason IS NULL THEN NULL ELSE 'Removed with a deleted record.' END, updated_at = ? WHERE id = ?");
  for (const w of rows) {
    let p: Record<string, unknown> = {};
    try {
      p = w.params ? (JSON.parse(w.params) as Record<string, unknown>) : {};
    } catch {
      p = {};
    }
    if (p.record_id === id) {
      if ('title' in p) p.title = 'Deleted record';
      if ('project' in p) p.project = null;
    }
    if (Array.isArray(p.commitments)) p.commitments = [];
    if ('catalog' in p) p.catalog = null;
    // A bot index update carries the previous index's text, which may quote it (botindex.ts updatePlan).
    if ('previous_index_md' in p) p.previous_index_md = null;
    save.run(w.params === null ? null : JSON.stringify(p), nowIso(), w.id);
  }
  // Old index requests with no list of the records behind their catalog (before migration 16) can't be matched to one:
  // their catalogs go whenever anything is purged (migration 95 cleared those already there).
  db.prepare(
    "UPDATE work_items SET params = json_set(params, '$.catalog', NULL) WHERE task = 'bot-index' AND params IS NOT NULL AND json_type(params, '$.deps') IS NOT 'array' AND json_type(params, '$.catalog') NOT IN ('null')",
  ).run();
}

const AUDIT_QUOTE_REMOVED = '[removed with a deleted record]';

/** A text's words as compared for quoting: lowercase, without the punctuation around them. */
function quoteWords(s: string): string[] {
  return (s.match(/\S+/g) ?? []).map((w) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(Boolean);
}

/**
 * Apps' searches and context tasks kept in the activity log (memory.search's query, memory.context's task) may quote
 * the record: those that do lose their text (the entry, its counts and its time stay) (QC350-7). A quote is three of
 * its words in a row as the record has them, one at least four letters long (so "how to the" quotes nothing). Only
 * entries made since the record existed. Before the record's text is cleared.
 */
function scrubAuditQuotes(db: DB, id: string, asksOnly = false): void {
  const rec = db.prepare('SELECT title, body_md, created_at FROM records WHERE id = ?').get(id) as { title: string; body_md: string; created_at: string } | undefined;
  if (!rec) return;
  // Every text it has had (its revisions too: a search may quote words an edit has since removed, QC351-2), each on its
  // own.
  const texts = [rec.title, rec.body_md, ...(db.prepare('SELECT title, body_md FROM revisions WHERE record_id = ?').all(id) as { title: string; body_md: string }[]).flatMap((r) => [r.title, r.body_md])];
  const runs = new Set<string>();
  for (const text of texts) {
    const words = quoteWords(text);
    for (let i = 0; i + 3 <= words.length; i++) {
      const run = words.slice(i, i + 3);
      if (run.some((w) => w.length >= 4)) runs.add(run.join(' '));
    }
  }
  if (!runs.size) return;
  const quotes = (text: string) => {
    const w = quoteWords(text);
    for (let i = 0; i + 3 <= w.length; i++) if (runs.has(w.slice(i, i + 3).join(' '))) return true;
    return false;
  };
  // Only when the audit log is scrubbed too (at purge): asking to delete clears the provided asks alone (CQ387-2).
  const rows = asksOnly
    ? []
    : db
    .prepare(
      `SELECT id, action, json_extract(detail, '$.query') AS query, json_extract(detail, '$.task') AS task FROM audit_log
        WHERE action IN ('memory.search', 'memory.context') AND at >= ? AND json_valid(detail)`,
    )
    .all(rec.created_at) as { id: number; action: string; query: string | null; task: string | null }[];
  const clear = db.prepare('UPDATE audit_log SET detail = json_set(detail, ?, ?) WHERE id = ?');
  for (const r of rows) {
    const [field, text] = r.action === 'memory.search' ? ['$.query', r.query] : ['$.task', r.task];
    if (typeof text === 'string' && text !== AUDIT_QUOTE_REMOVED && quotes(text)) clear.run(field, AUDIT_QUOTE_REMOVED, r.id);
  }
  // The same queries and tasks as kept with what was provided (provided.ts).
  const asks = db.prepare('SELECT id, ask FROM provided_calls WHERE at >= ? AND ask IS NOT NULL').all(rec.created_at) as { id: string; ask: string }[];
  const clearAsk = db.prepare('UPDATE provided_calls SET ask = ? WHERE id = ?');
  for (const a of asks) if (a.ask !== AUDIT_QUOTE_REMOVED && quotes(a.ask)) clearAsk.run(AUDIT_QUOTE_REMOVED, a.id);
  // A handoff's goal or open questions quoting it (handoffs.ts): the sender's words lose those, the handoff stays.
  const handoffs = db.prepare('SELECT id, goal, questions, project FROM handoffs WHERE created_at >= ?').all(rec.created_at) as { id: string; goal: string; questions: string; project: string | null }[];
  for (const h of handoffs) {
    const qs = JSON.parse(h.questions) as string[];
    const goal = quotes(h.goal) ? AUDIT_QUOTE_REMOVED : h.goal;
    const kept = qs.map((q) => (quotes(q) ? AUDIT_QUOTE_REMOVED : q));
    // Its project too: the sender's words as well (QC388-6).
    const project = h.project && quotes(h.project) ? null : h.project;
    if (goal !== h.goal || project !== h.project || kept.some((q, i) => q !== qs[i])) db.prepare('UPDATE handoffs SET goal = ?, questions = ?, project = ? WHERE id = ?').run(goal, JSON.stringify(kept), project, h.id);
  }
  // A Librarian topic (a bot's words) quoting it: those words go, and the brief written for it too (its title or text
  // may repeat the topic: QC408-7); one waiting is withdrawn.
  const asked = db.prepare('SELECT id, topic, project FROM librarian_requests WHERE created_at >= ?').all(rec.created_at) as { id: string; topic: string; project: string | null }[];
  for (const l of asked) {
    const topic = quotes(l.topic) ? AUDIT_QUOTE_REMOVED : l.topic;
    const project = l.project && quotes(l.project) ? null : l.project;
    if (topic === l.topic && project === l.project) continue;
    db.prepare(
      "UPDATE librarian_requests SET topic = ?, topic_key = ?, project = ?, title = NULL, body_md = NULL, model_reported = NULL, status = CASE WHEN status IN ('pending', 'ready') THEN 'withdrawn' ELSE status END WHERE id = ?",
    ).run(topic, sha256hex(`scrubbed\u001f${l.id}`), project, l.id);
  }
  // Its work items on their own, whether or not their request is still kept (pruned, its bot removed: QC408-6): each
  // copy of a topic quoting it loses those words, and a waiting one is cancelled.
  const libWork = db.prepare("SELECT id, status, params FROM work_items WHERE task = 'librarian' AND created_at >= ? AND params IS NOT NULL").all(rec.created_at) as { id: string; status: string; params: string }[];
  for (const w of libWork) {
    const p = JSON.parse(w.params) as { topic?: unknown; project?: unknown };
    const hit = (typeof p.topic === 'string' && p.topic !== AUDIT_QUOTE_REMOVED && quotes(p.topic)) || (typeof p.project === 'string' && quotes(p.project));
    if (!hit) continue;
    if (typeof p.topic === 'string' && quotes(p.topic)) p.topic = AUDIT_QUOTE_REMOVED;
    if (typeof p.project === 'string' && quotes(p.project)) p.project = null;
    db.prepare("UPDATE work_items SET params = ?, status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END, cancel_reason = CASE WHEN status = 'pending' THEN 'input_lost' ELSE cancel_reason END, updated_at = ? WHERE id = ?").run(JSON.stringify(p), nowIso(), w.id);
  }
  // A question asked in Ask (or by the guided first workflow) quoting it: those words go, the question's record of
  // having been asked stays; one still waiting is withdrawn, with nothing left to answer (QC402-7).
  const answers = db.prepare("SELECT id, status, params FROM work_items WHERE task = 'answer' AND created_at >= ? AND params IS NOT NULL").all(rec.created_at) as { id: string; status: string; params: string }[];
  for (const w of answers) {
    const p = JSON.parse(w.params) as { question?: unknown; project?: unknown };
    let changed = false;
    if (typeof p.question === 'string' && p.question !== AUDIT_QUOTE_REMOVED && quotes(p.question)) (p.question = AUDIT_QUOTE_REMOVED), (changed = true);
    if (typeof p.project === 'string' && quotes(p.project)) (p.project = null), (changed = true);
    if (!changed) continue;
    db.prepare('UPDATE work_items SET params = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(p), nowIso(), w.id);
    if (w.status === 'pending') db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_lost' WHERE id = ? AND status = 'pending'").run(w.id);
  }
  // The guide's own copy of its question and project (firstrun.ts firstrun.state): the same.
  const first = getSetting(db, SETTING_KEYS.firstRun);
  if (first) {
    try {
      const s = JSON.parse(first) as { question?: unknown; project?: unknown };
      let changed = false;
      if (typeof s.question === 'string' && quotes(s.question)) (s.question = AUDIT_QUOTE_REMOVED), (changed = true);
      // Without its project the guide starts again (firstrun.ts started()).
      if (typeof s.project === 'string' && quotes(s.project)) (s.project = ''), (changed = true);
      if (changed) setSetting(db, SETTING_KEYS.firstRun, JSON.stringify(s));
    } catch {
      setSetting(db, SETTING_KEYS.firstRun, null);
    }
  }
  // A repeatable job's question, project or parameter values quoting it (jobs.ts), in every version: those words go
  // (a job left without its question is refused until the owner gives it another).
  const scrubDef = (raw: string): { def: string; scope: boolean } | null => {
    const d = JSON.parse(raw) as { question?: string; project?: string | null; parameters?: { name: string; label: string; default: string }[]; scope_removed?: boolean };
    let changed = false;
    let scope = false;
    if (typeof d.question === 'string' && quotes(d.question)) (d.question = ''), (changed = true);
    // A project taken suspends the job (QC396-3): never run over every project instead.
    if (typeof d.project === 'string' && quotes(d.project)) (d.project = null), (d.scope_removed = true), (changed = scope = true);
    for (const p of d.parameters ?? []) if (quotes(p.default) || quotes(p.label)) (p.default = ''), (p.label = p.name), (changed = true);
    return changed ? { def: JSON.stringify(d), scope } : null;
  };
  // Its name (made from its question), its schedule's name and where it came from (a brief's project) too (QC396-5).
  for (const j of db.prepare('SELECT id, name, definition, schedule_id, created_from FROM jobs').all() as { id: string; name: string; definition: string; schedule_id: string | null; created_from: string | null }[]) {
    const next = scrubDef(j.definition);
    if (next) db.prepare('UPDATE jobs SET definition = ? WHERE id = ?').run(next.def, j.id);
    if (next?.scope) db.prepare('UPDATE jobs SET grant_runs_left = NULL, grant_until = NULL, granted_at = NULL WHERE id = ?').run(j.id);
    if (quotes(j.name)) {
      db.prepare("UPDATE jobs SET name = 'Repeatable job' WHERE id = ?").run(j.id);
      if (j.schedule_id) db.prepare("UPDATE schedules SET name = 'Job: Repeatable job' WHERE id = ?").run(j.schedule_id);
    }
    // Read as what it holds (QC397-4: its JSON's keys would run into the first word): each of its strings checked.
    if (j.created_from) {
      const c = JSON.parse(j.created_from) as Record<string, unknown>;
      if (Object.values(c).some((v) => typeof v === 'string' && quotes(v))) db.prepare('UPDATE jobs SET created_from = NULL WHERE id = ?').run(j.id);
    }
  }
  for (const v of db.prepare('SELECT job_id, version, definition FROM job_versions').all() as { job_id: string; version: number; definition: string }[]) {
    const next = scrubDef(v.definition);
    if (next) db.prepare('UPDATE job_versions SET definition = ? WHERE job_id = ? AND version = ?').run(next.def, v.job_id, v.version);
  }
  // A schedule named after the job's question that it no longer matches (renamed since): its own name checked too.
  for (const s of db.prepare("SELECT id, name FROM schedules WHERE kind = 'job.run'").all() as { id: string; name: string }[]) {
    if (quotes(s.name)) db.prepare("UPDATE schedules SET name = 'Job: Repeatable job' WHERE id = ?").run(s.id);
  }
}

function purgeOne(db: DB, id: string): void {
  const r = db.prepare('SELECT original_sha256 FROM records WHERE id = ?').get(id) as { original_sha256: string | null } | undefined;
  if (!r) return; // already gone entirely
  scrubAuditQuotes(db, id);
  const shas = new Set<string>(
    (db.prepare('SELECT original_sha256 AS sha FROM revisions WHERE record_id = ? AND original_sha256 IS NOT NULL').all(id) as { sha: string }[]).map((x) => x.sha),
  );
  if (r.original_sha256) shas.add(r.original_sha256);
  const empty = sha256hex('');
  db.prepare("UPDATE revisions SET title = 'Deleted record', body_md = '', body_sha256 = ?, original_sha256 = NULL, note = NULL WHERE record_id = ?").run(empty, id);
  db.prepare(
    "UPDATE records SET title = 'Deleted record', body_md = '', body_sha256 = ?, original_sha256 = NULL, project = NULL, source_project = NULL, lifecycle_state = 'deleted', valid_until = NULL, updated_at = ? WHERE id = ?",
  ).run(empty, nowIso(), id);
  for (const sql of [
    'DELETE FROM record_tags WHERE record_id = ?',
    'DELETE FROM record_tag_exclusions WHERE record_id = ?',
    'DELETE FROM lineage_pending WHERE record_id = ?',
    'DELETE FROM original_citation_scans WHERE record_id = ?',
    'DELETE FROM vector_chunks WHERE record_id = ?',
    'DELETE FROM vector_state WHERE record_id = ?',
    'DELETE FROM record_neighbors WHERE record_id = ? OR neighbor_id = ?',
    // Which records a contradiction check compared it with (review.ts): nothing to compare any more.
    'DELETE FROM conflict_pairs WHERE a = ? OR b = ?',
    'DELETE FROM conflict_due WHERE record_id = ?',
    // The owner's spot checks of it, and what the screens did with it (yield.ts): counts only, nothing of it kept.
    "UPDATE spot_checks SET record_id = 'deleted' WHERE record_id = ?",
    "UPDATE screen_log SET record_id = 'deleted' WHERE record_id = ?",
    'DELETE FROM commitments WHERE source_record_id = ? OR result_record_id = ?',
    // And items carried over from it to a later reading (an owner-kept item keeps its earlier readings in cites).
    "DELETE FROM commitments WHERE (EXISTS (SELECT 1 FROM enrichments en WHERE en.record_id = ? AND en.task = 'commitments') OR EXISTS (SELECT 1 FROM reading_provenance rp WHERE rp.record_id = ? AND rp.task = 'commitments')) AND EXISTS (SELECT 1 FROM json_each(commitments.cites) j WHERE j.value = ?)",
    // Which task wrote it, if it came in a package (no longer needed: what was carried from it went just above).
    'DELETE FROM reading_provenance WHERE record_id = ?',
    // Proposals about it (tags, project, a note that may quote it), and those relating another record to it or naming it
    // (their note may quote it too), whatever their status: the whole proposal goes.
    'DELETE FROM metadata_proposals WHERE record_id = ? OR instr(payload, ?) > 0',
    // Bots' indexes written from it, or citing it, may quote it: they go (the bot's next index is written from what it
    // can read now; an index whose records can't all be read is withheld anyway). (Storage manifest gap, closed.)
    "DELETE FROM bot_indexes WHERE EXISTS (SELECT 1 FROM json_each(bot_indexes.input_ids) j WHERE j.value = ?) OR instr(body_md, ?) > 0",
    // A Librarian brief written from it, or citing it, keeps none of its text (librarian.ts); one still being written
    // is withdrawn with its work (whose inputs are gone: nextWork cancels it).
    "UPDATE librarian_requests SET title = NULL, body_md = NULL, model_reported = NULL, status = CASE WHEN status IN ('ready', 'pending') THEN 'withdrawn' ELSE status END WHERE EXISTS (SELECT 1 FROM json_each(librarian_requests.input_ids) j WHERE j.value = ?) OR instr(COALESCE(body_md, ''), ?) > 0",
    // Watch hits on it (when it was found; the tombstone stays, so no cascade removes them).
    'DELETE FROM watch_hits WHERE record_id = ?',
    'DELETE FROM watch_pending WHERE record_id = ?',
    // That it was given to an app or bot (provided.ts): the call stays, without it.
    'DELETE FROM provided_items WHERE record_id = ?',
    // Corrections of it (lessons.ts: the owner's added words) go, and every learn item's copy of them, whatever its
    // state (QC394-7). Lessons resting on it that weren't adopted go too; one adopted, or one whose adopted record is the
    // one deleted, keeps nothing of its words (QC394-8: its key stays, so it isn't proposed again).
    'DELETE FROM corrections WHERE record_id = ?',
    `UPDATE work_items SET params = json_set(params, '$.corrections', (SELECT json_group_array(json(c.value)) FROM json_each(work_items.params, '$.corrections') c WHERE json_extract(c.value, '$.record_id') IS NOT ?))
      WHERE task = 'learn' AND EXISTS (SELECT 1 FROM json_each(work_items.params, '$.corrections') c WHERE json_extract(c.value, '$.record_id') = ?)`,
    "DELETE FROM memory_proposals WHERE status <> 'adopted' AND EXISTS (SELECT 1 FROM proposal_deps d WHERE d.proposal_id = memory_proposals.id AND d.record_id = ?)",
    // A project scope is free text a worker may have copied from the evidence: it goes too (QC395-7).
    "UPDATE memory_proposals SET text = '', evidence = '[]', corrections = '[]', scope_value = CASE WHEN scope_kind = 'project' THEN NULL ELSE scope_value END WHERE adopted_record_id = ? OR EXISTS (SELECT 1 FROM proposal_deps d WHERE d.proposal_id = memory_proposals.id AND d.record_id = ?)",
    // What it cited no longer matters (it holds nothing); what depends on it keeps its edge, and so its block.
    'DELETE FROM edges WHERE src_id = ?',
    // Links to it that bound nothing (related, contradicting, replaced) go too; why any link was asserted, if it may
    // quote it, is forgotten.
    "DELETE FROM edges WHERE dst_id = ? AND rel NOT IN ('cites', 'derived_from')",
    "UPDATE edges SET evidence = NULL WHERE dst_id = ? OR instr(COALESCE(evidence, ''), ?) > 0",
    // Evaluation cases built on it go, and outputs written from it (evals.ts) keep nothing of it.
    // (Verdicts first: their notes may quote it, and a case without both outputs has nothing to judge.)
    "DELETE FROM eval_verdicts WHERE EXISTS (SELECT 1 FROM eval_outputs o JOIN work_items w ON w.id = o.work_id WHERE o.run_id = eval_verdicts.run_id AND o.case_id = eval_verdicts.case_id AND (EXISTS (SELECT 1 FROM json_each(w.input_record_ids) j WHERE j.value = ?) OR instr(COALESCE(w.params, ''), ?) > 0))",
    'DELETE FROM eval_cases WHERE EXISTS (SELECT 1 FROM json_each(eval_cases.input_record_ids) j WHERE j.value = ?) OR instr(COALESCE(params, \'\'), ?) > 0',
    "UPDATE eval_outputs SET output = NULL, status = 'withdrawn' WHERE work_id IN (SELECT w.id FROM work_items w WHERE EXISTS (SELECT 1 FROM json_each(w.input_record_ids) j WHERE j.value = ?) OR instr(COALESCE(w.params, ''), ?) > 0)",
    // Model Lab trials (lab.ts): an item compared with it (the result in use), or written from it, keeps nothing of it,
    // nor the owner's verdict and note on it.
    "UPDATE lab_outputs SET output = NULL, status = 'withdrawn', pick = NULL, note = NULL, decided_at = NULL WHERE baseline_record_id = ? OR work_id IN (SELECT w.id FROM work_items w WHERE EXISTS (SELECT 1 FROM json_each(w.input_record_ids) j WHERE j.value = ?) OR instr(COALESCE(w.params, ''), ?) > 0)",
    // ...and its pending work goes with it, never offered to the trial's worker (QC372-2).
    "UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'pending' AND id IN (SELECT work_id FROM lab_outputs WHERE baseline_record_id = ?)",
    // Doc Press (docpress.ts): a run whose document, release, brief or proposed version it was keeps none of its section
    // names.
    'UPDATE doc_press_runs SET changes = NULL WHERE ? IN (from_record_id, release_record_id, brief_record_id, version_record_id)',
  ]) {
    const st = db.prepare(sql);
    st.run(...Array(st.source.split('?').length - 1).fill(id));
  }
  forgetRecordMentions(db, id);
  scrubWork(db, id);
  // A worker's note on a run (yield.ts reportRun) is free text tied to no record: any written while this record existed
  // may quote it, so those go (the run's counts stay).
  db.prepare("UPDATE worker_notes SET summary = 'Removed with a deleted record.' WHERE at >= (SELECT created_at FROM records WHERE id = ?)").run(id);
  indexRecord(db, id);
  // Originals no other record (or revision) keeps: their rows go, their files are queued for deletion.
  for (const sha of shas) {
    const kept = db.prepare('SELECT 1 FROM records WHERE original_sha256 = ? UNION ALL SELECT 1 FROM revisions WHERE original_sha256 = ? LIMIT 1').get(sha, sha);
    if (kept) continue;
    const a = db.prepare('SELECT storage FROM artifacts WHERE sha256 = ?').get(sha) as { storage: string } | undefined;
    if (!a) continue;
    db.prepare('DELETE FROM artifacts WHERE sha256 = ?').run(sha);
    db.prepare('INSERT OR IGNORE INTO artifact_deletions (storage, created_at) VALUES (?, ?)').run(a.storage, nowIso());
  }
}

/** Purges pending (and earlier failed) deletions, a batch at a time; then deletes queued original files. */
export function purgeDeletions(db: DB, config: Pick<Config, 'artifactsDir' | 'backupsDir'>): { done: number; failed: number } {
  const out = { done: 0, failed: 0 };
  // Pending ones, failed ones a few times straight away, then once a day: a deletion is never given up.
  const retryBefore = new Date(Date.now() - DELETION_LIMITS.retryAfterMs).toISOString();
  const pending = db
    .prepare(
      "SELECT record_id FROM deletions WHERE status = 'pending' OR (status = 'failed' AND (attempts < ? OR attempted_at IS NULL OR attempted_at < ?)) ORDER BY requested_at LIMIT ?",
    )
    .all(DELETION_LIMITS.attempts, retryBefore, DELETION_LIMITS.perPurge) as { record_id: string }[];
  for (const { record_id } of pending) {
    try {
      db.transaction(() => {
        purgeOne(db, record_id);
        db.prepare("UPDATE deletions SET status = 'done', completed_at = ?, error = NULL, attempts = attempts + 1, attempted_at = ? WHERE record_id = ?").run(nowIso(), nowIso(), record_id);
      })();
      out.done++;
    } catch (err) {
      db.prepare("UPDATE deletions SET status = 'failed', error = ?, attempts = attempts + 1, attempted_at = ? WHERE record_id = ?").run(safeErrorText(err).slice(0, 300), nowIso(), record_id);
      out.failed++;
    }
  }
  // Words of purged records left in the keyword index's segments (a title cleared since the request, say) go too.
  if (out.done) {
    try {
      dropDeletedWords(db);
    } catch {
      // merged with the next purge or deletion
    }
  }
  // Originals nothing uses any more (older imported versions, an interrupted import) join the queue.
  try {
    sweepUnusedArtifacts(db, config.artifactsDir);
  } catch {
    // tried again with the next purge
  }
  // The files themselves only under the backup lock (a running backup may be about to archive them); while a
  // backup runs they stay queued for the next purge (backups leave queued files out).
  if (db.prepare('SELECT 1 FROM artifact_deletions LIMIT 1').get()) {
    let release: (() => void) | null = null;
    try {
      fs.mkdirSync(config.backupsDir, { recursive: true, mode: 0o750 });
      release = acquireBackupLock(config.backupsDir);
    } catch {
      release = null;
    }
    if (release) {
      try {
        purgeDeletedArtifacts(db, config.artifactsDir);
      } finally {
        release();
      }
    }
  }
  return out;
}

/** Whether the owner deleted the record a source item would update (its tombstone holds the reference). */
export function isTombstone(db: DB, source: string, sourceRef: string): boolean {
  return !!db.prepare("SELECT 1 FROM records WHERE source = ? AND source_ref = ? AND kind = 'source' AND lifecycle_state IN ('deleted', 'deletion_pending')").get(source, sourceRef);
}

/** A deleted record's source may send it again (a fresh record): its tombstone lets go of the source reference. */
export function allowReimport(db: DB, id: string): boolean {
  return db.transaction(() => {
    const r = db.prepare("SELECT source, source_ref FROM records WHERE id = ? AND lifecycle_state = 'deleted' AND source_ref IS NOT NULL").get(id) as { source: string; source_ref: string } | undefined;
    if (!r) return false;
    // A sync that remembers the item as already read (Drive keeps each file's modification time) reads it again at
    // its next run, unchanged or not. Collectors on the PC ask again within a week, or when the session changes.
    if (r.source === 'gdrive') db.prepare('DELETE FROM drive_files WHERE file_id = ?').run(r.source_ref);
    // Remembered until the source sends it again (records.ts): a PC collector learns of it with its next due answer.
    db.prepare('INSERT OR REPLACE INTO reimport_allowed (record_id, source, source_ref, allowed_at) VALUES (?, ?, ?, ?)').run(id, r.source, r.source_ref, nowIso());
    db.prepare('UPDATE records SET source_ref = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
    return true;
  })();
}

/** Deletion counts and a page of deletions, newest first (every one reachable by paging, for Allow re-import). */
/** Records of a source allowed back in and not yet sent again (their tombstone ids, as a collector checkpoints them). */
export function releasedFor(db: DB, source: string, nowMs = Date.now()): string[] {
  // All of them (none can crowd out a later one), from the last 30 days: an item its collector never sends again (the
  // session gone from the PC) stops being asked for then.
  const since = new Date(nowMs - RELEASE_DAYS * 86_400_000).toISOString();
  return (db.prepare('SELECT record_id FROM reimport_allowed WHERE source = ? AND allowed_at >= ? ORDER BY allowed_at DESC').all(source, since) as { record_id: string }[]).map((r) => r.record_id);
}

/** How long an item allowed back in is offered to its collector. */
export const RELEASE_DAYS = 30;

export function deletionStatus(db: DB, page: { offset?: number; limit?: number } = {}): DeletionStatus {
  const n = (s: string) => (db.prepare('SELECT COUNT(*) AS n FROM deletions WHERE status = ?').get(s) as { n: number }).n;
  const limit = Math.max(1, Math.min(page.limit ?? 20, 200));
  const offset = Math.max(0, page.offset ?? 0);
  return {
    pending: n('pending'),
    done: n('done'),
    failed: n('failed'),
    total: (db.prepare('SELECT COUNT(*) AS n FROM deletions').get() as { n: number }).n,
    recent: db
      .prepare(
        `SELECT d.record_id, r.source, d.requested_at, d.status, d.completed_at,
           CASE WHEN r.lifecycle_state = 'deleted' AND r.kind = 'source' AND r.source_ref IS NOT NULL THEN 1 ELSE 0 END AS reimportable
         FROM deletions d LEFT JOIN records r ON r.id = d.record_id ORDER BY d.requested_at DESC, d.record_id LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as DeletionStatus['recent'],
  };
}
