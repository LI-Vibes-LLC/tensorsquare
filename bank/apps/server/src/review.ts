import { synthesisReadSql } from './agents.js';
import type { DB } from './db/db.js';
import { addRecordTag, confirmEdge, getRecord, getTags, RecordError, type RecordRow } from './records.js';
import { indexRecord } from './search/indexer.js';
import { nowIso, sha256hex } from './util.js';
import { createWorkItem, withdrawInvalidPending } from './work.js';
import { emptyShare, logScreen, screenAudits } from './yield.js';

// The review queue: everything the owner hasn't confirmed yet, in lanes (bot saves, AI-written
// records, other sources), with likely duplicates beside each item, plus contradiction reports
// ChatGPT wrote (task conflicts, playbooks/conflicts.md). Triage happens in the admin GUI: confirm,
// dispute, reject, merge a duplicate into another record, or mark a record superseded.

export const CONFLICTS_TASK = 'conflicts';

export const REVIEW_LIMITS = {
  pageSize: 50,
  previewChars: 700,
  /** Meaning similarity at which a record is shown as a likely duplicate. */
  duplicateSim: 0.9,
  /** Meaning similarity at which records are compared for contradictions. */
  relatedSim: 0.72,
  /** Neighbours given with each record checked for contradictions. */
  relatedMax: 5,
  /** Contradiction checks queued per hourly run. */
  checksPerRun: 6,
  /** Records changed within this window are checked. */
  checkWindowMs: 7 * 24 * 3600_000,
  /**
   * A record longer than this is compared through its digest: a check's 30,000-token budget (playbooks/conflicts.md),
   * shared by a record and up to five neighbours, gives each about this many characters, and a longer one would reach
   * the worker cut short. One without a current digest yet waits for it (its digest is checked on its own too).
   */
  readChars: 16_000,
  /** When at least this share of recent checks found nothing (yield.ts emptyShare), half as many are queued per run. */
  lowYieldShare: 0.9,
};

/**
 * What a contradiction is made of: numbers, dates, money and percentages, days, and settled things (decided, approved,
 * moved, cancelled, a price, a deadline, a launch). A record and its neighbours with none of it between them are
 * skipped by the screen (one in SCREEN_AUDIT_EVERY checked anyway, so what it misses is measured: yield.ts).
 */
const FACTS = /\d|[$€£%]|\b(jan(uary)?|feb(ruary)?|march|april|june|july|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|next (week|month|year)|decid\w*|agreed|approv\w*|rejected|cancel+\w*|postpon\w*|delay\w*|moved to|changed to|instead of|switch\w* to|price\w*|cost\w*|budget|deadline|due (on|by)|launch\w*|release\w*|version)\b/i;

export const REVIEW_LANES = ['bots', 'ai', 'sources', 'conflicts'] as const;
export type ReviewLane = (typeof REVIEW_LANES)[number];

/** Which records each lane holds: unreviewed or suggested, active, not digest parts. */
function laneSql(lane: ReviewLane): string {
  const open = "r.review_state IN ('unreviewed', 'suggested') AND r.lifecycle_state = 'active' AND r.type <> 'digest-part'";
  switch (lane) {
    case 'bots':
      return `${open} AND r.origin_kind = 'agent'`;
    case 'ai':
      return `${open} AND r.origin_kind = 'ai' AND r.type <> 'conflict-report'`;
    case 'sources':
      return `${open} AND r.origin_kind NOT IN ('agent', 'ai')`;
    case 'conflicts':
      return `${open} AND r.type = 'conflict-report'`;
  }
}

export interface ReviewItem {
  id: string;
  /** The version shown: a confirmation sends it back, and is refused if the record has moved on. */
  revision_id: string | null;
  title: string;
  type: string;
  kind: string;
  project: string | null;
  source: string;
  origin_kind: string;
  review_state: string;
  is_fixture: number;
  created_at: string;
  preview: string;
  tags: string[];
  /** Likely duplicates: very close in meaning, or the same title. */
  duplicates: { id: string; revision_id: string | null; title: string; sim: number | null; review_state: string }[];
  /** For a contradiction report: the records it names. */
  cites: { id: string; title: string; review_state: string }[];
}

export function reviewCounts(db: DB): Record<ReviewLane, number> {
  const out = {} as Record<ReviewLane, number>;
  for (const lane of REVIEW_LANES) out[lane] = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${laneSql(lane)}`).get() as { n: number }).n;
  return out;
}

export function reviewQueue(db: DB, lane: ReviewLane, offset = 0, byPrincipal?: string): { items: ReviewItem[]; total: number } {
  // Optionally only what one connection (a bot) saved.
  const by = byPrincipal ? ' AND r.origin_principal_id = ?' : '';
  const byArgs = byPrincipal ? [byPrincipal] : [];
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE ${laneSql(lane)}${by}`).get(...byArgs) as { n: number }).n;
  const rows = db
    .prepare(`SELECT r.* FROM records r WHERE ${laneSql(lane)}${by} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`)
    .all(...byArgs, REVIEW_LIMITS.pageSize, offset) as RecordRow[];
  const near = db.prepare(
    `SELECT r.id, r.current_revision_id AS revision_id, r.title, n.sim, r.review_state FROM record_neighbors n JOIN records r ON r.id = n.neighbor_id
     WHERE n.record_id = ? AND n.sim >= ? AND r.lifecycle_state = 'active' ORDER BY n.sim DESC LIMIT 3`,
  );
  const sameTitle = db.prepare(
    "SELECT id, current_revision_id AS revision_id, title, NULL AS sim, review_state FROM records WHERE id <> ? AND lower(title) = lower(?) AND lifecycle_state = 'active' LIMIT 3",
  );
  const cites = db.prepare(
    "SELECT r.id, r.title, r.review_state FROM edges e JOIN records r ON r.id = e.dst_id WHERE e.src_id = ? AND e.rel = 'cites' ORDER BY r.title",
  );
  const items = rows.map((r): ReviewItem => {
    const dup = new Map<string, ReviewItem['duplicates'][number]>();
    for (const d of [...(near.all(r.id, REVIEW_LIMITS.duplicateSim) as ReviewItem['duplicates']), ...(sameTitle.all(r.id, r.title) as ReviewItem['duplicates'])]) {
      if (!dup.has(d.id)) dup.set(d.id, d);
    }
    return {
      id: r.id,
      revision_id: r.current_revision_id,
      title: r.title,
      type: r.type,
      kind: r.kind,
      project: r.project,
      source: r.source,
      origin_kind: r.origin_kind,
      review_state: r.review_state,
      is_fixture: r.is_fixture,
      created_at: r.created_at,
      preview: r.body_md.length > REVIEW_LIMITS.previewChars ? `${r.body_md.slice(0, REVIEW_LIMITS.previewChars)}…` : r.body_md,
      tags: getTags(db, r.id).map((t) => t.tag),
      duplicates: [...dup.values()],
      cites: r.type === 'conflict-report' ? (cites.all(r.id) as ReviewItem['cites']) : [],
    };
  });
  return { items, total };
}

/**
 * Folds a duplicate into another record: the duplicate is superseded by it (lifecycle superseded,
 * a supersedes edge, so readers are pointed on), and the target gains its tags. Nothing is deleted.
 */
export function mergeInto(db: DB, fromId: string, intoId: string, expected: { from?: string | null; into?: string | null } = {}): RecordRow {
  if (fromId === intoId) throw new RecordError('A record cannot be merged into itself', 'invalid');
  return db.transaction(() => {
    const from = getRecord(db, fromId);
    const into = getRecord(db, intoId);
    if (!from || !into) throw new RecordError('Record not found', 'not_found');
    for (const r of [from, into]) {
      if (r.lifecycle_state === 'deleted' || r.lifecycle_state === 'deletion_pending') throw new RecordError('Record is being deleted', 'conflict');
    }
    // Both as they are now (a suggestion shown earlier may be out of date): the duplicate still
    // active, the record it goes into active too, and never one the duplicate already replaced
    // (that would leave both superseded, neither found).
    if (from.lifecycle_state !== 'active') throw new RecordError('This record was already merged, superseded or archived', 'conflict');
    if (into.lifecycle_state !== 'active') throw new RecordError('The record to merge into is no longer active (it was merged, superseded or archived); reload and pick another', 'conflict');
    const cycle = db
      .prepare(
        `WITH RECURSIVE chain(id) AS (SELECT ? UNION SELECT e.dst_id FROM edges e JOIN chain c ON e.src_id = c.id WHERE e.rel = 'supersedes')
         SELECT 1 FROM chain WHERE id = ? LIMIT 1`,
      )
      .get(from.id, into.id);
    if (cycle) throw new RecordError('This record already replaces the one chosen; merging would hide both', 'conflict');
    // The versions the owner was shown (a suggestion may be older than a record's newest text): if either has moved
    // on, nothing is merged.
    if ((expected.from && from.current_revision_id !== expected.from) || (expected.into && into.current_revision_id !== expected.into)) {
      throw new RecordError('One of these records has new text since the suggestion was shown; look at them again.', 'conflict');
    }
    // Its tags become the owner's on the record kept (as adding them by hand does: one the source had set there is
    // the owner's now, so the source can't withdraw it; a rule's stays the rule's; an exclusion of it is lifted).
    for (const t of getTags(db, from.id)) addRecordTag(db, into.id, t.tag, 'owner');
    db.prepare("UPDATE records SET lifecycle_state = 'superseded', updated_at = ? WHERE id = ?").run(nowIso(), from.id);
    db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(nowIso(), into.id);
    confirmEdge(db, into.id, from.id, 'supersedes', { origin: 'owner' });
    // Its new tags are searchable at once (keyword search indexes tags with the text).
    indexRecord(db, into.id);
    return getRecord(db, into.id)!;
  })();
}

// ------------------------------------------------------------------ contradiction checks

type CheckedRecord = Pick<RecordRow, 'id' | 'title' | 'body_sha256' | 'project' | 'type' | 'source' | 'source_created_at'>;

/**
 * What a contradiction check reads of a record: its title, text, project, type and the date it happened (relative dates
 * are read against it). Not its review state: confirming a record doesn't change what it says, and would otherwise queue
 * every confirmed record's neighbours for another check.
 */
function checkedAs(r: CheckedRecord): string {
  return sha256hex(JSON.stringify([r.title, r.body_sha256, r.project, r.type, r.source_created_at ?? null]));
}

/** The same, as read before the date was (bases without the 'd:' prefix). */
function checkedAsUndated(r: CheckedRecord): string {
  return sha256hex(JSON.stringify([r.title, r.body_sha256, r.project, r.type]));
}

/**
 * Remembers that a record was checked against these neighbours (as they were). Whether it is still due
 * (conflictCheckDue) is the schedule's to settle: a report accepted for a check queued without a neighbour still
 * awaiting its digest leaves it due.
 */
function markChecked(db: DB, recordId: string, basis: string): void {
  db.prepare(
    `INSERT INTO conflict_checks (record_id, basis, checked_at) VALUES (?, ?, ?)
     ON CONFLICT (record_id) DO UPDATE SET basis = excluded.basis, checked_at = excluded.checked_at`,
  ).run(recordId, basis, nowIso());
}

/**
 * A record whose contradiction check was withdrawn (an input changed or went, or a cleanup withdrew it) is looked at
 * again whenever it next can be, however long ago it changed: scheduleConflictChecks reads conflict_due beside its
 * window of recent changes, and lets the record go once it is queued or found already checked.
 */
export function conflictCheckDue(db: DB, recordId: unknown): void {
  if (typeof recordId === 'string') db.prepare('INSERT OR IGNORE INTO conflict_due (record_id, since) VALUES (?, ?)').run(recordId, nowIso());
}

/** A pair of records in the order conflict_pairs keeps them, with what each was as compared. */
function pairKey(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/**
 * Remembers that every two of a check's records were compared, each as it was then (checkedAs): a later check of any
 * of them against the same others, unchanged, would only repeat it (scheduleConflictChecks).
 */
function markPairs(db: DB, fps: Record<string, string>): void {
  const ids = Object.keys(fps);
  const put = db.prepare(
    `INSERT INTO conflict_pairs (a, b, a_fp, b_fp, checked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (a, b) DO UPDATE SET a_fp = excluded.a_fp, b_fp = excluded.b_fp, checked_at = excluded.checked_at`,
  );
  const now = nowIso();
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const [a, b] = pairKey(ids[i]!, ids[j]!);
      put.run(a, b, fps[a], fps[b], now);
    }
  }
}

/** Whether a record was already compared with each of these neighbours, all of them as they are now. */
function pairsCompared(db: DB, id: string, fp: string, related: { id: string; fp: string }[]): boolean {
  const get = db.prepare('SELECT a_fp, b_fp FROM conflict_pairs WHERE a = ? AND b = ?');
  return related.every((r) => {
    const [a, b] = pairKey(id, r.id);
    const row = get.get(a, b) as { a_fp: string; b_fp: string } | undefined;
    return !!row && row.a_fp === (a === id ? fp : r.fp) && row.b_fp === (b === id ? fp : r.fp);
  });
}

/**
 * Hourly: queues contradiction checks for recently changed records that have close neighbours in
 * meaning (and that apps may read, not rejected), a few per run. Each check gives ChatGPT the
 * record and its neighbours, each short enough to be read whole (a long one through its digest:
 * REVIEW_LIMITS.readChars). A record waits until its meaning vectors (and so its neighbours) are
 * current for its text; it is checked again when its text or its set of neighbours changes, and
 * counts as checked only once ChatGPT's report is accepted. A record already compared with each of
 * its neighbours, all as they are now (in its own check or another's: conflict_pairs), or about to be
 * in a queued check, isn't queued again.
 */
export function scheduleConflictChecks(db: DB, nowMs = Date.now()): string[] {
  // Pending work a worker would only withdraw (an input deleted or rejected since) no longer holds its place in the queue.
  withdrawInvalidPending(db, CONFLICTS_TASK);
  // Not rejected, and not built on anything rejected (agents.ts synthesisReadSql).
  const cond = synthesisReadSql('r');
  const usable = cond.sql;
  const since = new Date(nowMs - REVIEW_LIMITS.checkWindowMs).toISOString();
  // Records due again that can never be checked (gone, rejected, or long: their digest is checked instead) let go.
  db.prepare(
    "DELETE FROM conflict_due WHERE record_id NOT IN (SELECT id FROM records WHERE lifecycle_state = 'active' AND review_state <> 'rejected' AND length(body_md) <= ?)",
  ).run(REVIEW_LIMITS.readChars);
  const settled = db.prepare('DELETE FROM conflict_due WHERE record_id = ?');
  // A digest TensorBank wrote that is no longer its record's digest (replaced, then restored from the archive): known by
  // the task that wrote it, as work.ts inputsChanged knows it (a part is never one: those are left out by type too).
  const obsolete = (a: string) =>
    `EXISTS (SELECT 1 FROM enrichments en WHERE en.record_id = ${a}.id AND en.task = 'digest'
       AND NOT EXISTS (SELECT 1 FROM digests dd WHERE dd.digest_record_id = ${a}.id)
       AND NOT EXISTS (SELECT 1 FROM work_items pw WHERE pw.id = en.work_item_id AND json_extract(pw.params, '$.mode') = 'part'))`;
  // Vectors (and so neighbours) computed from a record's current text.
  const vectorsCurrent = (alias: string) =>
    `EXISTS (SELECT 1 FROM records x JOIN search_docs d ON d.record_id = x.id JOIN vector_state v ON v.record_id = x.id
             WHERE x.id = ${alias} AND d.indexed_sha256 = x.body_sha256 AND v.indexed_at >= d.indexed_at)`;
  const candidates = db
    .prepare(
      `SELECT r.id, r.title, r.body_sha256, r.project, r.type, r.source, r.source_created_at, c.basis FROM records r LEFT JOIN conflict_checks c ON c.record_id = r.id
       WHERE r.lifecycle_state = 'active' AND r.is_fixture = 0 AND ${usable}
       -- Changed recently, or due again (a check of it withdrawn: conflictCheckDue).
       AND (r.updated_at >= ? OR EXISTS (SELECT 1 FROM conflict_due cd WHERE cd.record_id = r.id))
       AND r.type NOT IN ('digest-part', 'conflict-report')
       -- A result out of date (a stale digest or brief, a digest replaced since) is rewritten first; its replacement is checked.
       AND NOT (r.kind = 'derived' AND r.stale = 1) AND NOT ${obsolete('r')}
       -- A long record is checked through its digest, a candidate of its own.
       AND length(r.body_md) <= @readChars
       AND ${vectorsCurrent('r.id')}
       AND EXISTS (SELECT 1 FROM record_neighbors n WHERE n.record_id = r.id AND n.sim >= @sim)
       AND NOT EXISTS (SELECT 1 FROM record_neighbors n WHERE n.record_id = r.id AND n.sim >= @sim AND NOT ${vectorsCurrent('n.neighbor_id')})
       AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.task = @task AND w.status = 'pending' AND json_extract(w.params, '$.record_id') = r.id)
       ORDER BY r.updated_at DESC`,
    )
    .all(...cond.args, since, { sim: REVIEW_LIMITS.relatedSim, task: CONFLICTS_TASK, readChars: REVIEW_LIMITS.readChars }) as (CheckedRecord & { basis: string | null })[];
  // Neighbours apps may read, not rejected, not built from or into the record (a summary repeats its sources), not
  // a digest part or another check's report (each is about records of its own), and not a result out of date. More are
  // read than kept: a long one gives way to its digest, or drops out.
  const relatedOf = db.prepare(
    `SELECT r.id, r.title, r.body_sha256, r.project, r.type, r.source, r.source_created_at, r.kind, length(r.body_md) AS len FROM record_neighbors n JOIN records r ON r.id = n.neighbor_id
     WHERE n.record_id = ? AND n.sim >= ? AND r.lifecycle_state = 'active' AND ${usable}
     AND r.type NOT IN ('digest-part', 'conflict-report') AND NOT (r.kind = 'derived' AND r.stale = 1) AND NOT ${obsolete('r')}
     AND NOT EXISTS (SELECT 1 FROM edges e WHERE (e.src_id = n.record_id AND e.dst_id = r.id) OR (e.src_id = r.id AND e.dst_id = n.record_id))
     ORDER BY n.sim DESC LIMIT ?`,
  );
  // A long neighbour's current digest, readable as the neighbour is (not stale, active, not rejected), short enough.
  const dg = synthesisReadSql('r');
  const digestOfLong = db.prepare(
    `SELECT r.id, r.title, r.body_sha256, r.project, r.type, r.source, r.source_created_at FROM digests d JOIN records r ON r.id = d.digest_record_id
     WHERE d.record_id = ? AND r.stale = 0 AND r.lifecycle_state = 'active' AND length(r.body_md) <= ? AND ${dg.sql}`,
  );
  const linked = db.prepare('SELECT 1 FROM edges WHERE (src_id = ? AND dst_id = ?) OR (src_id = ? AND dst_id = ?) LIMIT 1');
  /**
   * A record's neighbours as a check reads them; awaiting: a long source neighbour whose digest isn't written (or is out
   * of date) yet, so the record must be looked at again once it is (a long derived record never gets one: it drops out).
   */
  const neighboursOf = (c: CheckedRecord): { related: CheckedRecord[]; awaiting: boolean } => {
    const out: CheckedRecord[] = [];
    let awaiting = false;
    for (const n of relatedOf.all(c.id, REVIEW_LIMITS.relatedSim, ...cond.args, REVIEW_LIMITS.relatedMax * 3) as (CheckedRecord & { len: number; kind: string })[]) {
      if (out.length >= REVIEW_LIMITS.relatedMax) break;
      const { len, kind, ...plain } = n;
      const r = len <= REVIEW_LIMITS.readChars ? plain : (digestOfLong.get(n.id, REVIEW_LIMITS.readChars, ...dg.args) as CheckedRecord | undefined);
      if (!r) {
        if (kind === 'source') awaiting = true;
        continue;
      }
      if (r.id === c.id || out.some((o) => o.id === r.id)) continue;
      if (r.id !== n.id && linked.get(c.id, r.id, r.id, c.id)) continue; // a digest built from or into the record
      out.push(r);
    }
    return { related: out, awaiting };
  };
  // Checks waiting in the queue, by what each will compare (its records as they were queued).
  const waiting = (db.prepare("SELECT params FROM work_items WHERE task = ? AND status = 'pending'").all(CONFLICTS_TASK) as { params: string | null }[])
    .map((w) => (w.params ? ((JSON.parse(w.params) as { pair_fp?: Record<string, string> }).pair_fp ?? null) : null))
    .filter((fp): fp is Record<string, string> => !!fp);
  const body = db.prepare('SELECT title, body_md FROM records WHERE id = ?');
  const textOf = (id: string) => {
    const r = body.get(id) as { title: string; body_md: string } | undefined;
    return r ? `${r.title}\n${r.body_md}` : '';
  };
  // Fewer per run while checks rarely find anything.
  const perRun = (emptyShare(db, CONFLICTS_TASK) ?? 0) >= REVIEW_LIMITS.lowYieldShare ? Math.ceil(REVIEW_LIMITS.checksPerRun / 2) : REVIEW_LIMITS.checksPerRun;
  const queued: string[] = [];
  db.transaction(() => {
    for (const c of candidates) {
      if (queued.length >= perRun) break;
      const { related, awaiting } = neighboursOf(c);
      consider(c, related);
      // Whatever was done with it now, it is due again until that neighbour's digest is there to compare.
      if (awaiting) conflictCheckDue(db, c.id);
    }
  })();
  return queued;

  /** Queues a check of c against these neighbours, or remembers why none is needed. */
  function consider(c: CheckedRecord & { basis: string | null }, related: CheckedRecord[]): void {
    // The check's basis: the record and each neighbour as the writer sees them, so a new or
    // changed neighbour (or a changed title) is compared too.
    const basis = `d:${sha256hex(JSON.stringify([checkedAs(c), related.map((r) => [r.id, checkedAs(r)]).sort()]))}`;
    if (c.basis === basis) {
      settled.run(c.id);
      return;
    }
    // A basis from before dates were read still holds if it matches as read then and no record in it can have had its
    // date changed since: only Calendar changes a record's date after it is created (calendar.ts). It is moved to the
    // dated form rather than checked again.
    if (c.basis && !c.basis.startsWith('d:') && c.source !== 'gcal' && related.every((r) => r.source !== 'gcal')
      && c.basis === sha256hex(JSON.stringify([checkedAsUndated(c), related.map((r) => [r.id, checkedAsUndated(r)]).sort()]))) {
      db.prepare('UPDATE conflict_checks SET basis = ? WHERE record_id = ?').run(basis, c.id);
      settled.run(c.id);
      return;
    }
    // Nothing to compare: remembered now, so it isn't reconsidered until something changes.
    if (related.length === 0) {
      markChecked(db, c.id, basis);
      settled.run(c.id);
      return;
    }
    // Each record as compared (checkedAs), for knowing later which pairs a check covered.
    const pairFp: Record<string, string> = Object.fromEntries([c, ...related].map((r) => [r.id, checkedAs(r)]));
    const others = related.map((r) => ({ id: r.id, fp: pairFp[r.id]! }));
    // Already compared with every one of these, all unchanged (its own earlier check, or another record's that
    // included them): remembered as checked, nothing queued.
    if (pairsCompared(db, c.id, pairFp[c.id]!, others)) {
      markChecked(db, c.id, basis);
      settled.run(c.id);
      return;
    }
    // A queued check (of a neighbour, say) already compares them all as they are: left to it, reconsidered after.
    if (waiting.some((w) => [c.id, ...related.map((r) => r.id)].every((id) => w[id] === pairFp[id]))) return;
    // The screen: nothing that could contradict on one side or the other (no fact in the record, or none in any
    // neighbour) is remembered as checked, unless it is one of the screen's audits.
    let screen: 'audit' | undefined;
    if (!FACTS.test(textOf(c.id)) || !related.some((r) => FACTS.test(textOf(r.id)))) {
      if (!screenAudits(c.id, basis)) {
        markChecked(db, c.id, basis);
        settled.run(c.id);
        logScreen(db, CONFLICTS_TASK, c.id, 'skipped');
        return;
      }
      screen = 'audit';
      logScreen(db, CONFLICTS_TASK, c.id, 'audit');
    }
    queued.push(createWorkItem(db, CONFLICTS_TASK, [c.id, ...related.map((r) => r.id)], false, { record_id: c.id, basis, pair_fp: pairFp, ...(screen ? { screen } : {}) }));
    settled.run(c.id); // its check queued (withdrawn again, it is due again)
    waiting.push(pairFp);
  }
}

/**
 * After a contradiction report is stored: the record counts as checked against what it was given
 * (unless an input changed meanwhile), and a report that found none is archived (nothing to review).
 */
export function afterConflicts(db: DB, params: Record<string, unknown>, title: string, resultId: string): void {
  const stale = (db.prepare('SELECT stale FROM records WHERE id = ?').get(resultId) as { stale: number } | undefined)?.stale === 1;
  if (typeof params.record_id === 'string' && typeof params.basis === 'string' && !stale) markChecked(db, params.record_id, params.basis);
  // Every two of its records were compared, as they were queued (unless one changed while it was written).
  if (!stale && params.pair_fp && typeof params.pair_fp === 'object') markPairs(db, params.pair_fp as Record<string, string>);
  // Written from records that changed meanwhile: its record is checked again, however long ago it changed.
  if (stale) conflictCheckDue(db, params.record_id);
  if (/^no contradictions\b/i.test(title.trim())) db.prepare("UPDATE records SET lifecycle_state = 'archived' WHERE id = ?").run(resultId);
}
