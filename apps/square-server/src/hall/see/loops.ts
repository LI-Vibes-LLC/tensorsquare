import type { DB } from '../../db.js';
import { DAY_MS, HOP_KEEP_DAYS } from '../ingest.js';

// Loops (hall_loops): back-and-forth between two parties in one conversation. A step of the `hall` loop
// (hall/ingest.ts runHallIngest), after the hops are up to date: every conversation whose hops (or stops) changed since
// the last pass (hall_dirty_threads) has its loops rebuilt from its hops. Numbers and ids only.
//
// A turn is one message: its sender and its recipients. A loop is a run of 4 or more turns in which the same two parties
// (neither of them a person: the owner or a member) send to each other alone, alternating; the same party sending twice
// in a row stays in the run without adding a turn (a follow-up). Anyone else in a turn, a message to several, or a person,
// ends the run. Rounds are turns ÷ 2 (one each way). It ended "stopped" when the Square's own limits stopped a send in
// that conversation during it (or within ten minutes of its last turn), "answered" when its last turn was answered or
// handed back, and "open" otherwise.
//
// Bounded (QC-h1-1, -2): each transaction rebuilds at most LOOP_LIMITS.chunk hops' worth, a pass stops starting new ones
// once its time budget is spent (the rest next pass), and a long conversation is read a chunk at a time from a saved
// position (hall_loop_state: where it got to, and the turn and run it was in the middle of). A change to a conversation
// while it is being rebuilt (its generation in hall_dirty_threads moves on) keeps it marked: the rebuild finishes and is
// published, and the next pass builds it again (QC-h2-7). Loops live in two slots behind the hall_loops view; a rebuild
// fills the hidden one and is published by one pointer row (QC-h6-5).

export const LOOP_MIN_TURNS = 4;
/** Hops read per transaction; a pass's time budget (ms) after which no new transaction starts. */
export const LOOP_LIMITS = { chunk: 2000, budgetMs: 500 };
/** Bookkeeping rows a conversation's rebuild call may write besides its loops (its state, pointer and mark): charged to
 * the transaction's room, so many small conversations can't pile up writes. */
export const LOOP_OVERHEAD = 5;
/** Rows one rebuild transaction may change: its loops or cleared rows, and each call's bookkeeping (the bound matrix). */
export const LOOP_WRITES_MAX = LOOP_LIMITS.chunk + LOOP_OVERHEAD * Math.ceil(LOOP_LIMITS.chunk / LOOP_OVERHEAD);
const STOP_GRACE_MS = 10 * 60_000;
/** Seen times are kept 90 days: an item waiting longer than that is measured as waiting, its attention not at all. */
export const SEEN_KEEP_DAYS = 90;

interface Turn {
  from: string;
  to: string[];
  at: number;
  outcome: string;
  approx: number;
}

export interface LoopRow {
  thread_id: string;
  a_id: string;
  b_id: string;
  start_ms: number;
  end_ms: number;
  turns: number;
  rounds: number;
  ended: 'stopped' | 'answered' | 'open';
  approx: number;
}

interface Run {
  a: string;
  b: string;
  last: string;
  turns: number;
  start: number;
  end: number;
  outcome: string;
  approx: number;
}

/** Where a rebuild has got to: the turn it is in the middle of (a message's recipients may span chunks) and the run. */
export interface ScanState {
  turn: (Turn & { id: string }) | null;
  run: Run | null;
}

/** A finished run as a loop row, if it is one; `stopsAt` says whether a stop fell in it. */
function closeRun(threadId: string, run: Run | null, stopped: (from: number, to: number) => boolean): LoopRow | null {
  if (!run || run.turns < LOOP_MIN_TURNS) return null;
  return {
    thread_id: threadId,
    a_id: run.a,
    b_id: run.b,
    start_ms: run.start,
    end_ms: run.end,
    turns: run.turns,
    rounds: Math.floor(run.turns / 2),
    ended: stopped(run.start, run.end + STOP_GRACE_MS) ? 'stopped' : run.outcome === 'answered' || run.outcome === 'returned' ? 'answered' : 'open',
    approx: run.approx,
  };
}

/** One whole turn into the run; returns the loop it closed, if any. */
function feedTurn(threadId: string, s: ScanState, t: Turn, isPerson: (id: string) => boolean, stopped: (from: number, to: number) => boolean): LoopRow | null {
  const to = t.to.length === 1 ? t.to[0]! : null;
  if (!to || to === t.from || isPerson(t.from) || isPerson(to)) {
    const out = closeRun(threadId, s.run, stopped);
    s.run = null;
    return out;
  }
  const [a, b] = t.from < to ? [t.from, to] : [to, t.from];
  const r = s.run;
  if (r && r.a === a && r.b === b) {
    if (r.last !== t.from) r.turns++;
    r.last = t.from;
    r.end = t.at;
    r.outcome = t.outcome;
    r.approx = r.approx || t.approx;
    return null;
  }
  const out = closeRun(threadId, r, stopped);
  s.run = { a, b, last: t.from, turns: 1, start: t.at, end: t.at, outcome: t.outcome, approx: t.approx };
  return out;
}

/** The loops in one conversation's turns (pure: the tests use it; the rebuild feeds the same steps chunk by chunk). */
export function findLoops(threadId: string, turns: Turn[], isPerson: (id: string) => boolean, stopsAt: number[]): LoopRow[] {
  const stopped = (from: number, to: number) => stopsAt.some((x) => x >= from && x <= to);
  const s: ScanState = { turn: null, run: null };
  const out: LoopRow[] = [];
  for (const t of turns) {
    const l = feedTurn(threadId, s, t, isPerson, stopped);
    if (l) out.push(l);
  }
  const last = closeRun(threadId, s.run, stopped);
  if (last) out.push(last);
  return out;
}

/** People (the owner and members): never one end of a loop between agents. */
export function personCheck(db: DB): (id: string) => boolean {
  const people = new Set((db.prepare("SELECT id FROM principals WHERE kind IN ('owner','member')").all() as { id: string }[]).map((r) => r.id));
  return (id) => people.has(id);
}

type Hop = { message_id: string; from_id: string; recipient_id: string; created_ms: number; outcome: string; approx: number };

const SLOT = ['a', 'b'] as const;
/** The slot a conversation's readers see now (0 unless the pointer says 1). */
export const liveLoopSlot = (db: DB, threadId: string): 0 | 1 => ((db.prepare('SELECT slot FROM hall_loop_live WHERE thread_id = ?').get(threadId) as { slot: 0 | 1 } | undefined)?.slot ?? 0);

/**
 * One chunk of one conversation's rebuild, in the caller's transaction (QC-h1-1, QC-h2-7, QC-h6-4, -5). The rebuild fills
 * the slot readers don't see: it first clears what an earlier rebuild left there (at most `chunk` rows a call), then reads
 * at most `chunk` hops from its saved place, the cursor being the index range's lower bound (hall_hops_thread_keyset), and
 * writes the loops they close (fewer than one per four hops). At the conversation's end it is published by pointing it
 * at that slot: one row. It goes on to its end whatever changes meanwhile; a change keeps the conversation marked for
 * the next pass. Returns whether the conversation is done.
 */
export function rebuildChunk(db: DB, threadId: string, gen: number, isPerson: (id: string) => boolean, chunk = LOOP_LIMITS.chunk): { done: boolean; read: number } {
  let saved = db.prepare('SELECT gen, slot, phase, at_ms, message_id, recipient_id, state FROM hall_loop_state WHERE thread_id = ?').get(threadId) as
    | { gen: number; slot: 0 | 1; phase: 'clear' | 'build'; at_ms: number; message_id: string; recipient_id: string; state: string }
    | undefined;
  if (!saved) {
    saved = { gen, slot: liveLoopSlot(db, threadId) === 0 ? 1 : 0, phase: 'clear', at_ms: -1, message_id: '', recipient_id: '', state: JSON.stringify({ turn: null, run: null }) };
    db.prepare('INSERT INTO hall_loop_state (thread_id, gen, slot, phase, at_ms, message_id, recipient_id, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(threadId, saved.gen, saved.slot, saved.phase, saved.at_ms, saved.message_id, saved.recipient_id, saved.state);
  }
  const table = `hall_loops_${SLOT[saved.slot]}`;
  if (saved.phase === 'clear') {
    const n = db.prepare(`DELETE FROM ${table} WHERE (thread_id, a_id, b_id, start_ms) IN (SELECT thread_id, a_id, b_id, start_ms FROM ${table} WHERE thread_id = ? LIMIT ?)`).run(threadId, chunk).changes;
    if (n > 0) return { done: false, read: n };
    db.prepare("UPDATE hall_loop_state SET phase = 'build' WHERE thread_id = ?").run(threadId);
  }
  const s = JSON.parse(saved.state) as ScanState;
  const hops = db
    .prepare('SELECT message_id, from_id, recipient_id, created_ms, outcome, approx FROM hall_hops WHERE thread_id = ? AND (created_ms, message_id, recipient_id) > (?, ?, ?) ORDER BY created_ms, message_id, recipient_id LIMIT ?')
    .all(threadId, saved.at_ms, saved.message_id, saved.recipient_id, chunk + 1) as Hop[];
  // One more than the chunk is read only to know whether the conversation goes on.
  const more = hops.length > chunk;
  if (more) hops.pop();
  const stopQ = db.prepare('SELECT 1 FROM hall_stops WHERE thread_id = ? AND at_ms BETWEEN ? AND ? LIMIT 1');
  const stopped = (from: number, to: number) => !!stopQ.get(threadId, from, to);
  const ins = db.prepare(`INSERT OR REPLACE INTO ${table} (thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended, approx) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const put = (l: LoopRow | null) => {
    if (l) ins.run(l.thread_id, l.a_id, l.b_id, l.start_ms, l.end_ms, l.turns, l.rounds, l.ended, l.approx);
  };
  for (const h of hops) {
    if (s.turn && s.turn.id === h.message_id) {
      s.turn.to.push(h.recipient_id);
      continue;
    }
    if (s.turn) put(feedTurn(threadId, s, s.turn, isPerson, stopped));
    s.turn = { id: h.message_id, from: h.from_id, to: [h.recipient_id], at: h.created_ms, outcome: h.outcome, approx: h.approx };
  }
  if (more) {
    const last = hops[hops.length - 1]!;
    db.prepare('UPDATE hall_loop_state SET at_ms = ?, message_id = ?, recipient_id = ?, state = ? WHERE thread_id = ?').run(last.created_ms, last.message_id, last.recipient_id, JSON.stringify(s), threadId);
    return { done: false, read: hops.length };
  }
  // The end of the conversation: its last turn and run closed, and the slot published (one pointer row).
  if (s.turn) put(feedTurn(threadId, s, s.turn, isPerson, stopped));
  put(closeRun(threadId, s.run, stopped));
  db.prepare('INSERT INTO hall_loop_live (thread_id, slot) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET slot = excluded.slot').run(threadId, saved.slot);
  db.prepare('DELETE FROM hall_loop_state WHERE thread_id = ?').run(threadId);
  // Changed while it was being rebuilt: its mark stays (a newer generation), and the next pass builds it again.
  db.prepare('DELETE FROM hall_dirty_threads WHERE thread_id = ? AND gen = ?').run(threadId, saved.gen);
  return { done: true, read: hops.length };
}

/** Old loops let go, a batch from each slot (by its end-time index). */
export function pruneLoops(db: DB, before: number, limit = LOOP_LIMITS.chunk / 2): number {
  let n = 0;
  for (const s of SLOT) n += db.prepare(`DELETE FROM hall_loops_${s} WHERE (thread_id, a_id, b_id, start_ms) IN (SELECT thread_id, a_id, b_id, start_ms FROM hall_loops_${s} WHERE end_ms < ? LIMIT ?)`).run(before, limit).changes;
  return n;
}

/** Rebuilds one conversation completely (tests; a pass does it a chunk at a time). */
export function rebuildThreadLoops(db: DB, threadId: string, isPerson: (id: string) => boolean): number {
  const gen = (db.prepare('SELECT gen FROM hall_dirty_threads WHERE thread_id = ?').get(threadId) as { gen: number } | undefined)?.gen ?? 0;
  db.prepare('DELETE FROM hall_loop_state WHERE thread_id = ?').run(threadId);
  while (!rebuildChunk(db, threadId, gen, isPerson).done);
  return (db.prepare('SELECT COUNT(*) AS n FROM hall_loops WHERE thread_id = ?').get(threadId) as { n: number }).n;
}

/**
 * The `hall` loop's H1 step: loops for every conversation whose hops or stops changed, a short transaction at a time
 * (at most LOOP_LIMITS.chunk hops each: several small conversations, or a chunk of a long one), no new one once `budgetMs`
 * is spent (the rest next pass); then old loops and seen times pruned. Returns how many chunks it rebuilt (0: nothing to do).
 */
export function foldLoops(db: DB, now: number, budgetMs = LOOP_LIMITS.budgetMs): number {
  const t0 = Date.now();
  db.transaction(() => {
    pruneLoops(db, now - HOP_KEEP_DAYS * DAY_MS);
    db.prepare('DELETE FROM hall_seen WHERE (kind, item_id) IN (SELECT kind, item_id FROM hall_seen WHERE seen_ms < ? LIMIT 2000)').run(now - SEEN_KEEP_DAYS * DAY_MS);
  }).immediate();
  const isPerson = personCheck(db);
  const nextDirty = db.prepare('SELECT thread_id, gen FROM hall_dirty_threads WHERE thread_id > ? ORDER BY thread_id LIMIT 1');
  let after = '';
  let chunks = 0;
  for (;;) {
    const left = db
      .transaction(() => {
        let room = LOOP_LIMITS.chunk;
        while (room > 0) {
          const th = nextDirty.get(after) as { thread_id: string; gen: number } | undefined;
          if (!th) return false;
          const r = rebuildChunk(db, th.thread_id, th.gen, isPerson, room);
          chunks++;
          room -= r.read + LOOP_OVERHEAD;
          // A long one not finished: it carries on in the next transaction, from where it got to.
          if (!r.done) return true;
          after = th.thread_id;
        }
        return true;
      })
      .immediate();
    if (!left || Date.now() - t0 >= budgetMs) break;
  }
  return chunks;
}
