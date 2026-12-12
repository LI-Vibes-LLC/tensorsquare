import { audit } from './audit.js';
import type { DB } from './db/db.js';
import { getRecord, RecordError, setReviewState } from './records.js';
import { findSecrets } from './secrets.js';
import { nowIso, sha256hex } from './util.js';
import { anyRecordGone, deletedSince, workRecords } from './work.js';

// What the AI work yields (Build 2): per task and per connection, what was done, found nothing, set aside (and why),
// withdrawn (and why), rejected, and how long it waited; what the cheap screens skipped and what their audits found;
// the owner's daily spot check of AI results; and runs of work as each connection did them. Counts only: nothing here
// shows a record's text but the spot check, to the owner.

export const YIELD_LIMITS = {
  /** Results the owner is shown to check each day. */
  spotPerDay: 5,
  /** AI results written within this many days are candidates for a spot check. */
  spotWindowDays: 30,
  spotExcerptChars: 600,
  /** A gap this long between a connection's submissions or holds starts a new run. */
  runGapMs: 30 * 60_000,
  runsShown: 12,
  noteMax: 2000,
  /** Recent results a task's empty share is read from (emptyShare). */
  shareOf: 40,
};

/** Withdrawn work's reasons, as set where it is withdrawn (work_items.cancel_reason), in words. */
export const CANCEL_REASONS: Record<string, string> = {
  input_changed: 'a record it was given changed',
  input_lost: 'a record it was given went (deleted, rejected, unreadable)',
  duplicate: 'already covered by other work',
  too_long: 'a record too long to read whole',
  replaced: 'asked for again, current',
  bot_removed: 'its bot was removed or disabled',
  owner: 'withdrawn by the owner',
  expired: 'expired',
  project_renamed: 'its project was renamed',
  profile_removed: 'its voice profile was removed',
  watch_stopped: 'its watch was stopped',
  eval_withdrawn: 'its evaluation was withdrawn',
  invalid: "couldn't be stored as asked",
};

export interface TaskYield {
  task: string;
  queued: number;
  done: number;
  /** Results that found nothing (a check with no contradictions, a reading with no items); null where not judged. */
  empty: number | null;
  /** Done results whose outcome is known (empty or not): the share that found nothing is of these. */
  judged: number;
  held: number;
  held_by: Record<string, number>;
  cancelled: number;
  cancelled_by: Record<string, number>;
  rejected: number;
  /** Hours from queued to done, the middle one. */
  wait_hours: number | null;
  pending: number;
  spot: { right: number; wrong: number };
}

export interface ConnectionYield {
  principal_id: string;
  name: string;
  accepted: number;
  rejected: number;
  held: number;
  tasks: string[];
}

export interface ScreenYield {
  task: string;
  skipped: number;
  audited: number;
  /** Audits done, and how many of them found something (what the screen would have missed). */
  audits_done: number;
  audits_found: number;
}

export interface WorkRun {
  principal_id: string;
  name: string;
  started_at: string;
  ended_at: string;
  accepted: number;
  rejected: number;
  held: number;
  tasks: string[];
  notes: string[];
}

export interface YieldReport {
  since: string;
  days: number;
  tasks: TaskYield[];
  connections: ConnectionYield[];
  screens: ScreenYield[];
  runs: WorkRun[];
  cancel_reasons: Record<string, string>;
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function workYield(db: DB, days = 30, nowMs = Date.now()): YieldReport {
  const since = new Date(nowMs - days * 86400_000).toISOString();
  const tasks = new Map<string, TaskYield>();
  const t = (task: string): TaskYield => {
    let y = tasks.get(task);
    if (!y) {
      y = { task, queued: 0, done: 0, empty: null, judged: 0, held: 0, held_by: {}, cancelled: 0, cancelled_by: {}, rejected: 0, wait_hours: null, pending: 0, spot: { right: 0, wrong: 0 } };
      tasks.set(task, y);
    }
    return y;
  };
  // Fixtures (the demo's) are left out throughout.
  for (const r of db.prepare('SELECT task, COUNT(*) AS n FROM work_items WHERE is_fixture = 0 AND created_at >= ? GROUP BY task').all(since) as { task: string; n: number }[]) t(r.task).queued = r.n;
  const waits = new Map<string, number[]>();
  for (const r of db
    .prepare("SELECT task, result_empty, (julianday(completed_at) - julianday(created_at)) * 24 AS h FROM work_items WHERE is_fixture = 0 AND status = 'done' AND completed_at >= ?")
    .all(since) as { task: string; result_empty: number | null; h: number | null }[]) {
    const y = t(r.task);
    y.done++;
    if (r.result_empty !== null) {
      y.empty = (y.empty ?? 0) + r.result_empty;
      y.judged++;
    }
    if (r.h !== null) {
      const hs = waits.get(r.task);
      if (hs) hs.push(r.h);
      else waits.set(r.task, [r.h]);
    }
  }
  for (const [task, hs] of waits) t(task).wait_hours = Math.round((median(hs) ?? 0) * 10) / 10;
  // Counted when it was withdrawn (cancelled_at), not when the item was last touched.
  for (const r of db
    .prepare("SELECT task, COALESCE(cancel_reason, 'unknown') AS reason, COUNT(*) AS n FROM work_items WHERE is_fixture = 0 AND status = 'cancelled' AND COALESCE(cancelled_at, updated_at) >= ? GROUP BY 1, 2")
    .all(since) as { task: string; reason: string; n: number }[]) {
    const y = t(r.task);
    y.cancelled += r.n;
    y.cancelled_by[r.reason] = r.n;
  }
  for (const r of db.prepare('SELECT task, code, COUNT(*) AS n FROM work_holds WHERE at >= ? GROUP BY 1, 2').all(since) as { task: string; code: string; n: number }[]) {
    const y = t(r.task);
    y.held += r.n;
    y.held_by[r.code] = r.n;
  }
  for (const r of db
    .prepare("SELECT w.task, COUNT(*) AS n FROM work_submissions s JOIN work_items w ON w.id = s.work_item_id WHERE s.outcome = 'rejected' AND s.created_at >= ? AND w.is_fixture = 0 GROUP BY w.task")
    .all(since) as { task: string; n: number }[]) t(r.task).rejected = r.n;
  for (const r of db.prepare("SELECT task, COUNT(*) AS n FROM work_items WHERE is_fixture = 0 AND status = 'pending' GROUP BY task").all() as { task: string; n: number }[]) t(r.task).pending = r.n;
  for (const r of db.prepare("SELECT COALESCE(task, 'other') AS task, verdict, COUNT(*) AS n FROM spot_checks WHERE at >= ? AND verdict <> 'skip' GROUP BY 1, 2").all(since) as { task: string; verdict: 'right' | 'wrong'; n: number }[]) {
    t(r.task).spot[r.verdict] = r.n;
  }

  const names = new Map((db.prepare('SELECT id, name FROM principals').all() as { id: string; name: string }[]).map((p) => [p.id, p.name]));
  const conns = new Map<string, ConnectionYield>();
  const c = (id: string): ConnectionYield => {
    let y = conns.get(id);
    if (!y) {
      y = { principal_id: id, name: names.get(id) ?? 'a removed connection', accepted: 0, rejected: 0, held: 0, tasks: [] };
      conns.set(id, y);
    }
    return y;
  };
  for (const r of db
    .prepare("SELECT s.principal_id, s.outcome, w.task, COUNT(*) AS n FROM work_submissions s JOIN work_items w ON w.id = s.work_item_id WHERE s.created_at >= ? AND w.is_fixture = 0 AND s.outcome IN ('accepted', 'rejected') GROUP BY 1, 2, 3")
    .all(since) as { principal_id: string; outcome: 'accepted' | 'rejected'; task: string; n: number }[]) {
    const y = c(r.principal_id);
    y[r.outcome] += r.n;
    if (!y.tasks.includes(r.task)) y.tasks.push(r.task);
  }
  for (const r of db.prepare('SELECT principal_id, COUNT(*) AS n FROM work_holds WHERE at >= ? AND principal_id IS NOT NULL GROUP BY 1').all(since) as { principal_id: string; n: number }[]) c(r.principal_id).held += r.n;

  const screens = new Map<string, ScreenYield>();
  for (const r of db.prepare('SELECT task, outcome, COUNT(*) AS n FROM screen_log WHERE at >= ? GROUP BY 1, 2').all(since) as { task: string; outcome: 'skipped' | 'audit'; n: number }[]) {
    const s = screens.get(r.task) ?? { task: r.task, skipped: 0, audited: 0, audits_done: 0, audits_found: 0 };
    if (r.outcome === 'skipped') s.skipped = r.n;
    else s.audited = r.n;
    screens.set(r.task, s);
  }
  for (const r of db
    .prepare("SELECT task, COUNT(*) AS n, SUM(result_empty = 0) AS found FROM work_items WHERE status = 'done' AND json_valid(params) AND json_extract(params, '$.screen') = 'audit' AND completed_at >= ? GROUP BY task")
    .all(since) as { task: string; n: number; found: number | null }[]) {
    const s = screens.get(r.task) ?? { task: r.task, skipped: 0, audited: 0, audits_done: 0, audits_found: 0 };
    s.audits_done = r.n;
    s.audits_found = r.found ?? 0;
    screens.set(r.task, s);
  }

  return {
    since,
    days,
    tasks: [...tasks.values()].sort((a, b) => b.queued + b.done - (a.queued + a.done) || a.task.localeCompare(b.task)),
    connections: [...conns.values()].sort((a, b) => b.accepted - a.accepted),
    screens: [...screens.values()],
    runs: workRuns(db, since, names),
    cancel_reasons: CANCEL_REASONS,
  };
}

/**
 * Runs of work, as each connection did them: its submissions and holds, a run ending at a gap of half an hour, newest
 * first, with any note the worker left on it (tensorbank_report_run).
 */
export function workRuns(db: DB, since: string, names = new Map<string, string>()): WorkRun[] {
  const events = db
    .prepare(
      `SELECT s.principal_id AS who, s.created_at AS at, s.outcome AS kind, w.task FROM work_submissions s JOIN work_items w ON w.id = s.work_item_id
        WHERE s.created_at >= ? AND w.is_fixture = 0 AND s.outcome IN ('accepted', 'rejected')
       UNION ALL
       SELECT principal_id, at, 'held', task FROM work_holds WHERE at >= ? AND principal_id IS NOT NULL
       ORDER BY who, at`,
    )
    .all(since, since) as { who: string; at: string; kind: 'accepted' | 'rejected' | 'held'; task: string }[];
  const runs: WorkRun[] = [];
  let cur: WorkRun | null = null;
  for (const e of events) {
    if (!cur || cur.principal_id !== e.who || Date.parse(e.at) - Date.parse(cur.ended_at) > YIELD_LIMITS.runGapMs) {
      cur = { principal_id: e.who, name: names.get(e.who) ?? 'a removed connection', started_at: e.at, ended_at: e.at, accepted: 0, rejected: 0, held: 0, tasks: [], notes: [] };
      runs.push(cur);
    }
    cur.ended_at = e.at;
    cur[e.kind]++;
    if (!cur.tasks.includes(e.task)) cur.tasks.push(e.task);
  }
  // A note belongs to the run of its connection it was left during, or just after (within the gap).
  for (const n of db.prepare('SELECT principal_id, summary, at FROM worker_notes WHERE at >= ? ORDER BY at').all(since) as { principal_id: string; summary: string; at: string }[]) {
    const run = runs.find((r) => r.principal_id === n.principal_id && n.at >= r.started_at && Date.parse(n.at) - Date.parse(r.ended_at) <= YIELD_LIMITS.runGapMs);
    if (run) run.notes.push(n.summary);
    else runs.push({ principal_id: n.principal_id, name: names.get(n.principal_id) ?? 'a removed connection', started_at: n.at, ended_at: n.at, accepted: 0, rejected: 0, held: 0, tasks: [], notes: [n.summary] });
  }
  return runs.sort((a, b) => b.ended_at.localeCompare(a.ended_at)).slice(0, YIELD_LIMITS.runsShown);
}

/**
 * The records a connection's recent work was given (its run, as the note describes it): the inputs of the items it was
 * handed (work.next), submitted for or set aside within the last day.
 */
function runInputs(db: DB, principalId: string, sinceIso: string): string[] {
  const ids = new Set<string>();
  const handed = db.prepare("SELECT detail FROM audit_log WHERE actor = ? AND action = 'work.next' AND at >= ?").all(principalId, sinceIso) as { detail: string | null }[];
  const items = new Set<string>();
  for (const h of handed) {
    try {
      const list = (JSON.parse(h.detail ?? '{}') as { items?: unknown }).items;
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') items.add(id);
    } catch {
      // an unreadable entry names nothing
    }
  }
  for (const r of db.prepare('SELECT work_item_id AS id FROM work_submissions WHERE principal_id = ? AND created_at >= ? UNION SELECT work_item_id FROM work_holds WHERE principal_id = ? AND at >= ?').all(principalId, sinceIso, principalId, sinceIso) as { id: string }[]) items.add(r.id);
  // Each item's inputs, every record its params name (a previous index, a catalog: work.ts workRecords), and its result.
  const row = db.prepare('SELECT input_record_ids, params, result_record_id FROM work_items WHERE id = ?');
  for (const id of items) {
    const w = row.get(id) as { input_record_ids: string; params: string | null; result_record_id: string | null } | undefined;
    if (!w) continue;
    for (const r of workRecords(w)) ids.add(r);
    if (w.result_record_id) ids.add(w.result_record_id);
  }
  return [...ids];
}

/**
 * When a connection's current run began: its activity (work handed to it, submitted, set aside) followed back from now
 * while no gap is longer than YIELD_LIMITS.runGapMs; null with no activity within that gap (no run to report on).
 */
function runStart(db: DB, principalId: string, nowMs: number): string | null | 'unbounded' {
  // Read back a page at a time until the gap that began the run is found; a run longer than RUN_EVENTS_MAX events
  // can't be bounded, so is reported as such (and no note is kept for it).
  const page = db.prepare(
    `SELECT at FROM (
       SELECT at FROM audit_log WHERE actor = @p AND action = 'work.next' AND at < @before
       UNION ALL SELECT created_at FROM work_submissions WHERE principal_id = @p AND created_at < @before
       UNION ALL SELECT at FROM work_holds WHERE principal_id = @p AND at < @before)
     ORDER BY at DESC LIMIT 1000`,
  );
  let start: string | null = null;
  let last = nowMs;
  let before = '9999';
  for (let read = 0; read < RUN_EVENTS_MAX; ) {
    const times = (page.all({ p: principalId, before }) as { at: string }[]).map((r) => r.at);
    if (!times.length) return start;
    for (const at of times) {
      if (last - Date.parse(at) > YIELD_LIMITS.runGapMs) return start;
      start = at;
      last = Date.parse(at);
    }
    read += times.length;
    before = times.at(-1)!;
  }
  return 'unbounded';
}

/** Events of one run read back, at most, to find where it began (runStart). */
const RUN_EVENTS_MAX = 100_000;

/**
 * A worker's own account of a run (tensorbank_report_run), kept for the owner beside the run it describes. It may quote
 * anything the run worked from, so it is kept only for a run under way (activity within the last half hour), and only
 * if nothing was deleted since that run began (deletedSince): a purge or a voice deletion clears notes already written
 * (deletion.ts, voice.ts), and a note written after one could quote what went. Its records (deps) are kept too.
 */
export function reportRun(db: DB, principalId: string, summary: string, nowMs = Date.now()): { status: 'saved' } | { status: 'rejected'; error: string } {
  const text = summary.trim().slice(0, YIELD_LIMITS.noteMax);
  if (!text) return { status: 'rejected', error: 'Say what the run did, in a few lines.' };
  if (findSecrets(text).length) return { status: 'rejected', error: 'The note must not contain a password, key or token.' };
  return db
    .transaction(() => {
      const start = runStart(db, principalId, nowMs);
      if (!start) return { status: 'rejected' as const, error: 'There is no run under way to report on (no work in the last half hour).' };
      if (start === 'unbounded') return { status: 'rejected' as const, error: 'This run is too long to tell what it worked from, so the note is not kept.' };
      if (deletedSince(db, start)) return { status: 'rejected' as const, error: 'Something was deleted during this run, so the note is not kept.' };
      const deps = runInputs(db, principalId, start);
      if (anyRecordGone(db, deps)) return { status: 'rejected' as const, error: 'A record this run worked from has been deleted since, so the note is not kept.' };
      db.prepare('INSERT INTO worker_notes (principal_id, summary, at, deps) VALUES (?, ?, ?, ?)').run(principalId, text, nowIso(), JSON.stringify(deps));
      audit(db, { actor: principalId, action: 'work.report', outcome: 'ok', detail: { chars: text.length, records: deps.length } });
      return { status: 'saved' as const };
    })
    .immediate();
}

/**
 * The share of a task's recent results that found nothing (null with too few to say): a schedule queues less of work
 * that rarely yields (review.ts, commitments.ts).
 */
export function emptyShare(db: DB, task: string): number | null {
  const rows = db
    .prepare("SELECT result_empty FROM work_items WHERE task = ? AND status = 'done' AND result_empty IS NOT NULL AND is_fixture = 0 ORDER BY completed_at DESC LIMIT ?")
    .all(task, YIELD_LIMITS.shareOf) as { result_empty: number }[];
  if (rows.length < YIELD_LIMITS.shareOf / 2) return null;
  return rows.reduce((n, r) => n + r.result_empty, 0) / rows.length;
}

/** What a cheap screen did with a record: skipped it, or let it through as one of its audits (screen_log). */
export function logScreen(db: DB, task: string, recordId: string, outcome: 'skipped' | 'audit'): void {
  db.prepare('INSERT INTO screen_log (task, record_id, outcome, at) VALUES (?, ?, ?, ?)').run(task, recordId, outcome, nowIso());
}

/** One in this many records a screen would skip is queued anyway, so what it misses is measured. */
export const SCREEN_AUDIT_EVERY = 10;

/** Whether a record a screen would skip is one of its audits (the same answer for the same record and basis). */
export function screenAudits(recordId: string, basis: string): boolean {
  return parseInt(sha256hex(`${recordId}\n${basis}`).slice(0, 8), 16) % SCREEN_AUDIT_EVERY === 0;
}

// ------------------------------------------------------------------ spot checks

export interface SpotItem {
  id: string;
  /** The version shown: a verdict is for this text only (judgeSpot). */
  revision_id: string | null;
  /** A fingerprint of everything shown (the excerpt and any findings): a verdict is for exactly this. */
  shown: string;
  title: string;
  type: string;
  task: string | null;
  by: string | null;
  created_at: string;
  excerpt: string;
  /** A commitments reading, kept archived on purpose (its items are what is used): said so, so it doesn't look lost. */
  archived: boolean;
}

/**
 * AI results that may be spot-checked: unreviewed, current, written in the window, and saying something: not a digest
 * part, not a check that found no contradictions; a commitments reading (kept archived: its items are what is used)
 * only when it found something.
 */
function spotCandidates(db: DB, nowMs: number): { id: string; task: string | null }[] {
  const since = new Date(nowMs - YIELD_LIMITS.spotWindowDays * 86400_000).toISOString();
  return db
    .prepare(
      `SELECT r.id, (SELECT en.task FROM enrichments en WHERE en.record_id = r.id ORDER BY en.created_at DESC LIMIT 1) AS task FROM records r
        WHERE r.kind = 'derived' AND r.origin_kind = 'ai' AND r.review_state = 'unreviewed' AND r.is_fixture = 0
          AND r.stale = 0 AND r.type <> 'digest-part' AND r.created_at >= ?
          AND NOT EXISTS (SELECT 1 FROM spot_checks s WHERE s.record_id = r.id)
          AND ((r.lifecycle_state = 'active' AND NOT (r.type = 'conflict-report' AND r.title LIKE 'No contradictions%'))
            OR (r.lifecycle_state = 'archived' AND EXISTS (SELECT 1 FROM work_items w WHERE w.result_record_id = r.id AND w.task = 'commitments' AND w.result_empty = 0)))
          -- Judged as the AI wrote it: a reading whose items the owner has edited no longer shows that.
          AND NOT EXISTS (SELECT 1 FROM commitments c WHERE c.result_record_id = r.id AND c.owner_set = 1)`,
    )
    .all(since) as { id: string; task: string | null }[];
}

/** What the owner is shown of a result: its text, and for a commitments reading what it found (its items). */
function spotExcerpt(db: DB, r: { id: string; body_md: string }, task: string | null): string {
  const lines =
    task === 'commitments'
      ? (db.prepare('SELECT kind, text, who, due_date FROM commitments WHERE result_record_id = ? ORDER BY created_at, id LIMIT 8').all(r.id) as {
          kind: string;
          text: string;
          who: string | null;
          due_date: string | null;
        }[]).map((i) => `- ${i.kind}: ${i.text}${i.who ? ` (${i.who})` : ''}${i.due_date ? `, due ${i.due_date}` : ''}`)
      : [];
  return [r.body_md.slice(0, YIELD_LIMITS.spotExcerptChars), ...lines].join('\n');
}

/**
 * Today's spot check: up to five AI results, the same five all day (chosen by a hash of the day and each id, so not
 * the newest or the oldest), less any already judged today.
 */
export function spotCheckToday(db: DB, nowMs = Date.now()): { items: SpotItem[]; done_today: number } {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const doneToday = (db.prepare('SELECT COUNT(*) AS n FROM spot_checks WHERE substr(at, 1, 10) = ?').get(day) as { n: number }).n;
  const left = Math.max(0, YIELD_LIMITS.spotPerDay - doneToday);
  const picked = spotCandidates(db, nowMs)
    .map((c) => ({ ...c, key: sha256hex(`${day}\n${c.id}`) }))
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, left);
  const by = db.prepare('SELECT p.name FROM records r JOIN principals p ON p.id = r.origin_principal_id WHERE r.id = ?');
  const items = picked.map((c) => {
    const r = getRecord(db, c.id)!;
    const excerpt = spotExcerpt(db, r, c.task);
    return {
      id: r.id,
      revision_id: r.current_revision_id,
      shown: sha256hex(excerpt),
      title: r.title,
      type: r.type,
      task: c.task,
      by: (by.get(r.id) as { name: string } | undefined)?.name ?? null,
      created_at: r.created_at,
      excerpt,
      archived: r.lifecycle_state === 'archived',
    };
  });
  return { items, done_today: doneToday };
}

/**
 * The owner's verdict on a spot-checked result: right confirms it, wrong disputes it (what was built on it is redone),
 * skip leaves it. Kept per task and connection for the yield report. A verdict is for the version the owner was shown
 * (expectedRevisionId): one edited since is refused, to be looked at again.
 */
export function judgeSpot(db: DB, recordId: string, verdict: 'right' | 'wrong' | 'skip', expectedRevisionId: string | null, shown?: string | null): void {
  db.transaction(() => {
    const r = getRecord(db, recordId);
    if (!r || r.kind !== 'derived' || r.lifecycle_state === 'deleted' || r.lifecycle_state === 'deletion_pending') throw new RecordError('Record not found', 'not_found');
    if (db.prepare('SELECT 1 FROM spot_checks WHERE record_id = ?').get(recordId)) throw new RecordError('Already checked.', 'conflict');
    const task = (db.prepare('SELECT task FROM enrichments WHERE record_id = ? ORDER BY created_at DESC LIMIT 1').get(recordId) as { task: string } | undefined)?.task ?? null;
    // A verdict is for what was shown: the same version of the text, and the same findings (an item edited since, or
    // edited by the owner at all, isn't the AI's).
    if (verdict !== 'skip') {
      const edited = !!db.prepare('SELECT 1 FROM commitments WHERE result_record_id = ? AND owner_set = 1').get(recordId);
      if (r.current_revision_id !== expectedRevisionId || edited || (shown ?? null) !== sha256hex(spotExcerpt(db, r, task))) {
        throw new RecordError('This result has changed since it was shown; look at it again.', 'conflict');
      }
    }
    if (verdict !== 'skip') setReviewState(db, recordId, verdict === 'right' ? 'confirmed' : 'disputed', expectedRevisionId);
    db.prepare('INSERT INTO spot_checks (record_id, task, principal_id, verdict, at) VALUES (?, ?, ?, ?, ?)').run(recordId, task, r.origin_principal_id, verdict, nowIso());
    audit(db, { actor: 'owner', action: 'review.spot_check', target: recordId, outcome: 'ok', detail: { verdict, task } });
  })();
}
