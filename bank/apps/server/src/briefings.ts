import { synthesisReadSql } from './agents.js';
import { listCommitments, type CommitmentRow } from './commitments.js';
import type { DB } from './db/db.js';
import { OWNER_APP } from './memory.js';
import { addEdge, getRecords, markPrivateContext, supersedeLink, type RecordRow } from './records.js';
import { listWatches } from './watches.js';
import { nowIso } from './util.js';
import { wallTime, zonedDate, zonedToUtc } from './cron.js';
import { commitmentStateHash, createWorkItem, recordFingerprint, withdrawInvalidPending } from './work.js';

// The morning briefing and the weekly review (playbooks/briefing.md): ChatGPT writes them through the
// work queue from what changed (records added or changed since the last one, long ones as their
// digests), the open commitments due soon and the watched questions. Queued by the built-in Morning briefing and Weekly
// review schedules (scheduler.ts: at 06:00 in the bank's time zone, the weekly one on Mondays, both changeable in
// Operations → Schedules), only when something changed. Each new one supersedes the previous one of its kind; Today
// shows the latest. (scheduleBriefings, by a fixed UTC hour, is the earlier way, kept for its tests.)

export const BRIEFING_TASK = 'briefing';

export const BRIEFING_LIMITS = {
  /** Queued from this hour (UTC; 10:00 is 6 am in New York), picked up by the next scheduled ChatGPT run. */
  hourUtc: Number(process.env.TB_BRIEFING_HOUR_UTC ?? 10),
  morningInputs: 20,
  weeklyInputs: 40,
};

type Kind = 'morning' | 'weekly';

function pendingOrDone(db: DB, kind: Kind, key: string): boolean {
  return !!db
    .prepare(`SELECT 1 FROM work_items WHERE task = ? AND status IN ('pending', 'done') AND json_extract(params, '$.kind') = ? AND json_extract(params, '$.key') = ? LIMIT 1`)
    .get(BRIEFING_TASK, kind, key);
}

function pendingFor(db: DB, kind: Kind, key: string): boolean {
  return !!db
    .prepare(`SELECT 1 FROM work_items WHERE task = ? AND status = 'pending' AND json_extract(params, '$.kind') = ? AND json_extract(params, '$.key') = ? LIMIT 1`)
    .get(BRIEFING_TASK, kind, key);
}

/** The inputs: source records changed since `since` that scheduled syntheses may read, long ones as their digest. */
function inputs(db: DB, since: string, limit: number): string[] {
  const cond = synthesisReadSql('r');
  // Only a digest the briefing may use stands in for its record (active, not stale: its record changed since, not rejected,
  // readable by scheduled work);
  // otherwise the record itself goes in, so one unusable digest never withdraws the whole briefing.
  const dcond = synthesisReadSql('dr');
  const rows = db
    .prepare(
      `SELECT r.id, length(r.body_md) AS len, dr.id AS digest FROM records r LEFT JOIN digests d ON d.record_id = r.id
       LEFT JOIN records dr ON dr.id = d.digest_record_id AND dr.lifecycle_state = 'active' AND dr.stale = 0 AND ${dcond.sql}
       WHERE r.kind = 'source' AND r.lifecycle_state = 'active' AND r.is_fixture = 0 AND r.updated_at >= ? AND ${cond.sql}
       ORDER BY r.importance DESC, r.updated_at DESC LIMIT ?`,
    )
    .all(...dcond.args, since, ...cond.args, limit) as { id: string; len: number; digest: string | null }[];
  return [...new Set(rows.map((r) => (r.len > 20_000 && r.digest ? r.digest : r.id)))];
}

/** The records a commitment shown in a briefing depends on: its source, the reading, what it cites. */
function commitmentDeps(c: CommitmentRow): string[] {
  return [c.source_record_id, ...(c.result_record_id ? [c.result_record_id] : []), ...(JSON.parse(c.cites || '[]') as string[])];
}

function synthesisReadable(db: DB, ids: string[]): boolean {
  const unique = [...new Set(ids)];
  const cond = synthesisReadSql('r');
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND ${cond.sql}`).get(JSON.stringify(unique), ...cond.args) as { n: number }).n;
  return n === unique.length;
}

/** Queues one briefing for its period (kind, key: the day it is for, since: the start of what it covers), if something changed. */
function queueBriefing(db: DB, kind: Kind, key: string, day: string, since: string, now: Date, until?: string, opts: { rebuild?: boolean } = {}): string | null {
  // A rebuild (QC392-3) is for a period that has a briefing already: refused only while one for it is still queued.
  if (opts.rebuild ? pendingFor(db, kind, key) : pendingOrDone(db, kind, key)) return null;
  const ids = inputs(db, since, kind === 'weekly' ? BRIEFING_LIMITS.weeklyInputs : BRIEFING_LIMITS.morningInputs);
  if (!ids.length) return null; // a quiet day: nothing to brief
  const soon = new Date(now.getTime() + (kind === 'weekly' ? 7 : 2) * 86400_000).toISOString().slice(0, 10);
  // Context the writer is told about, by what the owner's apps may read.
  // Only commitments whose records scheduled work may read in full (else the item would be withdrawn).
  // Paged until 40 are found: commitments of records rejected since are passed over, never take the places. Open ones
  // come soonest due first, undated last, so the first one past the window ends the search.
  const due: CommitmentRow[] = [];
  for (let offset = 0, past = false; due.length < 40 && !past; offset += 200) {
    const page = listCommitments(db, { kind: 'commitment', status: 'open', limit: 200, offset }, OWNER_APP);
    for (const c of page) {
      if (!c.due_date || c.due_date > soon) {
        past = true;
        break;
      }
      // Not one held (what it says may be unverified) or one whose records apps couldn't read.
      if (c.held !== 1 && synthesisReadable(db, commitmentDeps(c))) due.push(c);
      if (due.length >= 40) break;
    }
    if (page.length < 200) break;
  }
  const commitments = due.map((c) => ({ text: c.text, who: c.who, due_date: c.due_date, record_id: c.source_record_id }));
  // What those commitments came from: a limited connection gets the briefing only if it may read all
  // of it (work.ts withinLimits), and the briefing cites it (afterBriefing), so its lineage holds.
  // Each watch's count comes from its hits: those records are dependencies too (a connection that may
  // not read them doesn't learn how many there were).
  // Every hit of the period counted (up to 500), each a dependency, not only the 20 a screen lists.
  const watched = listWatches(db, OWNER_APP, { since, limit: 500 }).map((w) => ({ w, hits: w.hits.filter((h) => synthesisReadable(db, [h.record_id])) }));
  const watches = watched.map(({ w, hits }) => ({ question: w.question, found: hits.length }));
  const deps = [...new Set([...due.flatMap(commitmentDeps), ...watched.flatMap(({ hits }) => hits.map((h) => h.record_id))])].filter((id) => !ids.includes(id));
  // Which watches and hits the counts came from, kept with the work (not shown to the writer) so the
  // briefing's dependencies can always be told.
  const watch_snapshot = watched.map(({ w, hits }) => ({ id: w.id, hits: hits.map((h) => h.record_id) }));
  // What it shows beyond its inputs, as it is now: a change to any of it makes the queued briefing out of date (work.ts).
  const commitments_fp = Object.fromEntries(due.map((c) => [c.id, commitmentStateHash(c)]));
  const deps_fp = Object.fromEntries([...getRecords(db, deps).values()].map((r) => [r.id, recordFingerprint(r)]));
  return createWorkItem(db, BRIEFING_TASK, ids, false, { kind, key, date: day, since, ...(until ? { until } : {}), commitments, watches, deps, watch_snapshot, commitments_fp, deps_fp });
}

/** Queues today's morning briefing and, on Mondays, the weekly review, when due and something changed. */
export function scheduleBriefings(db: DB, now = new Date()): string[] {
  if (now.getUTCHours() < BRIEFING_LIMITS.hourUtc) return [];
  const day = now.toISOString().slice(0, 10);
  return db.transaction(() => {
    // Pending work a worker would only withdraw (an input deleted or rejected since) no longer holds its place in the queue;
    // a briefing withdrawn is rebuilt for its own period in the same transaction.
    withdrawInvalidPending(db, BRIEFING_TASK);
    return [
      queueBriefing(db, 'morning', day, day, new Date(now.getTime() - 86400_000).toISOString(), now),
      now.getUTCDay() === 1 ? queueBriefing(db, 'weekly', day, day, new Date(now.getTime() - 7 * 86400_000).toISOString(), now) : null,
    ].filter((x): x is string => !!x);
  })();
}

/**
 * The scheduled briefing (scheduler.ts: the built-in Morning briefing and Weekly review schedules): queued for the day
 * the run fell due on in the bank's time zone, covering the day (or week) before it, when something changed. Returns the
 * work item, or null when there was nothing to brief or it is already queued or done.
 */
export function queueScheduledBriefing(db: DB, kind: Kind, dueMs: number, timeZone: string, now = new Date()): string | null {
  const day = zonedDate(dueMs, timeZone);
  // From the same wall-clock time a day (or a week) before, in the bank's zone: across a clock change that is 23 or 25
  // hours, so consecutive briefings meet with no gap (QC383-8). And from the last one queued, if that was longer ago
  // (one missed while TensorBank was down), so nothing falls between them.
  const w = wallTime(dueMs, timeZone);
  const back = new Date(Date.UTC(w.year, w.month - 1, w.day - (kind === 'weekly' ? 7 : 1), 12));
  let since = zonedToUtc({ year: back.getUTCFullYear(), month: back.getUTCMonth() + 1, day: back.getUTCDate(), hour: w.hour, minute: w.minute }, timeZone);
  const last = db
    .prepare(`SELECT json_extract(params, '$.until') AS until FROM work_items WHERE task = ? AND json_extract(params, '$.kind') = ? AND json_extract(params, '$.until') IS NOT NULL ORDER BY created_at DESC LIMIT 1`)
    .get(BRIEFING_TASK, kind) as { until: string | null } | undefined;
  const lastUntil = last?.until ? Date.parse(last.until) : NaN;
  const furthest = dueMs - (kind === 'weekly' ? 14 : 3) * 86400_000;
  if (Number.isFinite(lastUntil) && lastUntil < since && lastUntil >= furthest) since = lastUntil;
  return db.transaction(() => {
    withdrawInvalidPending(db, BRIEFING_TASK);
    return queueBriefing(db, kind, day, day, new Date(since).toISOString(), now, new Date(dueMs).toISOString());
  })();
}

/**
 * Rebuilds a briefing withdrawn because its records changed (work.ts), for the same period it was queued for: a
 * Monday's weekly review whose input changed on Tuesday is still that week's review, written from the records as
 * they are now. Nothing is queued if that period has no records left to brief.
 */
export function requeueBriefing(db: DB, params: Record<string, unknown>, now = new Date()): string | null {
  // Replacing a queued one (its own was just withdrawn): only another queued one stands in its way, never a briefing
  // already written for the period (a rebuild's: QC393-2).
  if (typeof params.key !== 'string' || typeof params.since !== 'string') return null;
  return queueBriefing(db, params.kind === 'weekly' ? 'weekly' : 'morning', params.key, typeof params.date === 'string' ? params.date : params.key, params.since, now, typeof params.until === 'string' ? params.until : undefined, { rebuild: true });
}

/**
 * A briefing written already, rebuilt for its own period from the records as they are now (a record's Used by:
 * dependents.ts). 'queued_already' while one for that period waits; null when the period has nothing left to brief.
 */
export function rebuildBriefing(db: DB, params: Record<string, unknown>, now = new Date()): string | 'queued_already' | null {
  if (typeof params.key !== 'string' || typeof params.since !== 'string') return null;
  const kind = params.kind === 'weekly' ? 'weekly' : 'morning';
  if (pendingFor(db, kind, params.key)) return 'queued_already';
  return queueBriefing(db, kind, params.key, typeof params.date === 'string' ? params.date : params.key, params.since, now, typeof params.until === 'string' ? params.until : undefined, { rebuild: true });
}
/**
 * After a briefing is stored (inside submitResult's transaction): it cites the records its commitments
 * came from, is for the owner's own apps only (it repeats the watched questions), and replaces the
 * previous one of its kind.
 */
export function afterBriefing(db: DB, params: Record<string, unknown>, resultId: string): void {
  const kind = params.kind === 'weekly' ? 'weekly-review' : 'briefing';
  db.prepare('UPDATE records SET type = ? WHERE id = ?').run(kind, resultId);
  // Every dependency was checked readable in this transaction (work.ts depsLost), so each edge is made.
  for (const dep of Array.isArray(params.deps) ? (params.deps as string[]) : []) addEdge(db, resultId, dep, 'cites', { origin: 'system' });
  // Private context too: a limited app can't be shown watched questions (watches.ts listWatches).
  markPrivateContext(db, resultId);
  // The newest period stays current: an older day's briefing finished late is stored superseded by the newer one, not
  // in its place. A briefing's period is its work item's params.key (the day it was for).
  const period = String(params.key ?? params.date ?? '');
  const periodOf = db.prepare("SELECT COALESCE(json_extract(params, '$.key'), json_extract(params, '$.date'), '') AS p FROM work_items WHERE result_record_id = ? LIMIT 1");
  const prev = db.prepare("SELECT id FROM records WHERE type = ? AND kind = 'derived' AND lifecycle_state = 'active' AND id <> ?").all(kind, resultId) as { id: string }[];
  for (const p of prev) {
    const theirs = String((periodOf.get(p.id) as { p: string } | undefined)?.p ?? '');
    if (theirs && period && theirs > period) {
      db.prepare("UPDATE records SET lifecycle_state = 'superseded', updated_at = ? WHERE id = ?").run(nowIso(), resultId);
      supersedeLink(db, p.id, resultId);
      return;
    }
  }
  for (const p of prev) {
    db.prepare("UPDATE records SET lifecycle_state = 'superseded', updated_at = ? WHERE id = ?").run(nowIso(), p.id);
    supersedeLink(db, resultId, p.id);
  }
}

/** The latest morning briefing and weekly review, for Today. */
export function latestBriefings(db: DB): { morning: Pick<RecordRow, 'id' | 'title' | 'body_md' | 'created_at' | 'review_state'> | null; weekly: Pick<RecordRow, 'id' | 'title' | 'created_at'> | null; pending: boolean } {
  const one = (type: string) =>
    // Not one the owner rejected (QC342-3): Today shows the latest it didn't, dated as it is. Each new briefing supersedes
    // the one before (afterBriefing), so the one before a rejected one is superseded, and still shown (QC343-2); one
    // archived or being deleted is not. The current one first; then by the period each was for (its work item's key: an
    // older day's briefing finished late is stored superseded, and never outranks a newer day's).
    db.prepare(
      `SELECT r.id, r.title, r.body_md, r.created_at, r.review_state FROM records r
         LEFT JOIN work_items w ON w.result_record_id = r.id AND w.task = ?
        WHERE r.type = ? AND r.kind = 'derived' AND r.lifecycle_state IN ('active', 'superseded') AND r.review_state <> 'rejected'
        ORDER BY r.lifecycle_state = 'active' DESC, COALESCE(json_extract(w.params, '$.key'), json_extract(w.params, '$.date'), substr(r.created_at, 1, 10)) DESC, r.created_at DESC LIMIT 1`,
    ).get(BRIEFING_TASK, type) as
      | Pick<RecordRow, 'id' | 'title' | 'body_md' | 'created_at' | 'review_state'>
      | undefined;
  const pending = !!db.prepare("SELECT 1 FROM work_items WHERE task = ? AND status = 'pending' LIMIT 1").get(BRIEFING_TASK);
  return { morning: one('briefing') ?? null, weekly: one('weekly-review') ?? null, pending };
}
