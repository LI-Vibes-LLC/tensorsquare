import { getSetting, setSetting, type DB } from '../db.js';
import type { Square } from '../square.js';
import { foldLoops } from './see/loops.js';
import { flushBankCounts } from './see/counters.js';
import { LEGACY_NEEDS } from './improve/schema.js';

// The Hall's ingest (H0): the `hall` worker loop, every minute, in bounded batches with
// cursors and nothing held in memory between passes. Numbers only: it reads ids, kinds, states and times, and a message's
// size as a number; never its words (H-5).
//  1. Messages, by rowid from a cursor: one hall_hops row per message and recipient. Messages from before the Hall began
//     (rowid up to hall_since_rowid) are rebuilt from their rows as they stand, flagged approx; later ones start from
//     their message and take their times from the marks.
//  2. Marks (hall_marks, written by the triggers in the same transaction as each state change), in order: each sets the
//     time it stands for on its hop, then is deleted. Folding a mark twice changes nothing.
//  3. Schedule runs given: marked by a trigger as each is written (QC-h0-4), folded with the other marks, counted per
//     agent and day.
//  4. Each day a hop changed on, recomputed: per sender, recipient and kind, counts by outcome and fixed-bucket histograms,
//     built a chunk at a time into the slot readers don't see and published by one pointer row (QC-h6-5). An agent's
//     messages a day are read from these (H2's quiet check), not kept twice.
//  5. Hops and stops of the UTC days past 400 go, whole days at a time (QC-h0-6); day rollups stay for the life of the
//     Square, and a day is never rebuilt from part of its hops.
// Each batch is one short transaction of indexed lookups (QC-h0-2), and a pass stops starting batches after its time
// budget, so the server's sends never wait long on it. Every read and write here has its bound checked by
// hall-bounds.test.ts.
// It runs whether the Hall is on or off (Q5), and while the Square is paused (it is bookkeeping, not Hall work).

export const DAY_MS = 86_400_000;
/** Hops and stops are kept 400 days, as the Bank's Model Lab keeps its runs. */
export const HOP_KEEP_DAYS = 400;
/** Histogram buckets: bucket i holds durations under BUCKETS_MS[i]; the last (BUCKETS_MS.length) a day or more. */
// H1: 15 edges, 5 s to 3 days, so a median read from them is close (hall/see/stats.ts interpolates inside a bucket).
export const BUCKETS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 28_800_000, DAY_MS, 3 * DAY_MS] as const;
export const MEASURES = ['pickup', 'answer', 'owner_wait', 'round_trip'] as const;
type Measure = (typeof MEASURES)[number];

/**
 * Per pass, at most this many of each (a pass that finds more leaves the rest for the next); each batch in a transaction
 * of its own; no new batch once a step has run budgetMs.
 */
export const INGEST_LIMITS = { messages: 2000, marks: 2000, days: 14, prune: 2000, batch: 200, budgetMs: 500 };

const SINCE = 'hall_since_rowid';
/** The last message from before the Hall began, by id ('' when none): exported, unlike the row number (QC-h0-5). */
const SINCE_MESSAGE = 'hall_since_message';
const MSG_CURSOR = 'hall_msg_cursor';
/** H0's first schedule cursor (by rowid, which is reused): no longer used, removed where it is found. */
const OLD_SCHED_CURSOR = 'hall_sched_cursor';

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** The first moment kept: the start of the oldest UTC day still inside the 400 days (whole days are kept or pruned). */
export const keepFrom = (now: number): number => Date.parse(`${utcDay(now - HOP_KEEP_DAYS * DAY_MS)}T00:00:00.000Z`);
const isoMs = (s: string | null | undefined): number | null => {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

export function bucketOf(ms: number): number {
  const i = BUCKETS_MS.findIndex((b) => ms < b);
  return i === -1 ? BUCKETS_MS.length : i;
}

/** Outcomes, by how far a hop got: a later state never replaces an ended one (rank 5). */
const RANK: Record<string, number> = { waiting: 0, held: 1, delivered: 2, read: 3, needs_input: 4, answered: 5, returned: 5, declined: 5, failed: 5, rejected: 5, expired: 5, canceled: 5 };
const ENDED = 5;
const DELIVERY_OUTCOME: Record<string, string> = { queued: 'waiting', held: 'held', delivered: 'delivered', read: 'read', failed: 'failed', rejected: 'rejected' };
const REQUEST_OUTCOME: Record<string, string> = { held: 'held', queued: 'waiting', delivered: 'delivered', claimed: 'delivered', needs_input: 'needs_input', answered: 'answered', declined: 'declined', expired: 'expired', canceled: 'canceled', rejected: 'rejected' };

interface Hop {
  message_id: string;
  recipient_id: string;
  thread_id: string;
  from_id: string;
  kind: string;
  binding: string;
  hop: number;
  request_id: string | null;
  mode: string | null;
  size_bytes: number;
  created_ms: number;
  held_ms: number | null;
  released_ms: number | null;
  delivered_ms: number | null;
  read_ms: number | null;
  answered_ms: number | null;
  ended_ms: number | null;
  outcome: string;
  approx: number;
  updated_ms: number;
}

const HOP_COLS = ['message_id', 'recipient_id', 'thread_id', 'from_id', 'kind', 'binding', 'hop', 'request_id', 'mode', 'size_bytes', 'created_ms', 'held_ms', 'released_ms', 'delivered_ms', 'read_ms', 'answered_ms', 'ended_ms', 'outcome', 'approx', 'updated_ms'] as const;

function sinceRowid(db: DB): number {
  const v = getSetting(db, SINCE);
  if (v !== null && /^\d+$/.test(v)) {
    // Its id, for an export, if it isn't recorded yet.
    if (getSetting(db, SINCE_MESSAGE) === null) setSetting(db, SINCE_MESSAGE, (db.prepare('SELECT id FROM messages WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1').get(Number(v)) as { id: string } | undefined)?.id ?? '');
    return Number(v);
  }
  // Not recorded: everything here now counts as from before the Hall began.
  const last = db.prepare('SELECT rowid AS rid, id FROM messages ORDER BY rowid DESC LIMIT 1').get() as { rid: number; id: string } | undefined;
  setSetting(db, SINCE, String(last?.rid ?? 0));
  setSetting(db, SINCE_MESSAGE, last?.id ?? '');
  return last?.rid ?? 0;
}

/**
 * The request a message is the current prompt of, or opened, for this recipient: two indexed lookups (requests_message,
 * requests_ask), never a scan of the recipient's requests (QC-h0-2).
 */
export const REQUEST_LOOKUPS = [
  'SELECT id, state, delivered_at, updated_ms, created_at FROM requests WHERE message_id = ? AND recipient_id = ?',
  'SELECT id, state, delivered_at, updated_ms, created_at FROM requests WHERE ask_message_id = ? AND recipient_id = ?',
] as const;
type ReqRow = { id: string; state: string; delivered_at: string | null; updated_ms: number; created_at: string };
function requestOf(db: DB, messageId: string, recipientId: string): ReqRow | null {
  const found = REQUEST_LOOKUPS.flatMap((sql) => db.prepare(sql).all(messageId, recipientId) as ReqRow[]);
  return found.sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))[0] ?? null;
}

/**
 * Makes the hop for a message and recipient if there is none: from its message, and for a message from before the Hall
 * began (approx) its times as its rows stand now. True when there is (now) a hop.
 */
function ensureHop(db: DB, messageId: string, recipientId: string, ctx: { since: number; now: number; dirty: Set<string> }): boolean {
  if (db.prepare('SELECT 1 FROM hall_hops WHERE message_id = ? AND recipient_id = ?').get(messageId, recipientId)) return true;
  const m = db.prepare('SELECT rowid AS rid, thread_id, sender_id, kind, binding, hop, request_id, created_ms FROM messages WHERE id = ?').get(messageId) as
    | { rid: number; thread_id: string; sender_id: string; kind: string; binding: string; hop: number; request_id: string | null; created_ms: number }
    | undefined;
  if (!m || m.created_ms < keepFrom(ctx.now)) return false;
  const d = db.prepare('SELECT state, mode, updated_at, reviewed_at FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(messageId, recipientId) as
    | { state: string; mode: string; updated_at: string; reviewed_at: string | null }
    | undefined;
  if (!d) return false;
  const handoff = db.prepare('SELECT state, returned_at FROM message_handoffs WHERE message_id = ?').get(messageId) as { state: string; returned_at: string | null } | undefined;
  // The request this message asks or follows up (the recipient was asked), or the one it answers.
  const req = m.kind === 'answer' ? null : requestOf(db, messageId, recipientId);
  const size = (db.prepare("SELECT COALESCE(length(CAST(body AS BLOB)), 0) AS n FROM message_versions WHERE message_id = ? AND kind = 'original'").get(messageId) as { n: number } | undefined)?.n ?? 0;
  const human = !!db.prepare("SELECT 1 FROM principals WHERE id = ? AND kind IN ('owner','member')").get(recipientId);
  const approx = m.rid <= ctx.since;
  const h: Hop = {
    message_id: messageId,
    recipient_id: recipientId,
    thread_id: m.thread_id,
    from_id: m.sender_id,
    kind: handoff ? 'handoff' : m.kind,
    binding: m.binding,
    hop: m.hop,
    request_id: m.kind === 'answer' ? m.request_id : (req?.id ?? null),
    mode: d.mode,
    size_bytes: size,
    created_ms: m.created_ms,
    held_ms: d.state === 'held' || d.reviewed_at ? m.created_ms : null,
    released_ms: null,
    delivered_ms: null,
    read_ms: null,
    answered_ms: null,
    ended_ms: null,
    // Rebuilt: as its row stands. Recorded: as it was sent; its marks (folded next) bring it to where it is now.
    outcome: approx ? (DELIVERY_OUTCOME[d.state] ?? 'waiting') : d.state === 'held' || d.reviewed_at ? 'held' : human ? 'delivered' : 'waiting',
    approx: approx ? 1 : 0,
    updated_ms: ctx.now,
  };
  // Delivered as it was sent: to the owner, never held.
  if (human && d.state !== 'held' && !d.reviewed_at && d.state !== 'rejected') h.delivered_ms = m.created_ms;
  if (approx) {
    // Rebuilt from the rows as they stand: each time is the row's last change, so only roughly when it happened.
    const updated = isoMs(d.updated_at);
    h.released_ms = isoMs(d.reviewed_at);
    if (req?.delivered_at) h.delivered_ms ??= isoMs(req.delivered_at);
    if (d.state === 'delivered') h.delivered_ms ??= updated;
    if (d.state === 'read') {
      h.read_ms = updated;
      h.delivered_ms ??= updated;
    }
    if (d.state === 'failed' || d.state === 'rejected') h.ended_ms = updated;
    if (req) {
      const o = REQUEST_OUTCOME[req.state];
      if (req.state === 'answered' || req.state === 'declined' || req.state === 'needs_input') h.answered_ms = req.updated_ms;
      if (req.state === 'expired' || req.state === 'canceled' || req.state === 'rejected') h.ended_ms ??= req.updated_ms;
      if (o && (RANK[o] ?? 0) > (RANK[h.outcome] ?? 0)) h.outcome = o;
    }
    if (handoff?.state === 'returned') {
      h.answered_ms = isoMs(handoff.returned_at);
      h.outcome = 'returned';
    }
  }
  db.prepare(`INSERT OR IGNORE INTO hall_hops (${HOP_COLS.join(', ')}) VALUES (${HOP_COLS.map(() => '?').join(', ')})`).run(...HOP_COLS.map((c) => h[c]));
  ctx.dirty.add(utcDay(h.created_ms));
  return true;
}

interface Mark {
  seq: number;
  src: 'delivery' | 'request' | 'handoff' | 'schedule';
  message_id: string;
  recipient_id: string;
  request_id: string | null;
  old_state: string;
  new_state: string;
  at_ms: number;
}

/**
 * A hop's outcome after a mark: an ended one never changes. A delivery's mark is its copy's state now (released: waiting
 * again); a request's only ever moves it further (its claim never steps a read copy back to delivered).
 */
const outcomeAfter = (cur: string, next: string | undefined, delivery: boolean) =>
  !next || (RANK[cur] ?? 0) >= ENDED ? cur : delivery || (RANK[next] ?? 0) >= (RANK[cur] ?? 0) ? next : cur;

/** One mark onto its hop (made first if need be); records an owner's decision on a held copy. */
function applyMark(db: DB, mk: Mark, ctx: { since: number; now: number; dirty: Set<string>; scheduleRuns: number }): void {
  if (mk.src === 'schedule') {
    // A schedule's run given: its agent's day, counted once (the mark is deleted with the batch it is folded in).
    if (mk.recipient_id && mk.new_state === 'sent' && mk.at_ms >= keepFrom(ctx.now)) {
      db.prepare('INSERT INTO hall_agent_days (day, agent_id, schedule_runs) VALUES (?, ?, 1) ON CONFLICT(day, agent_id) DO UPDATE SET schedule_runs = schedule_runs + 1').run(utcDay(mk.at_ms), mk.recipient_id);
      ctx.scheduleRuns++;
    }
    return;
  }
  if (!mk.recipient_id || !ensureHop(db, mk.message_id, mk.recipient_id, ctx)) return;
  const h = db.prepare('SELECT * FROM hall_hops WHERE message_id = ? AND recipient_id = ?').get(mk.message_id, mk.recipient_id) as Hop;
  const at = mk.at_ms;
  const was = mk.old_state;
  const now = mk.new_state;
  let decision: 'released' | 'rejected' | 'withdrawn' | null = null;
  if (mk.src === 'delivery') {
    if (now === 'held' && was !== 'held') {
      // Held again after it was sent (the pair's mediation changed, or a Road's): its wait starts now.
      if (h.released_ms === null || h.released_ms <= at) {
        h.held_ms = at;
        h.released_ms = null;
      }
    } else if (was === 'held') {
      h.held_ms ??= h.created_ms;
      if (now === 'queued' || now === 'delivered' || now === 'read') {
        h.released_ms ??= at;
        decision = 'released';
      } else if (now === 'rejected') {
        // Rejected while held: the owner said no, unless the request was withdrawn (cancelled, expired) or its agent removed.
        const req = h.request_id ? (db.prepare('SELECT state FROM requests WHERE id = ?').get(h.request_id) as { state: string } | undefined) : undefined;
        decision = req && (req.state === 'canceled' || req.state === 'expired') ? 'withdrawn' : 'rejected';
      }
    }
    if (now === 'delivered') h.delivered_ms ??= at;
    if (now === 'read') {
      h.read_ms ??= at;
      h.delivered_ms ??= at;
    }
    if (now === 'failed' || now === 'rejected') h.ended_ms ??= at;
    // A read copy put back for another try (its lease ran out) keeps its first times.
    if (!(was === 'read' && now === 'delivered')) h.outcome = outcomeAfter(h.outcome, DELIVERY_OUTCOME[now], true);
  } else if (mk.src === 'request') {
    if (was === 'held' && (now === 'queued' || now === 'delivered')) h.released_ms ??= at;
    if (now === 'delivered' || now === 'claimed') h.delivered_ms ??= at;
    if (now === 'answered' || now === 'declined' || now === 'needs_input') h.answered_ms ??= at;
    if (now === 'expired' || now === 'canceled' || now === 'rejected') h.ended_ms ??= at;
    h.request_id ??= mk.request_id;
    h.outcome = outcomeAfter(h.outcome, REQUEST_OUTCOME[now], false);
  } else if (mk.src === 'handoff' && now === 'returned') {
    // Handed back is how a hand-off ends, whatever its request did meanwhile: one returned after its request expired is
    // returned, at the time it was handed back (QC-h0-7).
    h.answered_ms = at;
    h.ended_ms = null;
    h.outcome = 'returned';
  }
  h.updated_ms = ctx.now;
  db.prepare(
    'UPDATE hall_hops SET held_ms = ?, released_ms = ?, delivered_ms = ?, read_ms = ?, answered_ms = ?, ended_ms = ?, outcome = ?, request_id = ?, updated_ms = ? WHERE message_id = ? AND recipient_id = ?',
  ).run(h.held_ms, h.released_ms, h.delivered_ms, h.read_ms, h.answered_ms, h.ended_ms, h.outcome, h.request_id, h.updated_ms, h.message_id, h.recipient_id);
  if (decision && h.held_ms !== null) {
    // seen_ms: when the owner first had it on screen (H1's attention beacon, hall/see/seen.ts), if they did.
    db.prepare("INSERT OR IGNORE INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision) VALUES (?, ?, ?, ?, ?, ?, (SELECT seen_ms FROM hall_seen WHERE kind = 'held_message' AND item_id = ? AND seen_ms <= ?), ?, ?)").run(
      h.message_id,
      h.recipient_id,
      'held_message',
      h.from_id,
      h.recipient_id,
      h.held_ms,
      h.message_id,
      at,
      at,
      decision,
    );
  }
  ctx.dirty.add(utcDay(h.created_ms));
}

function markDirty(db: DB, days: Set<string>, now: number): void {
  const oldest = utcDay(now - HOP_KEEP_DAYS * DAY_MS);
  // A generation (QC-h2-6): a day changed while it is being rebuilt is rebuilt again after.
  const ins = db.prepare('INSERT INTO hall_dirty_days (day) VALUES (?) ON CONFLICT(day) DO UPDATE SET gen = gen + 1');
  for (const d of days) if (d >= oldest) ins.run(d);
  days.clear();
}

/** 1. New messages' hops, a batch at a time, until the limit or the time budget. Returns how many messages were read. */
export function walkMessages(db: DB, now: number, limit = INGEST_LIMITS.messages, budgetMs = INGEST_LIMITS.budgetMs): number {
  const since = sinceRowid(db);
  const t0 = Date.now();
  let done = 0;
  while (done < limit) {
    const n = db
      .transaction(() => {
        const from = Number(getSetting(db, MSG_CURSOR) ?? '0');
        const rows = db.prepare('SELECT rowid AS rid, id FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?').all(from, Math.min(INGEST_LIMITS.batch, limit - done)) as { rid: number; id: string }[];
        if (!rows.length) return 0;
        const ctx = { since, now, dirty: new Set<string>() };
        const recipients = db.prepare('SELECT recipient_id FROM deliveries WHERE message_id = ?');
        for (const r of rows) for (const d of recipients.all(r.id) as { recipient_id: string }[]) ensureHop(db, r.id, d.recipient_id, ctx);
        markDirty(db, ctx.dirty, now);
        setSetting(db, MSG_CURSOR, String(rows[rows.length - 1]!.rid));
        return rows.length;
      })
      .immediate();
    if (!n) break;
    done += n;
    if (Date.now() - t0 >= budgetMs) break;
  }
  return done;
}

/** 2. Marks folded into hops (and schedule runs into their agents' days), in order, then deleted. */
function foldMarksCounted(db: DB, now: number, limit: number, budgetMs: number): { marks: number; scheduleRuns: number } {
  const since = sinceRowid(db);
  const t0 = Date.now();
  let done = 0;
  let scheduleRuns = 0;
  while (done < limit) {
    const n = db
      .transaction(() => {
        const marks = db.prepare('SELECT * FROM hall_marks ORDER BY seq LIMIT ?').all(Math.min(INGEST_LIMITS.batch, limit - done)) as Mark[];
        if (!marks.length) return 0;
        const ctx = { since, now, dirty: new Set<string>(), scheduleRuns: 0 };
        for (const mk of marks) applyMark(db, mk, ctx);
        markDirty(db, ctx.dirty, now);
        db.prepare('DELETE FROM hall_marks WHERE seq <= ?').run(marks[marks.length - 1]!.seq);
        scheduleRuns += ctx.scheduleRuns;
        return marks.length;
      })
      .immediate();
    if (!n) break;
    done += n;
    if (Date.now() - t0 >= budgetMs) break;
  }
  return { marks: done, scheduleRuns };
}

/** 2. Marks folded, until the limit or the time budget. Returns how many were folded. */
export function foldMarks(db: DB, now: number, limit = INGEST_LIMITS.marks, budgetMs = INGEST_LIMITS.budgetMs): number {
  return foldMarksCounted(db, now, limit, budgetMs).marks;
}

const span = (from: number | null, to: number | null): number | null => (from === null || to === null ? null : Math.max(0, to - from));

/** A hop's durations, where it has them. */
export function measures(h: Pick<Hop, 'kind' | 'created_ms' | 'held_ms' | 'released_ms' | 'delivered_ms' | 'read_ms' | 'answered_ms' | 'ended_ms' | 'outcome'>): Record<Measure, number | null> {
  const queued = h.held_ms !== null ? h.released_ms : h.created_ms;
  const reached = h.delivered_ms ?? h.read_ms;
  return {
    pickup: span(queued, reached),
    // Questions from delivery to the answer; hand-offs from opening to handing back.
    answer: span(h.kind === 'handoff' ? (h.read_ms ?? reached) : reached, h.answered_ms),
    owner_wait: span(h.held_ms, h.released_ms ?? (h.outcome === 'rejected' && h.held_ms !== null ? h.ended_ms : null)),
    round_trip: span(h.created_ms, h.answered_ms),
  };
}

const OUTCOME_COLS = ['answered', 'returned', 'read', 'delivered', 'waiting', 'failed', 'rejected', 'expired', 'declined', 'canceled'] as const;

/** One chunk's rollups, summed in memory: per edge its counts and histograms (QC-h6-5: added into the staging slot). */
type EdgeAcc = { hops: number; held: number; approx: number; bytes: number; out: Record<string, number>; hist: Record<Measure, Record<string, number>> };

/** Hops read per transaction when rebuilding a day (and rows cleared per transaction from its staging slot). */
export const DAY_CHUNK = 2000;
/**
 * Rows a day's rebuild may write in one transaction (QC-h6-5): a chunk's edges (at most one per hop) and its histogram
 * cells (at most four per hop), or a chunk of rows cleared from each staging table.
 */
export const DAY_WRITES_MAX = 5 * DAY_CHUNK;
/** Bookkeeping rows a day's rebuild call may write besides its rollups (build row, pointer, mark): charged to the room. */
const DAY_OVERHEAD = 5;

function accumulate(edges: Map<string, EdgeAcc>, h: Hop): void {
  const key = JSON.stringify([h.from_id, h.recipient_id, h.kind]);
  let e = edges.get(key);
  if (!e) edges.set(key, (e = { hops: 0, held: 0, approx: 0, bytes: 0, out: {}, hist: { pickup: {}, answer: {}, owner_wait: {}, round_trip: {} } }));
  e.hops++;
  if (h.held_ms !== null) e.held++;
  if (h.approx) e.approx++;
  e.bytes += h.size_bytes;
  // needs_input counts as an answer (the one asked answered, asking for more); held, as waiting.
  const o = h.outcome === 'needs_input' ? 'answered' : h.outcome === 'held' ? 'waiting' : h.outcome;
  e.out[o] = (e.out[o] ?? 0) + 1;
  for (const [m, v] of Object.entries(measures(h)) as [Measure, number | null][]) {
    if (v === null) continue;
    const b = String(bucketOf(v));
    e.hist[m][b] = (e.hist[m][b] ?? 0) + 1;
  }
}

const SLOT = ['a', 'b'] as const;
/** The slot a day's readers see now (0 unless the pointer says 1). */
export const liveDaySlot = (db: DB, day: string): 0 | 1 => ((db.prepare('SELECT slot FROM hall_day_live WHERE day = ?').get(day) as { slot: 0 | 1 } | undefined)?.slot ?? 0);

/** A chunk's sums added into the staging slot's rows (at most one edge row and four histogram cells per hop read). */
function addChunk(db: DB, day: string, slot: 0 | 1, edges: Map<string, EdgeAcc>): number {
  const s = SLOT[slot];
  const insEdge = db.prepare(
    `INSERT INTO hall_edge_days_${s} (day, from_id, to_id, kind, hops, ${OUTCOME_COLS.join(', ')}, held, approx, bytes) VALUES (?, ?, ?, ?, ?, ${OUTCOME_COLS.map(() => '?').join(', ')}, ?, ?, ?)
     ON CONFLICT(day, from_id, to_id, kind) DO UPDATE SET hops = hops + excluded.hops, ${OUTCOME_COLS.map((c) => `${c} = ${c} + excluded.${c}`).join(', ')}, held = held + excluded.held, approx = approx + excluded.approx, bytes = bytes + excluded.bytes`,
  );
  const insHist = db.prepare(`INSERT INTO hall_edge_hist_${s} (day, from_id, to_id, kind, measure, bucket, n) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, from_id, to_id, kind, measure, bucket) DO UPDATE SET n = n + excluded.n`);
  let wrote = 0;
  for (const [key, e] of edges) {
    const [from, to, kind] = JSON.parse(key) as [string, string, string];
    insEdge.run(day, from, to, kind, e.hops, ...OUTCOME_COLS.map((c) => e.out[c] ?? 0), e.held, e.approx, e.bytes);
    wrote++;
    for (const m of MEASURES)
      for (const [b, n] of Object.entries(e.hist[m])) {
        insHist.run(day, from, to, kind, m, Number(b), n);
        wrote++;
      }
  }
  return wrote;
}

/** At most `limit` rows of a day cleared from one staging table (by its primary key's day prefix). */
function clearSome(db: DB, table: string, key: string, day: string, limit: number): number {
  return db.prepare(`DELETE FROM ${table} WHERE (${key}) IN (SELECT ${key} FROM ${table} WHERE day = ? LIMIT ?)`).run(day, limit).changes;
}

/**
 * One chunk of a day's rebuild, in the caller's transaction (QC-h2-6, QC-h6-4, -5). A rebuild fills the slot readers
 * don't see: first it clears what an earlier rebuild left there (at most `chunk` rows a table per call), then it reads at
 * most `chunk` hops from its cursor and adds their sums into that slot. The cursor starts at the day's first moment and is
 * the index range's lower bound itself (hall_hops_keyset), so a late chunk reads no earlier hop again. When the day is
 * read to its end it is published by pointing the day at the filled slot: one row. Its dirty mark goes unless the day
 * changed meanwhile; then the next pass builds it again. A change mid-build never restarts it (QC-h2-7's rule, for days).
 */
export function rebuildDayChunk(db: DB, day: string, gen: number, chunk = DAY_CHUNK): { done: boolean; read: number } {
  const start = Date.parse(`${day}T00:00:00.000Z`);
  let b = db.prepare('SELECT gen, slot, phase, at_ms, message_id, recipient_id FROM hall_day_build WHERE day = ?').get(day) as
    | { gen: number; slot: 0 | 1; phase: 'clear' | 'build'; at_ms: number; message_id: string; recipient_id: string }
    | undefined;
  if (!b) {
    b = { gen, slot: liveDaySlot(db, day) === 0 ? 1 : 0, phase: 'clear', at_ms: start, message_id: '', recipient_id: '' };
    db.prepare('INSERT INTO hall_day_build (day, gen, slot, phase, at_ms, message_id, recipient_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(day, b.gen, b.slot, b.phase, b.at_ms, b.message_id, b.recipient_id);
  }
  const s = SLOT[b.slot];
  if (b.phase === 'clear') {
    const n = clearSome(db, `hall_edge_days_${s}`, 'day, from_id, to_id, kind', day, chunk) + clearSome(db, `hall_edge_hist_${s}`, 'day, from_id, to_id, kind, measure, bucket', day, chunk);
    if (n > 0) return { done: false, read: n };
    db.prepare("UPDATE hall_day_build SET phase = 'build' WHERE day = ?").run(day);
  }
  // The cursor is the range's lower bound: (created_ms, message_id, recipient_id) > cursor, below the next day.
  const hops = db
    .prepare('SELECT * FROM hall_hops WHERE (created_ms, message_id, recipient_id) > (?, ?, ?) AND created_ms < ? ORDER BY created_ms, message_id, recipient_id LIMIT ?')
    .all(b.at_ms, b.message_id, b.recipient_id, start + DAY_MS, chunk + 1) as Hop[];
  const more = hops.length > chunk;
  if (more) hops.pop();
  const edges = new Map<string, EdgeAcc>();
  for (const h of hops) accumulate(edges, h);
  addChunk(db, day, b.slot, edges);
  if (more) {
    const last = hops[hops.length - 1]!;
    db.prepare('UPDATE hall_day_build SET at_ms = ?, message_id = ?, recipient_id = ? WHERE day = ?').run(last.created_ms, last.message_id, last.recipient_id, day);
    return { done: false, read: hops.length };
  }
  // Published: the day's readers now see the slot just filled. The other slot is cleared by the day's next rebuild.
  db.prepare('INSERT INTO hall_day_live (day, slot) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET slot = excluded.slot').run(day, b.slot);
  db.prepare('DELETE FROM hall_day_build WHERE day = ?').run(day);
  db.prepare('DELETE FROM hall_dirty_days WHERE day = ? AND gen = ?').run(day, b.gen);
  return { done: true, read: hops.length };
}

/** 4. One day's rollups, rebuilt to the end at once (tests; the worker rebuilds a chunk at a time). */
export function recomputeDay(db: DB, day: string): void {
  db.prepare('DELETE FROM hall_day_build WHERE day = ?').run(day);
  while (!rebuildDayChunk(db, day, -1, Number.MAX_SAFE_INTEGER).done);
}

/**
 * 4. The days that changed: a short transaction at a time, each reading at most DAY_CHUNK hops (several small days, or a
 * chunk of a busy one), none started once the time budget is spent (QC-h2-6). Returns how many chunks it built (0: none).
 */
export function recomputeDirty(db: DB, now: number, limit = INGEST_LIMITS.days, budgetMs = INGEST_LIMITS.budgetMs): number {
  const t0 = Date.now();
  const oldest = utcDay(now - HOP_KEEP_DAYS * DAY_MS);
  const next = db.prepare('SELECT day, gen FROM hall_dirty_days WHERE day > ? ORDER BY day LIMIT 1');
  let after = '';
  let chunks = 0;
  let days = 0;
  for (;;) {
    const left = db
      .transaction(() => {
        let room = DAY_CHUNK;
        while (room > 0) {
          const d = next.get(after) as { day: string; gen: number } | undefined;
          if (!d) return false;
          if (d.day < oldest) {
            // A day whose hops have gone keeps the rollups it has.
            db.prepare('DELETE FROM hall_day_build WHERE day = ?').run(d.day);
            db.prepare('DELETE FROM hall_dirty_days WHERE day = ?').run(d.day);
            after = d.day;
            continue;
          }
          const r = rebuildDayChunk(db, d.day, d.gen, room);
          chunks++;
          room -= r.read + DAY_OVERHEAD;
          if (!r.done) return true;
          after = d.day;
          if (++days >= limit) return false;
        }
        return true;
      })
      .immediate();
    if (!left || Date.now() - t0 >= budgetMs) break;
  }
  return chunks;
}

/** 5. Hops and stops of the UTC days past their 400, whole days only: a day still kept is never left with part of its
 * hops, so rebuilding its rollups never undercounts it (QC-h0-6). */
export function pruneOld(db: DB, now: number, limit = INGEST_LIMITS.prune): number {
  const before = keepFrom(now);
  return db
    .transaction(() => {
      const hops = db.prepare('DELETE FROM hall_hops WHERE (message_id, recipient_id) IN (SELECT message_id, recipient_id FROM hall_hops WHERE created_ms < ? LIMIT ?)').run(before, limit).changes;
      const stops = db.prepare('DELETE FROM hall_stops WHERE id IN (SELECT id FROM hall_stops WHERE at_ms < ? LIMIT ?)').run(before, limit).changes;
      return hops + stops;
    })
    .immediate();
}

export interface IngestReport {
  messages: number;
  marks: number;
  scheduleRuns: number;
  days: number;
  pruned: number;
  /** H1: conversations whose loops were rebuilt (hall/see/loops.ts). */
  loops: number;
}

/** One pass of the ingest (the worker's `hall` loop). */
export function runHallIngest(sq: Pick<Square, 'db' | 'now'>): IngestReport {
  const db = sq.db;
  const now = sq.now();
  const messages = walkMessages(db, now);
  const { marks, scheduleRuns } = foldMarksCounted(db, now, INGEST_LIMITS.marks, INGEST_LIMITS.budgetMs);
  const days = recomputeDirty(db, now);
  const pruned = pruneOld(db, now);
  flushBankCounts(db);
  const loops = foldLoops(db, now);
  return { messages, marks, scheduleRuns, days, pruned, loops };
}

/**
 * The same pass for the worker process, giving way between its steps (QC-h0-2): each step is bounded by its time budget,
 * and the worker's other loops (custody first) run between them.
 */
export async function runHallIngestPaced(sq: Pick<Square, 'db' | 'now'>): Promise<IngestReport> {
  const db = sq.db;
  const now = sq.now();
  const yieldNow = () => new Promise<void>((r) => setImmediate(r));
  const messages = walkMessages(db, now);
  await yieldNow();
  const { marks, scheduleRuns } = foldMarksCounted(db, now, INGEST_LIMITS.marks, INGEST_LIMITS.budgetMs);
  await yieldNow();
  const days = recomputeDirty(db, now);
  await yieldNow();
  const pruned = pruneOld(db, now);
  flushBankCounts(db); // memory traffic counted while the database was busy (QC-h1-4)
  await yieldNow();
  const loops = foldLoops(db, now);
  return { messages, marks, scheduleRuns, days, pruned, loops };
}

/** Until the ingest is through, a page says the record is still being built. */
export function ingestBehind(db: DB): boolean {
  const cursor = Number(getSetting(db, MSG_CURSOR) ?? '0');
  return !!db.prepare('SELECT 1 FROM messages WHERE rowid > ? LIMIT 1').get(cursor) || !!db.prepare('SELECT 1 FROM hall_marks LIMIT 1').get() || !!db.prepare('SELECT 1 FROM hall_dirty_days LIMIT 1').get() ||
    // Loops still to rebuild (QC-h2-8): findings and the weekly check wait for them too.
    !!db.prepare('SELECT 1 FROM hall_dirty_threads LIMIT 1').get() || !!db.prepare('SELECT 1 FROM hall_loop_state LIMIT 1').get() || !!db.prepare('SELECT 1 FROM hall_day_build LIMIT 1').get();
}

/**
 * Restore (backup/restore.ts): the restored messages are walked again (changing no hop they brought), and those the Hall
 * recorded as they happened stay recorded (QC-h0-5). Restore inserts messages in the order the export read them (rowid
 * order), so the restored copy of the source's last message from before the Hall (hall_since_message, exported) marks the
 * same point here. An export from before the Hall (no such setting): every message counts as rebuilt.
 *
 * Whether the export carried the marker is the export's to say (QC-b3-1), never this database's: a fresh Square's own
 * migration wrote '' here (no messages yet), which a restore of a pre-Hall export doesn't replace. Restore passes what the
 * export said (`null`: it had none); called without it, the setting as it stands is used.
 */
export function resetAfterRestore(db: DB, exported: { since: string | null } = { since: getSetting(db, SINCE_MESSAGE) }): void {
  const sinceId = exported.since;
  const max = (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM messages').get() as { n: number }).n;
  const at =
    sinceId === null
      ? max
      : sinceId === ''
        ? 0
        : ((db.prepare('SELECT rowid AS rid FROM messages WHERE id = ?').get(sinceId) as { rid: number } | undefined)?.rid ?? max);
  setSetting(db, SINCE, String(at));
  if (sinceId === null) setSetting(db, SINCE_MESSAGE, (db.prepare('SELECT id FROM messages WHERE rowid = ?').get(at) as { id: string } | undefined)?.id ?? '');
  db.prepare('DELETE FROM settings WHERE k IN (?, ?)').run(MSG_CURSOR, OLD_SCHED_CURSOR);
  // An export from H2 keeps its anti-jobs' added denies only in rules_added: their needs recorded (QC-h6-9).
  db.exec(LEGACY_NEEDS);
  // An export made before the rollups had two slots carries none: each kept day that has hops is rebuilt from them (one
  // index probe a day, at most 400; the rebuild itself is the ingest's usual bounded chunks).
  if (!db.prepare('SELECT 1 FROM hall_edge_days_a LIMIT 1').get() && !db.prepare('SELECT 1 FROM hall_edge_days_b LIMIT 1').get()) {
    const newest = (db.prepare('SELECT MAX(created_ms) AS t FROM hall_hops').get() as { t: number | null }).t;
    if (newest !== null) {
      const probe = db.prepare('SELECT 1 FROM hall_hops WHERE created_ms >= ? AND created_ms < ? LIMIT 1');
      const mark = db.prepare('INSERT INTO hall_dirty_days (day) VALUES (?) ON CONFLICT(day) DO UPDATE SET gen = gen + 1');
      for (let i = 0; i <= HOP_KEEP_DAYS; i++) {
        const start = Date.parse(`${utcDay(newest - i * DAY_MS)}T00:00:00.000Z`);
        if (probe.get(start, start + DAY_MS)) mark.run(utcDay(start));
      }
    }
  }
}

/** The setting that carries where the Hall's own record began, by message id (restore reads it from the export). */
export const HALL_SINCE_MESSAGE = SINCE_MESSAGE;

/**
 * Before restore cancels the held effects it brought (QC-b3-3): an effect held again after a decision is a new wait. An
 * export with hall_effect_held says so itself; one from before it (or one that missed it) is told by its earlier
 * decision row: a held effect that already has one is held again, so its cancellation is its own row, never lost to the
 * earlier one's key. Restore only, once, over the held effects it restored.
 */
export function markReheldForRestore(db: DB): number {
  return db
    .prepare(
      `INSERT OR IGNORE INTO hall_effect_held (effect_id, since_ms)
       SELECT e.id, CAST(ROUND((julianday(e.updated_at) - 2440587.5) * 86400000.0) AS INTEGER) FROM effects e
       WHERE e.status = 'held' AND EXISTS (SELECT 1 FROM hall_owner_time o WHERE o.message_id = e.id AND o.recipient_id = '')`,
    )
    .run().changes;
}

/**
 * An export from before the rollups had two slots (migration 64) carries them as hall_edge_days, hall_edge_hist and
 * hall_loops (QC-b3-2): restore puts them in slot 0, as the in-place upgrade's rename does (no pointer: slot 0 is shown),
 * so a day's totals stay even once its hops are past keeping.
 */
export const LEGACY_SLOT_TABLES: Readonly<Record<string, string>> = { hall_edge_days_a: 'hall_edge_days', hall_edge_hist_a: 'hall_edge_hist', hall_loops_a: 'hall_loops' };

/** Settings that are this instance's own position in its record, not the owner's: never exported (backup/export.ts). */
export const HALL_LOCAL_SETTINGS = [SINCE, MSG_CURSOR, OLD_SCHED_CURSOR, 'hall_bench_cursor' /* bench/runs.ts BENCH_CURSOR */, 'hall_judging_cursor' /* bench/judge.ts JUDGING_CURSOR (M2-22) */] as const;
