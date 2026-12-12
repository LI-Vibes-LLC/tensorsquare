import { isSquareError, SquareError, newId } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../../principals.js';
import { nextDue, zonedDate } from '../../schedule/cron.js';
import type { Square } from '../../square.js';
import { ownerZone } from '../budget.js';
import { hallOn } from '../switch.js';
import { inOpenBench } from '../bench/sendcheck.js';
import { withdrawThreadDb } from '../bench/close.js';
import { benchPushHeld } from '../bench/judge.js';

// Loop runs: each run is a conversation with a row in hall_thread_caps, so the gate (gate.ts) refuses an
// agent's further message once the round cap or the time cap is reached; the owner's own messages are never blocked.
// The run log is always on (hall_loop_runs). A run starts by the owner's "Run now", at the loop's daily time (the Hall
// opens it, as Run now does), or when the writer opens a conversation with the reviewer (the gate). It ends when the
// reviewer accepts (hall_loop_accept), the owner says done or stops it, or at a cap; at a cap the owner is told on Today.
// Step-down [P, Q6 default on]: after 2 failed runs in the last 5 the loop pauses and the owner is told; only the owner
// resumes it, with a fresh confirmation (H-2, H-3).

export interface LoopRow {
  id: string;
  plan_id: string;
  label: string;
  brief: string;
  writer_id: string;
  reviewer_id: string;
  members: string;
  stop: 'reviewer_accepts' | 'check_passes' | 'owner_done' | 'round_cap';
  round_cap: number;
  minutes_cap: number;
  daily_cap: number;
  wake: 'run_now' | 'schedule' | 'event';
  wake_at: string | null;
  step_down: number;
  state: 'active' | 'paused';
  paused_ms: number | null;
  next_ms: number | null;
  noted_ms: number | null;
  /** Its automatic check, if it ends on one (QC-b5-9): JSON, as the loop had it when the run began. */
  check_json: string | null;
}

export interface RunRow {
  id: string;
  loop_id: string;
  plan_id: string;
  thread_id: string;
  /** As the loop was when the run began (QC-h3-2). */
  writer_id: string;
  reviewer_id: string;
  members: string;
  stop: LoopRow['stop'];
  started_by: 'owner' | 'schedule' | 'event';
  started_ms: number;
  ended_ms: number | null;
  end_reason: EndReason | null;
  verdict: 'good' | 'failed' | null;
  noted_ms: number | null;
  /** Its automatic check, if it ends on one (QC-b5-9): JSON, as the loop had it when the run began. */
  check_json: string | null;
}
export type EndReason = 'accepted' | 'check' | 'owner_done' | 'owner_stopped' | 'round_cap' | 'time_cap' | 'plan_changed';

export const loopRow = (sq: Pick<Square, 'db'>, id: string): LoopRow | null => (typeof id === 'string' && id.length <= 80 ? ((sq.db.prepare('SELECT * FROM hall_plan_loops WHERE id = ?').get(id) as LoopRow | undefined) ?? null) : null);
export const runRow = (sq: Pick<Square, 'db'>, id: string): RunRow | null => (typeof id === 'string' && id.length <= 40 ? ((sq.db.prepare('SELECT * FROM hall_loop_runs WHERE id = ?').get(id) as RunRow | undefined) ?? null) : null);

/** The next time a loop that starts every day at HH:MM starts, in the owner's time zone. */
export function nextScheduledStart(sq: Pick<Square, 'db'>, at: string, now: number): number | null {
  return nextDue({ type: 'daily', at }, ownerZone(sq.db), now);
}

/** The runs a loop has started today, in the owner's time zone. */
export function runsToday(sq: Pick<Square, 'db'>, loopId: string, now: number): number {
  const tz = ownerZone(sq.db);
  const day = zonedDate(now, tz);
  return (sq.db.prepare('SELECT started_ms FROM hall_loop_runs WHERE loop_id = ? AND started_ms > ?').all(loopId, now - 2 * 86_400_000) as { started_ms: number }[]).filter((r) => zonedDate(r.started_ms, tz) === day).length;
}

const VERDICT_OF: Record<EndReason, 'good' | 'failed' | null> = { accepted: 'good', check: 'good', owner_done: 'good', owner_stopped: null, round_cap: 'failed', time_cap: 'failed', plan_changed: null };

/** Ends a run (if open) and closes its conversation's cap: no more agent turns in it. In the caller's transaction. */
export function closeRun(sq: Pick<Square, 'db'>, runId: string, reason: EndReason, verdict: 'good' | 'failed' | null, now: number): boolean {
  const r = sq.db.prepare('UPDATE hall_loop_runs SET ended_ms = ?, end_reason = ?, verdict = COALESCE(verdict, ?) WHERE id = ? AND ended_ms IS NULL').run(now, reason, verdict, runId);
  const run = runRow(sq, runId);
  if (run) sq.db.prepare('UPDATE hall_thread_caps SET closed_ms = COALESCE(closed_ms, ?) WHERE thread_id = ? AND ref_id = ?').run(now, run.thread_id, runId);
  return r.changes > 0;
}

/**
 * What an ended run left waiting, withdrawn (M1-22, M2-7): the question that opened it (the owner's own, so named) and
 * the members' pending work among themselves (their remote tasks cancelled), as a loop's teardown does. In the caller's
 * transaction. Used by Stop and by every plan change that ends a run (retiring the plan, removing the loop).
 */
export function withdrawRunWork(sq: Pick<Square, 'db'>, threadId: string | null, now: number): void {
  if (!threadId) return;
  const opening = (
    sq.db.prepare('SELECT r.id FROM requests r WHERE r.thread_id = ? AND r.ask_message_id = (SELECT id FROM messages WHERE thread_id = ? ORDER BY created_ms LIMIT 1)').all(threadId, threadId) as { id: string }[]
  ).map((r) => r.id);
  withdrawThreadDb(sq.db, threadId, opening, now, { fence: false });
}

/** Ends a run for a reason, with the verdict that reason gives, then checks the loop's step-down. */
export function finishRun(sq: Square, runId: string, reason: EndReason, actor: string, now = sq.now()): boolean {
  const run = runRow(sq, runId);
  if (!run || run.ended_ms !== null) return false;
  // Ending a run only takes turns away: it takes effect first, and is logged after, even if history can't be written
  // then (v0.2.1 AC-28; QC-h3-5). A history failure never keeps a run open.
  closeRun(sq, runId, reason, VERDICT_OF[reason], now);
  sq.logAfterRestrictive({ type: 'hall.loop_run_ended', actor, chain: [actor], subject: run.loop_id, payload: { run: runId, reason } });
  if (VERDICT_OF[reason] === 'failed') stepDownLoop(sq, run.loop_id, now);
  return true;
}

/** After 2 failed runs in the last 5, a loop with step-down on pauses (the safe direction) and the owner is told. */
export function stepDownLoop(sq: Square, loopId: string, now: number): boolean {
  const l = loopRow(sq, loopId);
  if (!l || !l.step_down || l.state !== 'active') return false;
  const last = sq.db.prepare('SELECT verdict FROM hall_loop_runs WHERE loop_id = ? AND ended_ms IS NOT NULL AND started_ms >= ? ORDER BY started_ms DESC, rowid DESC LIMIT 5').all(loopId, l.paused_ms ?? 0) as { verdict: string | null }[];
  if (last.filter((r) => r.verdict === 'failed').length < 2) return false;
  // Restrictive: paused first, logged after (QC-h3-5).
  sq.db.prepare("UPDATE hall_plan_loops SET state = 'paused', paused_ms = ?, noted_ms = NULL WHERE id = ?").run(now, loopId);
  sq.logAfterRestrictive({ type: 'hall.loop_paused', actor: 'system', chain: ['system'], subject: loopId, payload: { why: 'step_down', failed: 2, of: last.length } });
  return true;
}

function mustLoop(sq: Square, id: string): LoopRow {
  const l = loopRow(sq, id);
  if (!l) throw new SquareError('NOT_FOUND', 'No such loop.');
  return l;
}
function mustRun(sq: Square, id: string): RunRow {
  const r = runRow(sq, id);
  if (!r) throw new SquareError('NOT_FOUND', 'No such run.');
  return r;
}

const DEFAULT_BRIEF = (l: LoopRow, writer: string, reviewer: string) =>
  `This is a run of the loop “${l.label}”. ${writer}: do the work, then ask ${reviewer} to review it in this conversation. ${reviewer}: review it; when it is right, accept it with hall_loop_accept. Each of you has ${l.round_cap} turn${l.round_cap === 1 ? '' : 's'} and the run has ${l.minutes_cap} minutes; hall_loop_status shows what is left.`;

/**
 * Starts a run: a message from the owner to the writer opens its conversation, and the run and its cap are written in the
 * same transaction as that message (Square.submit's onWritten), so no agent turn can come before the cap.
 */
/** A start that lost a race with an Apply (QC-b5-3): nothing was sent; a scheduled start tries again next minute. */
export const CONTRACT_CHANGED = 'This loop’s contract changed while its run was starting: nothing was sent. Start it again.';
/** What a run's question and record are made from: compared under the send's lock (QC-b5-3). */
const contractOf = (l: LoopRow) => JSON.stringify([l.plan_id, l.writer_id, l.reviewer_id, l.members, l.stop, l.brief, l.label, l.round_cap, l.minutes_cap, l.check_json]);

export function startRun(sq: Square, owner: Principal, loopId: string, opts: { text?: string; by: 'owner' | 'schedule'; occurrence?: { due: number; next: number | null } }): { run_id: string; thread_id: string } {
  const now = sq.now();
  if (sq.paused()) throw new SquareError('PAUSED', 'Your Square is paused: nothing runs until you resume it.');
  const l = mustLoop(sq, loopId);
  const plan = sq.db.prepare("SELECT name FROM hall_plans WHERE id = ? AND state = 'active'").get(l.plan_id) as { name: string } | undefined;
  if (!plan) throw new SquareError('CONFLICT', 'Its plan isn’t applied.');
  if (l.state !== 'active') throw new SquareError('CONFLICT', 'This loop is paused: resume it first.');
  if (sq.db.prepare('SELECT 1 FROM hall_loop_runs WHERE loop_id = ? AND ended_ms IS NULL').get(l.id)) throw new SquareError('CONFLICT', 'This loop already has a run going. Stop it, or let it finish, first.');
  const today = runsToday(sq, l.id, now);
  if (today >= l.daily_cap) throw new SquareError('HALL_LIMIT', `This loop has run ${today} time${today === 1 ? '' : 's'} today, its cap of ${l.daily_cap}. It can run again tomorrow.`);
  const writer = getPrincipal(sq.db, l.writer_id);
  const reviewer = getPrincipal(sq.db, l.reviewer_id);
  if (!writer || writer.status !== 'active' || !reviewer || reviewer.status !== 'active') throw new SquareError('CONFLICT', 'Its writer or its reviewer is disabled or removed.');
  const text = (opts.text ?? '').trim() || l.brief.trim() || DEFAULT_BRIEF(l, writer.name, reviewer.name);
  if (text.length > 4000) throw new SquareError('INVALID_REQUEST', 'Keep the brief under 4,000 characters.');
  const runId = newId('hallLoopRun');
  let threadId = '';
  sq.submit({
    sender: owner,
    binding: 'owner_ui',
    intent: 'ask',
    to: [writer.id],
    text,
    title: `Loop: ${l.label}`,
    onWritten: (messageId) => {
      threadId = (sq.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(messageId) as { thread_id: string }).thread_id;
      // In the send's own transaction: checked again (another process may have started one meanwhile), then the run,
      // its cap and its history entry, or none of them and no message.
      // The Hall still on and the Square not paused, as they are now (QC-h3-6): a request that passed the router's check
      // before the owner switched the Hall off or paused the Square starts nothing (submit doesn't stop the owner's own
      // messages for a pause).
      if (!hallOn(sq)) throw new SquareError('NOT_FOUND', 'Not found.');
      if (sq.paused()) throw new SquareError('PAUSED', 'Your Square is paused: nothing runs until you resume it.');
      const cur = loopRow(sq, l.id);
      if (!cur || cur.state !== 'active') throw new SquareError('CONFLICT', 'This loop was paused or removed meanwhile.');
      // QC-b5-3: the run's contract is one snapshot: the one its question was written from. An Apply between reading it
      // and this lock (roles swapped, a member added, the brief or caps changed) means nothing is sent and nothing recorded.
      if (contractOf(cur) !== contractOf(l)) throw new SquareError('CONFLICT', CONTRACT_CHANGED);
      // QC-b5-4: a scheduled occurrence is consumed with its run, once: one already taken (a crash after its run, before
      // the sweep moved on) starts nothing again.
      if (opts.occurrence && sq.db.prepare('UPDATE hall_plan_loops SET next_ms = ? WHERE id = ? AND next_ms = ?').run(opts.occurrence.next, cur.id, opts.occurrence.due).changes !== 1) throw new SquareError('CONFLICT', 'This scheduled run has started already.');
      if (!sq.db.prepare("SELECT 1 FROM hall_plans WHERE id = ? AND state = 'active'").get(cur.plan_id)) throw new SquareError('CONFLICT', 'Its plan was undone or retired meanwhile.');
      if (sq.db.prepare('SELECT 1 FROM hall_loop_runs WHERE loop_id = ? AND ended_ms IS NULL').get(l.id)) throw new SquareError('CONFLICT', 'This loop already has a run going.');
      if (runsToday(sq, l.id, now) >= cur.daily_cap) throw new SquareError('HALL_LIMIT', 'This loop has reached its runs for today.');
      sq.log({ type: 'hall.loop_run_started', actor: owner.id, chain: [owner.id], subject: l.id, payload: { run: runId, by: opts.by, thread: threadId } });
      // The run keeps who writes, reviews and takes part, and what ends it, as they are now (QC-h3-2).
      const curMembers = JSON.parse(cur.members) as string[];
      sq.db
        .prepare('INSERT INTO hall_loop_runs (id, loop_id, plan_id, thread_id, writer_id, reviewer_id, members, stop, started_by, started_ms, check_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(runId, cur.id, cur.plan_id, threadId, cur.writer_id, cur.reviewer_id, cur.members, cur.stop, opts.by, now, cur.check_json);
      sq.db.prepare("INSERT INTO hall_thread_caps (thread_id, kind, ref_id, turns_allowed, turns_used, deadline_ms) VALUES (?, 'loop', ?, ?, 0, ?)").run(threadId, runId, cur.round_cap * curMembers.length, now + cur.minutes_cap * 60_000);
    },
  });
  return { run_id: runId, thread_id: threadId };
}

/** The owner ends a run: done (the work is right: verified) or stopped (no verdict). */
export function endRunByOwner(sq: Square, owner: Principal, runId: string, how: 'done' | 'stop'): { ended: boolean } {
  const run = mustRun(sq, runId);
  if (run.ended_ms !== null) return { ended: false };
  const ended = sq.db
    .transaction(() => {
      const out = finishRun(sq, runId, how === 'done' ? 'owner_done' : 'owner_stopped', owner.id);
      // M1-22: Stop withdraws what the run left waiting: the question that opened it (the owner's own, so named) and the
      // members' pending work among themselves, as a loop's teardown does. Nothing is handed over after it.
      if (out && how === 'stop') withdrawRunWork(sq, run.thread_id, sq.now());
      return out;
    })
    .immediate();
  return { ended };
}

/** The owner's verdict on a run that ended: good (verified) or not; a failure counts towards the loop's step-down. */
export function judgeRun(sq: Square, owner: Principal, runId: string, verdict: 'good' | 'failed'): { verdict: 'good' | 'failed' } {
  const run = mustRun(sq, runId);
  if (run.ended_ms === null) throw new SquareError('CONFLICT', 'The run is still going: end it first.');
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.loop_run_judged', actor: owner.id, chain: [owner.id], subject: run.loop_id, payload: { run: runId, verdict } });
      sq.db.prepare('UPDATE hall_loop_runs SET verdict = ? WHERE id = ?').run(verdict, runId);
      if (verdict === 'failed') stepDownLoop(sq, run.loop_id, sq.now());
    })
    .immediate();
  return { verdict };
}

/** Pause (restrictive: at once) or resume (a widening: the caller asks for a fresh confirmation first). */
export function setLoopState(sq: Square, owner: Principal, loopId: string, state: 'active' | 'paused', opts: { confirm: () => void }): { state: 'active' | 'paused' } {
  const l = mustLoop(sq, loopId);
  if (l.state === state) return { state };
  const now = sq.now();
  if (state === 'active') {
    opts.confirm();
    sq.assertMayExpand();
    sq.db
      .transaction(() => {
        sq.log({ type: 'hall.loop_resumed', actor: owner.id, chain: [owner.id], subject: l.id, payload: {} });
        // Resumed: its step-down counts the runs from here.
        sq.db.prepare("UPDATE hall_plan_loops SET state = 'active', paused_ms = ?, noted_ms = ?, next_ms = ? WHERE id = ?").run(now, now, l.wake === 'schedule' && l.wake_at ? nextScheduledStart(sq, l.wake_at, now) : null, l.id);
      })
      .immediate();
  } else {
    sq.db.prepare("UPDATE hall_plan_loops SET state = 'paused', paused_ms = ?, noted_ms = ? WHERE id = ?").run(now, now, l.id);
    sq.logAfterRestrictive({ type: 'hall.loop_paused', actor: owner.id, chain: [owner.id], subject: l.id, payload: { why: 'owner' } });
  }
  return { state };
}

/** The run's reviewer accepts the work (H3): it can only end the run, never start or widen anything. */
export function acceptRun(sq: Square, me: Principal, threadId: string): { ended: true; run_id: string } {
  type Cap = { ref_id: string; closed_ms: number | null; reached_ms: number | null; deadline_ms: number };
  const capOf = () => (typeof threadId === 'string' && threadId.length <= 40 ? (sq.db.prepare("SELECT ref_id, closed_ms, reached_ms, deadline_ms FROM hall_thread_caps WHERE thread_id = ? AND kind = 'loop'").get(threadId) as Cap | undefined) : undefined);
  const first = capOf();
  const seen = first ? runRow(sq, first.ref_id) : null;
  // Its reviewer as the run began, never the loop's reviewer now (QC-h3-2): a later version that swaps the roles can't
  // let the writer accept its own work.
  if (!first || !seen || seen.reviewer_id !== me.id) throw new SquareError('NOT_FOUND', 'No loop run you review in that conversation.');
  if (seen.stop !== 'reviewer_accepts') throw new SquareError('CONFLICT', 'This loop doesn’t end on the reviewer’s acceptance: it ends at its caps or when the owner says done.');
  // QC-b2-8 (H-9): a paused Square changes nothing on an agent's word; QC-b2-3 (H-7): an agent in a test run (or still
  // contained after one) touches nothing outside it, so it can't end a loop run there. Checked again under the lock.
  const fence = () => {
    if (sq.paused()) throw new SquareError('PAUSED', 'Your Square is paused: nothing changes until the owner resumes it.');
    // (A loop run inside its own test run's conversation is the run it was given: that one it may still accept.)
    if (inOpenBench(sq.db, me.id, sq.now()) && !sq.db.prepare('SELECT 1 FROM hall_bench_members WHERE thread_id = ? AND principal_id = ?').get(threadId, me.id)) throw new SquareError('FORBIDDEN', 'You are in a TensorHall test run: you can’t accept a loop run outside it during the run. Answer in the run’s conversation instead.');
  };
  fence();
  // Decided under the write lock: a run that has reached its round or time cap ends there, as a cap, never as accepted
  // (QC-h3-8).
  const out = sq.db
    .transaction((): 'accepted' | 'ended' | 'round_cap' | 'time_cap' => {
      fence();
      const cap = capOf();
      const run = cap ? runRow(sq, cap.ref_id) : null;
      if (!cap || !run || run.ended_ms !== null || cap.closed_ms !== null) return 'ended';
      const now = sq.now();
      if (cap.reached_ms !== null || now >= cap.deadline_ms) {
        const reason = cap.reached_ms !== null && cap.reached_ms <= cap.deadline_ms ? 'round_cap' : 'time_cap';
        finishRun(sq, run.id, reason, 'system', cap.reached_ms ?? cap.deadline_ms);
        return reason;
      }
      finishRun(sq, run.id, 'accepted', me.id, now);
      return 'accepted';
    })
    .immediate();
  if (out === 'ended') throw new SquareError('CONFLICT', 'That run has ended already.');
  if (out !== 'accepted') throw new SquareError('CONFLICT', `That run reached its ${out === 'round_cap' ? 'round' : 'time'} cap before it was accepted, so it ended there. The owner can still mark it good.`);
  return { ended: true, run_id: seen.id };
}

/**
 * Whether a loop run's automatic check has passed (QC-b5-9), from the Square's own rows, never an agent's word: the
 * question that opened the run (the owner's to the writer, or the writer's to the reviewer for an event-woken loop) has
 * been answered; or a hand-off to the named member in the run's conversation has come back.
 */
export function loopCheckDoneAt(sq: Square, r: { thread_id: string; check_json: string; started_by: string; writer_id: string; reviewer_id: string }): number | null {
  const db = sq.db;
  let c: { kind: string; agent_id?: string };
  try {
    c = JSON.parse(r.check_json) as { kind: string; agent_id?: string };
  } catch {
    return null;
  }
  // QC-ab4-11: one still waiting to be collected counts only if the inbox would hand it over now, by its own checks: not
  // held back by a mediation tightened since it was sent (the inbox re-holds it then), nor waiting on a held vendor in
  // bench work. (Waiting for the reader to collect it would make every loop wait on its asker's next look.)
  const reaches = (messageId: string, recipientId: string, senderId: string, state: string): boolean =>
    state !== 'queued' || (!sq.staleMediation(messageId, recipientId, senderId) && !benchPushHeld(db, { message_id: messageId, recipient_id: recipientId }, sq.now()));
  // When it was met, as recorded (QC-b6-4): the answer's own time; the hand-off's return. Either only once it has passed
  // mediation to whom it is for (M2-6): an answer or a hand-back held (for the owner's review, or by a test run's
  // containment, which is never released) hasn't reached them, so it passes nothing.
  if (c.kind === 'answered') {
    const first = db.prepare('SELECT id FROM messages WHERE thread_id = ? ORDER BY created_ms LIMIT 1').get(r.thread_id) as { id: string } | undefined;
    if (!first) return null;
    // M1-14: the request the opening question made, by the ask it began with (a needs-input round moves message_id on to
    // the latest question in it); message_id for one recorded before ask_message_id existed. M2-1: the designated
    // recipient's own request (the writer's for a run the owner or a schedule started, the reviewer's for an event-woken
    // one): another recipient of the same question answering passes nothing.
    const recipient = r.started_by === 'event' ? r.reviewer_id : r.writer_id;
    // M3-16: when it was met is when the answer reached the asker: its own time, or, held and then released, the release
    // (reviewed_at), whichever is later; that is the time the run's deadline is compared with.
    const answered = (col: 'ask_message_id' | 'message_id') =>
      db
        .prepare(
          `SELECT m.created_ms, m.sender_id, q.answer_message_id, q.asker_id, d.state, d.reviewed_at FROM requests q JOIN messages m ON m.id = q.answer_message_id JOIN deliveries d ON d.message_id = q.answer_message_id AND d.recipient_id = q.asker_id WHERE q.${col} = ? AND q.recipient_id = ? AND q.state = 'answered' AND d.state NOT IN ('held','rejected') LIMIT 1`,
        )
        .get(first.id, recipient) as { created_ms: number; sender_id: string; answer_message_id: string; asker_id: string; state: string; reviewed_at: string | null } | undefined;
    const a = answered('ask_message_id') ?? answered('message_id');
    if (!a || !reaches(a.answer_message_id, a.asker_id, a.sender_id, a.state)) return null;
    const released = a.reviewed_at ? Date.parse(a.reviewed_at) : NaN;
    return Number.isFinite(released) ? Math.max(a.created_ms, released) : a.created_ms;
  }
  if (c.kind === 'handoff_returned' && c.agent_id) {
    const h = db
      .prepare(
        "SELECT h.returned_at, h.return_message_id, h.sender_id, (SELECT d.reviewed_at FROM deliveries d WHERE d.message_id = h.return_message_id AND d.recipient_id = h.sender_id) AS reviewed_at, (SELECT d.state FROM deliveries d WHERE d.message_id = h.return_message_id AND d.recipient_id = h.sender_id) AS d_state, (SELECT rm.sender_id FROM messages rm WHERE rm.id = h.return_message_id) AS return_sender FROM message_handoffs h JOIN messages m ON m.id = h.message_id WHERE m.thread_id = ? AND h.receiver_id = ? AND h.state = 'returned' AND (h.return_message_id IS NULL OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = h.return_message_id AND d.recipient_id = h.sender_id AND d.state NOT IN ('held','rejected'))) LIMIT 1",
      )
      .get(r.thread_id, c.agent_id) as { returned_at: string | null; return_message_id: string | null; sender_id: string; reviewed_at: string | null; d_state: string | null; return_sender: string | null } | undefined;
    if (h?.return_message_id && !reaches(h.return_message_id, h.sender_id, h.return_sender ?? c.agent_id, h.d_state ?? '')) return null;
    const t = h?.returned_at ? Date.parse(h.returned_at) : NaN;
    const released = h?.reviewed_at ? Date.parse(h.reviewed_at) : NaN;
    if (!Number.isFinite(t)) return null;
    return Number.isFinite(released) ? Math.max(t, released) : t;
  }
  return null;
}

/**
 * The worker's sweep (every minute, only while the Hall is on and the Square isn't paused): runs past their time cap or
 * at their round cap are ended (and the owner told on Today); loops due on their daily schedule are started.
 */
export function runHallShape(sq: Square): { ended: number; started: number } {
  if (!hallOn(sq) || sq.paused()) return { ended: 0, started: 0 };
  const now = sq.now();
  let ended = 0;
  let started = 0;
  // QC-b5-9: a run whose loop ends "when an automatic check passes" (its check as the run began): verified from the
  // Square's own rows each minute; once it passes, the run ends as checked, with a good verdict. From the loops (the
  // owner's plans: a roster), each one's open run by its index. First, before any cap (QC-b6-4): a check met by the
  // run's last admitted turn, or before its deadline though this sweep comes later, is the run's outcome, at the time it
  // was met; only a run whose check wasn't met in time ends at its cap below.
  const checking = sq.db
    .prepare("SELECT r.id, r.thread_id, r.check_json, r.started_by, r.writer_id, r.reviewer_id FROM hall_plan_loops l CROSS JOIN hall_loop_runs r ON r.loop_id = l.id AND r.ended_ms IS NULL WHERE r.stop = 'check_passes' AND r.check_json IS NOT NULL LIMIT 100")
    .all() as { id: string; thread_id: string; check_json: string; started_by: string; writer_id: string; reviewer_id: string }[];
  for (const r of checking) {
    const at = loopCheckDoneAt(sq, r);
    if (at === null) continue;
    const cap = sq.db.prepare("SELECT deadline_ms FROM hall_thread_caps WHERE thread_id = ? AND ref_id = ?").get(r.thread_id, r.id) as { deadline_ms: number } | undefined;
    if (cap && at > cap.deadline_ms) continue;
    if (sq.db.transaction(() => finishRun(sq, r.id, 'check', 'system', Math.min(at, now))).immediate()) ended++;
  }
  const due = sq.db.prepare("SELECT thread_id, ref_id, deadline_ms, reached_ms FROM hall_thread_caps WHERE kind = 'loop' AND closed_ms IS NULL AND (deadline_ms <= ? OR reached_ms IS NOT NULL) LIMIT 100").all(now) as { thread_id: string; ref_id: string; deadline_ms: number; reached_ms: number | null }[];
  for (const c of due) {
    const reason: EndReason = c.reached_ms !== null && c.reached_ms <= c.deadline_ms ? 'round_cap' : 'time_cap';
    if (sq.db.transaction(() => finishRun(sq, c.ref_id, reason, 'system', c.reached_ms ?? c.deadline_ms)).immediate()) ended++;
    else sq.db.prepare('UPDATE hall_thread_caps SET closed_ms = ? WHERE thread_id = ? AND closed_ms IS NULL').run(now, c.thread_id);
  }
  const owner = getPrincipal(sq.db, sq.ownerId());
  const scheduled = sq.db.prepare("SELECT id, wake_at, next_ms FROM hall_plan_loops WHERE wake = 'schedule' AND state = 'active' AND next_ms IS NOT NULL AND next_ms <= ? LIMIT 20").all(now) as { id: string; wake_at: string; next_ms: number }[];
  for (const l of scheduled) {
    if (!owner) continue;
    const next = nextScheduledStart(sq, l.wake_at, now + 60_000);
    let moveOn = true;
    try {
      // The occurrence moves on in the run's own transaction (QC-b5-4).
      startRun(sq, owner, l.id, { by: 'schedule', occurrence: { due: l.next_ms, next } });
      started++;
      moveOn = false;
    } catch (e) {
      // Skipped for the day (at its cap, a run still going, its plan retired); tried again next minute only while history
      // is catching up with its custody bounds, or after losing a race with an Apply (nothing happened either way).
      if (isSquareError(e) && (e.code === 'CUSTODY_LAG' || e.message === CONTRACT_CHANGED)) moveOn = false;
    }
    // Moved on only from the occurrence it read (never past one another start already took).
    if (moveOn) sq.db.prepare('UPDATE hall_plan_loops SET next_ms = ? WHERE id = ? AND next_ms = ?').run(next, l.id, l.next_ms);
  }
  return { ended, started };
}
