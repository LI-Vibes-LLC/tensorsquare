import { agentPolicy, synthesisReadSql } from './agents.js';
import { foldCase, type DB } from './db/db.js';
import { listPrincipals } from './principals.js';
import { getRecord, onReviewState, supersedeLink, upstreamOutOfDate, type RecordRow, type ReviewState } from './records.js';
import { decideProposal, endReview, holdProposal, isHeld, requireReview, retirePending, reviewRequired } from './briefstate.js';
import { getSetting, SETTING_KEYS } from './settings.js';
import { nowIso, sha256hex } from './util.js';
import { createWorkItem, recordFingerprint, withdrawInvalidPending, type FingerprintFields } from './work.js';

// The digest pipeline: long histories made navigable, and a current-state brief per project.
//
// Digests: ChatGPT writes a digest of every long record (a Claude Code session, a long document):
// outcome, decisions, open items, the state at the end (playbooks/digest.md). A record too long for
// one work item is digested in parts first (each part a slice of the text), then the parts are
// combined; when the record grows, only parts whose text changed are written again. Parts are kept
// archived: fetchable, not searched. A newer digest supersedes the previous one.
//
// Briefs: one current-state brief per project, written from the project's digests, decisions,
// notes and imported memories (playbooks/brief.md), saying what is current and what is an older
// baseline. A newer brief supersedes the previous one. Bot indexes start from briefs and digests.
//
// Both are queued by the hourly schedule (main.ts) for the scheduled ChatGPT task, rebuilt when what
// they were written from changes, at most once a day per record or project.

export const DIGEST_TASK = 'digest';
export const BRIEF_TASK = 'brief';

export const DIGEST_LIMITS = {
  /** Records at least this long get a digest. */
  minChars: 6000,
  /** Longest slice of text one digest work item is given. */
  partChars: 100_000,
  /** Records longer than this many parts are digested from their first parts only. */
  maxParts: 40,
  /** A changed record or project gets a new digest or brief at most this often. */
  minRebuildMs: 24 * 3600_000,
  /** Records a brief is written from, newest first. */
  briefInputs: 60,
  /** Projects with fewer records than this get no brief yet. */
  briefMinRecords: 2,
};

type DigestMode = 'whole' | 'part' | 'combine';

/** Splits text into slices of at most partChars, cut at a blank line (a message boundary) where possible. */
export function splitParts(body: string, size = DIGEST_LIMITS.partChars): { start: number; end: number }[] {
  const parts: { start: number; end: number }[] = [];
  for (let start = 0; start < body.length && parts.length < DIGEST_LIMITS.maxParts; ) {
    let end = Math.min(start + size, body.length);
    if (end < body.length) {
      const window = body.slice(start + Math.floor(size / 2), end);
      const blank = window.lastIndexOf('\n\n');
      const line = window.lastIndexOf('\n');
      const cut = blank >= 0 ? blank + 2 : line >= 0 ? line + 1 : -1;
      if (cut > 0) end = start + Math.floor(size / 2) + cut;
      // No line break to cut at: never between the two halves of a character outside the Basic Multilingual Plane.
      else if (/[\uD800-\uDBFF]/.test(body.charAt(end - 1))) end--;
    }
    parts.push({ start, end });
    start = end;
  }
  return parts;
}

function pendingFor(db: DB, task: string, key: string, value: string): boolean {
  return !!db.prepare(`SELECT 1 FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.${key}') = ? LIMIT 1`).get(task, value);
}

function ageMs(iso: string | null | undefined, nowMs: number): number {
  return iso ? nowMs - Date.parse(iso) : Infinity;
}

/**
 * Records apps may read that a scheduled synthesis may be written from: not rejected by the owner,
 * and not built on a rejected record (a digest or brief of one would repeat what the owner said is
 * wrong). agents.ts synthesisReadSql.
 */
function synthesisSql(): { sql: string; args: unknown[] } {
  return synthesisReadSql('r');
}

/**
 * Whether a digest or brief can stand as current: active and eligible as a synthesis input (not
 * rejected, and not built on anything rejected or removed, such as a rejected part).
 */
function usableDigest(db: DB, id: string): boolean {
  const cond = synthesisReadSql('r');
  return !!db.prepare(`SELECT 1 FROM records r WHERE r.id = ? AND r.lifecycle_state = 'active' AND ${cond.sql}`).get(id, ...cond.args);
}

/** Whether a stored digest or brief result is stale (written from inputs that changed since). */
function isStale(db: DB, id: string | undefined): boolean {
  return !!id && (db.prepare('SELECT stale FROM records WHERE id = ?').get(id) as { stale: number } | undefined)?.stale === 1;
}

/** What a record's digest is written from: its text and what the writer is told about it (title, project, type, review state). */
export function digestBasis(r: FingerprintFields): string {
  return recordFingerprint(r);
}

/** A result stored stale (an input changed while it was being written) is not current for what it was queued from. */
function storedBasis(db: DB, resultId: string, basis: string): string {
  const stale = (db.prepare('SELECT stale FROM records WHERE id = ?').get(resultId) as { stale: number } | undefined)?.stale === 1;
  return stale ? '' : basis;
}

/** Marks `oldId` superseded by `newId` (lifecycle superseded, a supersedes edge). */
function supersede(db: DB, oldId: string | null | undefined, newId: string): void {
  if (!oldId || oldId === newId) return;
  db.prepare("UPDATE records SET lifecycle_state = 'superseded', updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(nowIso(), oldId);
  supersedeLink(db, newId, oldId);
}

// ------------------------------------------------------------------ digests

/**
 * What a written part stands on: its slice of the text and the date the record happened (the writer reads relative
 * dates against it). Stored with the part; a part is reused while both still hold. What else its writer was told
 * (title, project, review state, type) is the combining step's to reflect: a renamed or confirmed record has its
 * digest combined again from the same parts, not every slice of it read again (migration 160 moved stored parts on).
 */
export function partBasis(sliceSha: string, occurredAt: unknown): string {
  return `${sliceSha}:s:${sha256hex(JSON.stringify([occurredAt ?? null])).slice(0, 16)}`;
}

/** Whether a stored part basis still holds for this slice of the record as it is now. */
function partHolds(stored: string, sliceSha: string, rec: Pick<RecordRow, 'source_created_at'>): boolean {
  // A basis in an older form no longer holds: migration 160 moved those that still did to this one.
  return stored === partBasis(sliceSha, rec.source_created_at ?? null);
}

/** Queues what a record's digest needs now; returns the work ids queued. */
export function planDigest(db: DB, rec: RecordRow, nowMs = Date.now(), force = false, keep?: Map<number, string>): string[] {
  // keep: pending parts still current for this version (replanDigest), by part index: left queued, not queued again.
  if (!keep && pendingFor(db, DIGEST_TASK, 'record_id', rec.id)) return [];
  const current = db.prepare('SELECT digest_record_id, basis, updated_at FROM digests WHERE record_id = ?').get(rec.id) as
    | { digest_record_id: string; basis: string; updated_at: string }
    | undefined;
  const basis = digestBasis(rec);
  if (current && current.basis === basis && !isStale(db, current.digest_record_id) && usableDigest(db, current.digest_record_id)) return [];
  if (current && !force && ageMs(current.updated_at, nowMs) < DIGEST_LIMITS.minRebuildMs) return [];
  // What the writer is told about the record (a part is current while these and its slice are unchanged: work.ts).
  const base = { record_id: rec.id, title: rec.title, project: rec.project, review_state: rec.review_state, type: rec.type, occurred_at: rec.source_created_at ?? null, basis };
  if (rec.body_md.length <= DIGEST_LIMITS.partChars) return [createWorkItem(db, DIGEST_TASK, [rec.id], false, { ...base, mode: 'whole' satisfies DigestMode })];

  const parts = splitParts(rec.body_md);
  db.prepare('DELETE FROM digest_parts WHERE record_id = ? AND part_index >= ?').run(rec.id, parts.length);
  // Parts that may be reused: still eligible as synthesis inputs (not deleted, not rejected, not
  // built on anything removed or rejected); any other is written again.
  const usable = synthesisSql();
  const have = new Map(
    (
      db
        .prepare(`SELECT p.part_index, p.slice_sha, p.part_record_id FROM digest_parts p JOIN records r ON r.id = p.part_record_id WHERE p.record_id = ? AND ${usable.sql}`)
        .all(rec.id, ...usable.args) as { part_index: number; slice_sha: string; part_record_id: string }[]
    ).map((p) => [p.part_index, p]),
  );
  const queued: string[] = [];
  const done: string[] = [];
  const fresh = db.prepare('UPDATE records SET stale = 0 WHERE id = ? AND stale = 1');
  // A stale part that also depends on other records (it cites them) may be stale because one of those changed, not its
  // record: it isn't made current again by its slice holding, but written again (QC358-2).
  // Nor one resting, through its record (and on through source records it cites), on anything stale or changed since the
  // part was written: its staleness may have come from there (QC359-2, QC360-2: records.ts upstreamOutOfDate).
  const partRow = db.prepare('SELECT stale, created_at FROM records WHERE id = ?');
  const citesOthers = db.prepare("SELECT 1 FROM edges e WHERE e.src_id = ? AND e.rel IN ('cites', 'derived_from') AND e.dst_id <> ? LIMIT 1");
  const staleWithOtherInputs = {
    get: (partId: string, recordId: string): boolean => {
      const p = partRow.get(partId) as { stale: number; created_at: string } | undefined;
      if (!p || p.stale !== 1) return false;
      return !!citesOthers.get(partId, recordId) || upstreamOutOfDate(db, [partId], { since: p.created_at, exclude: [recordId] });
    },
  };  parts.forEach((p, i) => {
    const sliceSha = sha256hex(rec.body_md.slice(p.start, p.end));
    const prior = have.get(i);
    if (prior && partHolds(prior.slice_sha, sliceSha, rec) && !staleWithOtherInputs.get(prior.part_record_id, rec.id)) {
      // Its slice of the text is exactly what it was written from: current again, though the record
      // changed elsewhere (which marked every part stale).
      fresh.run(prior.part_record_id);
      return void done.push(prior.part_record_id);
    }
    const pending = keep?.get(i);
    if (pending) return void queued.push(pending);
    queued.push(
      createWorkItem(db, DIGEST_TASK, [rec.id], false, { ...base, mode: 'part' satisfies DigestMode, part: i + 1, parts: parts.length, start: p.start, end: p.end, slice_sha: sliceSha }),
    );
  });
  if (queued.length) return queued;
  // Every part is written for this version: combine them.
  return [createWorkItem(db, DIGEST_TASK, done, false, { ...base, mode: 'combine' satisfies DigestMode, parts: parts.length })];
}

/**
 * Withdraws every pending step of a record's digest (its inputs changed since they were queued) and plans it again from
 * the record as it is now, at once: the withdrawn work was already due, so no rebuild wait applies. Parts written from
 * a slice that hasn't changed are reused. Nothing is queued for a record no longer digested (deleted, rejected, cut short).
 */
export function replanDigest(db: DB, recordId: string, nowMs = Date.now()): string[] {
  const cond = synthesisSql();
  const due = db
    .prepare(`SELECT 1 FROM records r WHERE r.id = ? AND r.kind = 'source' AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND length(r.body_md) >= ? AND ${cond.sql}`)
    .get(recordId, DIGEST_LIMITS.minChars, ...cond.args);
  const rec = due ? getRecord(db, recordId) : undefined;
  // A pending part exactly as the record would be split now (same slice, same text, told the same about the record)
  // stays queued, so a worker writing it isn't interrupted; every other pending step goes.
  const parts = rec && rec.body_md.length > DIGEST_LIMITS.partChars ? splitParts(rec.body_md) : [];
  const keep = new Map<number, string>();
  const cancel = db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed', updated_at = ? WHERE id = ? AND status = 'pending'");
  for (const w of db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.record_id') = ?").all(DIGEST_TASK, recordId) as { id: string; params: string }[]) {
    const p = JSON.parse(w.params) as Record<string, unknown>;
    const i = Number(p.part) - 1;
    const np = parts[i];
    const current =
      // (Whatever the number of parts now: a transcript growing into another part leaves its earlier parts as they were.
      // The part that was last is kept only if no text was added after it: the same rule work.ts applies.)
      !!rec && p.mode === 'part' && !!np && np.start === p.start && np.end === p.end && !(p.part === p.parts && rec.body_md.length > np.end) &&
      p.slice_sha === sha256hex(rec.body_md.slice(np.start, np.end)) &&
      // Told the date it happened (queued since 26 Oct 2026, or given it by migration 121): that date still. What else it
      // was told (title, project, review state, type) is the combining step's (partBasis).
      p.occurred_at !== undefined && (p.occurred_at ?? null) === (rec.source_created_at ?? null) &&
      // Not handed out as confirmed since withdrawn (work.ts confirmationWithdrawn: the rule inputsChanged applies).
      !(Array.isArray(p.confirmed_inputs) && p.confirmed_inputs.includes(rec.id) && rec.review_state !== 'confirmed');
    if (current && !keep.has(i)) keep.set(i, w.id);
    else cancel.run(nowIso(), w.id);
  }
  return rec ? planDigest(db, rec, nowMs, true, keep) : [];
}

/** Long records apps may read (not rejected), without a current digest: queued (hourly). */
export function scheduleDigests(db: DB, nowMs = Date.now()): string[] {
  // Pending work a worker would only withdraw (an input deleted or rejected since) no longer holds its place in the queue.
  withdrawInvalidPending(db, DIGEST_TASK);
  const cond = synthesisSql();
  const rows = db
    .prepare(
      `SELECT r.id, r.title, r.body_sha256, r.review_state, r.project, r.type, r.source_created_at, d.basis, d.digest_record_id AS digest_id, COALESCE(dg.stale, 0) AS digest_stale
       FROM records r LEFT JOIN digests d ON d.record_id = r.id LEFT JOIN records dg ON dg.id = d.digest_record_id
       WHERE r.kind = 'source' AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND length(r.body_md) >= ? AND ${cond.sql}
       ORDER BY r.updated_at DESC`,
    )
    .all(DIGEST_LIMITS.minChars, ...cond.args) as (Pick<RecordRow, 'id' | 'title' | 'body_sha256' | 'review_state' | 'project' | 'type' | 'source_created_at'> & { basis: string | null; digest_id: string | null; digest_stale: number })[];
  // A digest is current when it was written from this version, hasn't gone stale since, and is
  // still usable (not rejected, not built on a rejected part): else it is written again (at most daily).
  const due = rows.filter((r) => r.basis !== digestBasis(r) || r.digest_stale === 1 || (r.digest_id !== null && !usableDigest(db, r.digest_id)));
  return db.transaction(() =>
    due.flatMap((d) => {
      const r = getRecord(db, d.id);
      return r ? planDigest(db, r, nowMs) : [];
    }),
  )();
}

/** The slice of a record a part work item is about (the whole record otherwise), for nextWork. */
export function digestSlice(params: Record<string, unknown>, r: RecordRow): RecordRow {
  if (params.mode !== 'part' || params.record_id !== r.id || typeof params.start !== 'number' || typeof params.end !== 'number') return r;
  return { ...r, body_md: r.body_md.slice(params.start, params.end) };
}

/**
 * After a digest submission is stored (inside submitResult's transaction): a part is remembered for
 * reuse and archived (fetchable, not searched), and the combine step queued once all parts exist;
 * a whole or combined digest becomes the record's digest and supersedes the previous one.
 */
export function afterDigest(db: DB, params: Record<string, unknown>, resultId: string): void {
  const recordId = String(params.record_id ?? '');
  if (!recordId) return;
  if (params.mode === 'part') {
    db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(resultId);
    db.prepare(
      `INSERT INTO digest_parts (record_id, part_index, slice_sha, part_record_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (record_id, part_index) DO UPDATE SET slice_sha = excluded.slice_sha, part_record_id = excluded.part_record_id, updated_at = excluded.updated_at`,
    ).run(recordId, Number(params.part) - 1, storedBasis(db, resultId, params.occurred_at === undefined ? '' : partBasis(String(params.slice_sha ?? ''), params.occurred_at)), resultId, nowIso());
    const rec = getRecord(db, recordId);
    if (rec && rec.lifecycle_state === 'active') planDigest(db, rec, Date.now(), true);
    return;
  }
  const prev = db.prepare('SELECT digest_record_id FROM digests WHERE record_id = ?').get(recordId) as { digest_record_id: string } | undefined;
  db.prepare(
    `INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (record_id) DO UPDATE SET digest_record_id = excluded.digest_record_id, basis = excluded.basis, updated_at = excluded.updated_at`,
  ).run(recordId, resultId, storedBasis(db, resultId, String(params.basis ?? '')), nowIso());
  supersede(db, prev?.digest_record_id, resultId);
}

/** The current digest of a record, if any (for fetch's pointer from a long transcript). */
export function digestOf(db: DB, recordId: string): string | null {
  return (db.prepare('SELECT digest_record_id FROM digests WHERE record_id = ?').get(recordId) as { digest_record_id: string } | undefined)?.digest_record_id ?? null;
}

// ------------------------------------------------------------------ briefs

/** Bot inbox projects: what bots save, unreviewed; not a project of the owner's to brief. */
function inboxProjects(db: DB): Set<string> {
  return new Set(listPrincipals(db).filter((p) => p.kind === 'agent').map((p) => foldCase(agentPolicy(p).write.project)));
}

/**
 * A project's records a brief is written from (apps may read them, not rejected; not briefs, parts
 * or digested transcripts), newest first by when what they describe happened: a digest by its
 * record's last change, not the day it was written.
 */
function briefInputs(db: DB, projectFolded: string): RecordRow[] {
  const cond = synthesisSql();
  // A digested record gives way to its digest only while that digest could be a brief input
  // itself (active, eligible, in the same project, not stale); otherwise the record stands in for it,
  // and a stale digest (its record changed since) is no input at all.
  const dg = synthesisReadSql('dg');
  return db
    .prepare(
      `SELECT r.* FROM records r WHERE tb_fold(r.project) = ? AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND ${cond.sql}
       AND r.type NOT IN ('brief', 'digest-part')
       -- A brief or a digest part is never an input, whatever its type now: known by the work that wrote it (the previous
       -- brief is added on its own, while usable).
       AND NOT EXISTS (SELECT 1 FROM enrichments be WHERE be.record_id = r.id AND be.task = 'brief')
       -- Nor a digest TensorBank wrote that is no longer its record's digest (a replaced one restored from the archive).
       AND NOT EXISTS (SELECT 1 FROM enrichments de WHERE de.record_id = r.id AND de.task = 'digest'
                       AND NOT EXISTS (SELECT 1 FROM digests dd WHERE dd.digest_record_id = r.id))
       AND NOT EXISTS (SELECT 1 FROM enrichments pe JOIN work_items pw ON pw.id = pe.work_item_id
                       WHERE pe.record_id = r.id AND pe.task = 'digest' AND json_extract(pw.params, '$.mode') = 'part')
       AND NOT (r.stale = 1 AND EXISTS (SELECT 1 FROM digests d2 WHERE d2.digest_record_id = r.id))
       AND NOT EXISTS (SELECT 1 FROM digests d JOIN records dg ON dg.id = d.digest_record_id
                       WHERE d.record_id = r.id AND dg.lifecycle_state = 'active' AND dg.stale = 0 AND tb_fold(dg.project) IS tb_fold(r.project) AND ${dg.sql})
       ORDER BY COALESCE(
         (SELECT COALESCE(s.source_modified_at, s.source_created_at, s.created_at) FROM digests d JOIN records s ON s.id = d.record_id WHERE d.digest_record_id = r.id),
         r.source_created_at, r.created_at) DESC LIMIT ?`,
    )
    .all(projectFolded, ...cond.args, ...dg.args, DIGEST_LIMITS.briefInputs) as RecordRow[];
}

/** The previous brief, given for continuity only while it is current and readable (a stale one would make its successor stale). */
function usablePreviousBrief(db: DB, id: string): boolean {
  const cond = synthesisSql();
  return !!db
    .prepare(`SELECT 1 FROM records r WHERE r.id = ? AND r.lifecycle_state = 'active' AND r.stale = 0 AND ${cond.sql}`)
    .get(id, ...cond.args);
}

/** What a brief is written from: each input as its writer sees it (recordFingerprint covers the project too). */
function briefBasis(rows: RecordRow[]): string {
  return sha256hex(JSON.stringify(rows.map((r) => [r.id, recordFingerprint(r)]).sort()));
}

/** A project's row in briefs (J: living briefs, docs/briefs.md). */
interface BriefRow {
  project_folded: string;
  project: string;
  brief_record_id: string;
  basis: string;
  updated_at: string;
  accepted_at: string | null;
  pending_record_id: string | null;
  pending_basis: string | null;
  pending_at: string | null;
  rejected_basis: string | null;
  changed_at: string | null;
}

function briefRow(db: DB, folded: string): BriefRow | undefined {
  return db.prepare('SELECT * FROM briefs WHERE project_folded = ?').get(folded) as BriefRow | undefined;
}

/** A stored brief still in force: active and not rejected (a stale one is rewritten, but still shown). */
function liveBrief(db: DB, id: string | null | undefined): boolean {
  return !!id && !!db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state = 'active' AND review_state <> 'rejected'").get(id);
}

/** Whether the owner has accepted the project's current brief (and it is still in force): a newer one then waits for them. */
function gated(db: DB, row: BriefRow | undefined): boolean {
  return !!row?.accepted_at && liveBrief(db, row.brief_record_id);
}

/** The pending brief, if there is one still in force. */
function livePending(db: DB, row: BriefRow | undefined): string | null {
  return row?.pending_record_id && liveBrief(db, row.pending_record_id) ? row.pending_record_id : null;
}

export type BriefPlan = 'queued' | 'current' | 'waiting' | 'queued_already' | 'too_few' | 'not_a_project';

/**
 * Whether a project's brief is due, and if so queues it (inside a transaction). `force` (Refresh now) skips the
 * once-a-day limit, never the rest: a brief written from the same inputs as the newest one (or one the owner rejected)
 * isn't written again.
 */
function planBrief(db: DB, p: { folded: string; project: string }, nowMs: number, force: boolean, queued: string[]): BriefPlan {
  if (pendingFor(db, BRIEF_TASK, 'project_folded', p.folded)) return 'queued_already';
  // Digests first: a brief written before them would be built on raw transcripts.
  const waiting = db
    .prepare(
      `SELECT 1 FROM work_items w JOIN records r ON r.id = json_extract(w.params, '$.record_id')
       WHERE w.task = ? AND w.status = 'pending' AND tb_fold(r.project) = ? LIMIT 1`,
    )
    .get(DIGEST_TASK, p.folded);
  if (waiting) return 'waiting';
  const rows = briefInputs(db, p.folded);
  if (rows.length === 0) return 'too_few';
  const basis = briefBasis(rows);
  const current = briefRow(db, p.folded);
  // The newest brief: one waiting for the owner, else the current one. Current: written from these inputs, not stale,
  // and still usable (a rejected brief is rewritten); or, while there is a live current brief to keep, these are the
  // inputs of a newer one the owner rejected (QC390-4: with the current one rejected too, it is written again).
  const live = !!current && liveBrief(db, current.brief_record_id);
  const pending = livePending(db, current);
  const newestId = pending ?? current?.brief_record_id;
  const newestBasis = pending ? current?.pending_basis : current?.basis;
  const isCurrent =
    !!current && ((newestBasis === basis && !isStale(db, newestId) && usableDigest(db, newestId!)) || (live && current.rejected_basis !== null && current.rejected_basis === basis));
  if (current && isCurrent) return 'current';
  // At most once a day (Refresh now aside), a rejected brief's replacement too.
  if (current && !force && ageMs(current.updated_at, nowMs) < DIGEST_LIMITS.minRebuildMs) return 'current';
  const inputs = rows.map((r) => r.id);
  // The previous brief goes in too, for continuity (what changed since), while it is current: the accepted one; never a
  // held one (what is written from it would be held through lineage once accepted).
  const previous = current && usablePreviousBrief(db, current.brief_record_id) && !isHeld(db, current.brief_record_id) ? current.brief_record_id : null;
  if (previous) inputs.push(previous);
  queued.push(createWorkItem(db, BRIEF_TASK, inputs, false, { project: p.project, project_folded: p.folded, basis, previous_brief_id: previous }));
  return 'queued';
}

/** Projects with enough records for a brief, not bot inboxes. */
function briefProjects(db: DB): { folded: string; project: string }[] {
  const inboxes = inboxProjects(db);
  return (
    db
      .prepare(
        `SELECT tb_fold(project) AS folded, MAX(project) AS project, COUNT(*) AS n FROM records
         WHERE project IS NOT NULL AND lifecycle_state = 'active' AND is_fixture = 0 AND review_state <> 'rejected' AND type NOT IN ('brief', 'digest-part') GROUP BY tb_fold(project)`,
      )
      .all() as { folded: string; project: string; n: number }[]
  ).filter((p) => p.n >= DIGEST_LIMITS.briefMinRecords && !inboxes.has(p.folded));
}

/** Projects whose brief is missing or out of date: queued (the hourly sys.briefs schedule), after their digests are done. */
export function scheduleBriefs(db: DB, nowMs = Date.now()): string[] {
  // Pending work a worker would only withdraw (an input deleted or rejected since) no longer holds its place in the queue.
  withdrawInvalidPending(db, BRIEF_TASK);
  const projects = briefProjects(db);
  const queued: string[] = [];
  db.transaction(() => {
    for (const p of projects) planBrief(db, p, nowMs, false, queued);
  })();
  return queued;
}

/** Refresh now (the project hub): the project's brief queued if its inputs changed, whenever the last one was written. */
export function refreshBrief(db: DB, project: string, nowMs = Date.now()): BriefPlan {
  return refreshBriefWork(db, project, nowMs).plan;
}

/** As refreshBrief, with the work queued (a repeatable job follows it: jobs.ts). */
export function refreshBriefWork(db: DB, project: string, nowMs = Date.now()): { plan: BriefPlan; work_id: string | null } {
  withdrawInvalidPending(db, BRIEF_TASK);
  return db.transaction(() => {
    const p = briefProjects(db).find((x) => x.folded === foldCase(project));
    const queued: string[] = [];
    const plan = p ? planBrief(db, p, nowMs, true, queued) : 'not_a_project';
    return { plan, work_id: queued[0] ?? null };
  })();
}

/**
 * After a brief is stored (inside submitResult's transaction). Until the owner accepts one, it becomes the project's
 * brief at once, as before. Once they have, it waits for them (pending, and held from bots: briefstate.ts) and the
 * accepted one stays current; a waiting one it replaces is superseded by it and retired, still held.
 */
export function afterBrief(db: DB, params: Record<string, unknown>, resultId: string): void {
  const folded = String(params.project_folded ?? '');
  if (!folded) return;
  const prev = briefRow(db, folded);
  const basis = storedBasis(db, resultId, String(params.basis ?? ''));
  const now = nowIso();
  if (prev && gated(db, prev)) {
    holdProposal(db, resultId);
    db.prepare('UPDATE briefs SET project = ?, pending_record_id = ?, pending_basis = ?, pending_at = ?, rejected_basis = NULL, updated_at = ? WHERE project_folded = ?').run(
      String(params.project ?? folded),
      resultId,
      basis,
      now,
      now,
      folded,
    );
    supersede(db, prev.pending_record_id, resultId);
    decideProposal(db, prev.pending_record_id, 'retired');
    return;
  }
  db.prepare(
    `INSERT INTO briefs (project_folded, project, brief_record_id, basis, updated_at, changed_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_folded) DO UPDATE SET project = excluded.project, brief_record_id = excluded.brief_record_id, basis = excluded.basis, updated_at = excluded.updated_at,
       changed_at = excluded.changed_at, accepted_at = NULL, pending_record_id = NULL, pending_basis = NULL, pending_at = NULL, rejected_basis = NULL`,
  ).run(folded, String(params.project ?? folded), resultId, basis, now, now);
  supersede(db, prev?.brief_record_id, resultId);
  supersede(db, prev?.pending_record_id, resultId);
  // A project whose briefs wait for the owner with no accepted brief to keep (a restore from before the owner accepted
  // one: QC391-3): current, but held from bots until accepted. A held one it replaces is retired.
  decideProposal(db, prev?.brief_record_id, 'retired');
  if (reviewRequired(db, folded)) holdProposal(db, resultId);
  decideProposal(db, prev?.pending_record_id, 'retired');
}

/**
 * The owner's review of a brief (records.ts setReviewState, in its transaction).
 * - The waiting one confirmed: accepted (released), it becomes current and supersedes the accepted one; if it is no
 *   longer active (archived or superseded since the owner looked: QC390-5) it is retired instead, never promoted.
 * - The waiting one rejected: archived, still held, its inputs remembered so they aren't written up again.
 * - The current one confirmed: accepted (newer ones then wait for the owner).
 * - The current one rejected: the acceptance ends; a waiting one is retired, not promoted (it was written with the
 *   rejected one as its previous brief: QC390-3), and the next brief is written from the project's records at once.
 * - Any other held brief stays held (rejecting it marks it so).
 */
function settleBriefReview(db: DB, id: string, state: ReviewState): void {
  if (state !== 'confirmed' && state !== 'rejected') return;
  const now = nowIso();
  // Two indexed lookups (CQ390-2): as the waiting brief, then as the current one.
  const waiting = db.prepare('SELECT * FROM briefs WHERE pending_record_id = ?').get(id) as BriefRow | undefined;
  if (waiting) {
    const active = !!db.prepare("SELECT 1 FROM records WHERE id = ? AND lifecycle_state = 'active'").get(id);
    if (state === 'confirmed' && active) {
      db.prepare('UPDATE briefs SET brief_record_id = ?, basis = COALESCE(pending_basis, basis), accepted_at = ?, changed_at = ?, pending_record_id = NULL, pending_basis = NULL, pending_at = NULL WHERE project_folded = ?').run(
        id,
        now,
        now,
        waiting.project_folded,
      );
      decideProposal(db, id, 'accepted');
      requireReview(db, waiting.project_folded);
      supersede(db, waiting.brief_record_id, id);
    } else if (state === 'confirmed') {
      retirePending(db, waiting.project_folded);
    } else {
      db.prepare('UPDATE briefs SET rejected_basis = pending_basis, pending_record_id = NULL, pending_basis = NULL, pending_at = NULL WHERE project_folded = ?').run(waiting.project_folded);
      db.prepare("UPDATE records SET lifecycle_state = 'archived', updated_at = ? WHERE id = ? AND lifecycle_state = 'active'").run(now, id);
      decideProposal(db, id, 'rejected');
    }
    return;
  }
  if (state === 'rejected') db.prepare("UPDATE brief_proposals SET state = 'rejected', decided_at = ? WHERE record_id = ? AND state <> 'accepted'").run(now, id);
  const current = db.prepare('SELECT * FROM briefs WHERE brief_record_id = ?').get(id) as BriefRow | undefined;
  if (!current) return;
  if (state === 'confirmed') {
    if (!current.accepted_at) db.prepare('UPDATE briefs SET accepted_at = ? WHERE project_folded = ?').run(now, current.project_folded);
    decideProposal(db, id, 'accepted');
    requireReview(db, current.project_folded);
    return;
  }
  retirePending(db, current.project_folded);
  db.prepare('UPDATE briefs SET accepted_at = NULL, rejected_basis = NULL, changed_at = ? WHERE project_folded = ?').run(now, current.project_folded);
  endReview(db, current.project_folded);
}
onReviewState(settleBriefReview);

/** What bots read of a project's brief: the accepted one (the default), or the newest. */
export function briefsBotsRead(db: DB): 'accepted' | 'newest' {
  return getSetting(db, SETTING_KEYS.briefsBotsRead) === 'newest' ? 'newest' : 'accepted';
}

export interface BriefStatus {
  /** The newest date among what the brief would be written from now. */
  newest_input_at: string | null;
  inputs: number;
  /** The newest brief was written from what is there now. */
  up_to_date: boolean;
  /** When a brief was last written, and the last brief work: its state and when. */
  written_at: string | null;
  last_work: { status: string; at: string; cancel_reason: string | null } | null;
  accepted_at: string | null;
  pending_record_id: string | null;
  /** Open contradiction reports on the project's records. */
  open_contradictions: { id: string; title: string }[];
}

/** The project hub's view of its brief (J). */
export function briefStatus(db: DB, project: string): BriefStatus {
  const folded = foldCase(project);
  const rows = briefInputs(db, folded);
  const row = briefRow(db, folded);
  const pending = livePending(db, row);
  const newestBasis = pending ? row?.pending_basis : row?.basis;
  const at = (r: RecordRow) => r.source_modified_at ?? r.source_created_at ?? r.created_at;
  const last = db
    .prepare(`SELECT status, updated_at AS at, cancel_reason FROM work_items WHERE task = ? AND json_extract(params, '$.project_folded') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(BRIEF_TASK, folded) as { status: string; at: string; cancel_reason: string | null } | undefined;
  const open_contradictions = db
    .prepare(
      `SELECT c.id, c.title FROM records c WHERE c.type = 'conflict-report' AND c.lifecycle_state = 'active' AND c.review_state IN ('unreviewed', 'suggested')
         AND (tb_fold(c.project) IS ? OR EXISTS (SELECT 1 FROM edges e JOIN records t ON t.id = e.dst_id WHERE e.src_id = c.id AND e.rel IN ('cites', 'derived_from') AND tb_fold(t.project) IS ?))
       ORDER BY c.created_at DESC LIMIT 20`,
    )
    .all(folded, folded) as { id: string; title: string }[];
  return {
    newest_input_at: rows.reduce<string | null>((m, r) => (m === null || at(r) > m ? at(r) : m), null),
    inputs: rows.length,
    up_to_date: !!row && rows.length > 0 && newestBasis === briefBasis(rows),
    written_at: row?.updated_at ?? null,
    last_work: last ?? null,
    accepted_at: row && gated(db, row) ? row.accepted_at : null,
    pending_record_id: pending,
    open_contradictions,
  };
}
