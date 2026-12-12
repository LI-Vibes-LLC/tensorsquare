import { SquareError, newId } from '@tensorsquare/contracts';
import { getSetting } from '../../db.js';
import { getPrincipal } from '../../principals.js';
import { zonedDate } from '../../schedule/cron.js';
import type { MessageKind, Square } from '../../square.js';
import { ownerZone } from '../budget.js';
import { HALL_SETTING } from '../switch.js';
import { RUNG_LIMITS } from './plan.js';
import { tagRefusal } from './seams.js';
import { benchSendCheck } from '../bench/sendcheck.js';

// The one Hall check in the send path (H-14; H3's and H4's joined at integration 2). Square.submit calls it
// once, inside its IMMEDIATE transaction, after the Square's own limits (loop, rate) and before anything is written. It
// does indexed lookups only:
//   0. the bench (H4, bench/sendcheck.ts): a bench thread's state, deadline, members and turns; an agent in bench work.
//      This step runs with the Hall on or off (it only restricts); steps 1 to 3 enforce plans, so only while it is on.
//   1. the thread's cap (hall_thread_caps, by thread id): a loop run's or a bench run's turns and deadline; for a bench
//      run, a recipient outside its members is held ("bench run");
//   2. the pair's cap (hall_edge_caps, by sender and recipients): today's count against the daily cap, and the loop an
//      event opens (the writer's first message to the reviewer in a new conversation starts a run);
//   3. the sender's rung (hall_ladders, by sender): a question that would leave more open than the rung allows.
// It only ever refuses (throws) or holds (returns the recipients to hold, and why). It never lets through anything the
// Square would have stopped: the Square's own checks ran first and its later ones still run. It never applies to the
// owner's own messages; with the Hall off and no bench work it returns after step 0's two lookups. Every refusal is
// HALL_LIMIT (one code for the Hall's send refusals), tagged so it is counted after the rollback. What it writes is its own bookkeeping (turns used, today's
// count, the run an event opens), in the same transaction as the send, so two sends racing at a cap admit one (H-8).

export interface GateInput {
  senderId: string;
  /** The owner or a member: never checked. */
  human: boolean;
  threadId: string;
  /** No thread yet: this message opens it. */
  newThread: boolean;
  kind: MessageKind;
  /** held: the copy the Square's own mediation already holds for the owner (M2-2), before this check adds its own holds. */
  recipients: { id: string; human: boolean; held?: boolean }[];
  now: number;
}

interface CapRow {
  thread_id: string;
  kind: 'loop' | 'bench';
  ref_id: string;
  turns_allowed: number;
  turns_used: number;
  deadline_ms: number;
  members: string | null;
  reached_ms: number | null;
  closed_ms: number | null;
}

const OPEN_REQUEST_STATES = "('held','queued','delivered','claimed','needs_input')";

/** The recipients to hold, and why; null when the Hall has nothing to say. Throws to refuse. */
export function hallGate(sq: Pick<Square, 'config' | 'db'>, g: GateInput): Map<string, string> | null {
  if (g.human) return null;
  const db = sq.db;
  const holds = new Map<string, string>();

  // 0. The bench (H4, integration 2: bench/sendcheck.ts): a bench thread that is closed, past its deadline, not the
  //    sender's or at its turns is refused; copies for anyone outside the run are held (never releasable); an agent in
  //    bench work writing elsewhere is held for the owner. Two indexed lookups. It runs whatever the Hall's switch says:
  //    it only restricts, and with the Hall off every bench thread has been fenced already.
  const bench = benchSendCheck(db, { id: g.senderId, kind: 'agent' }, g.newThread ? null : g.threadId, g.recipients.map((r) => ({ id: r.id, kind: r.human ? 'owner' : 'agent' })), g.now, g.kind);
  for (const id of bench.hold) holds.set(id, `${bench.reason}.`);
  // H8: copies the plan version under test in a bench run holds (its own thread only).
  for (const [id, why] of bench.also ?? []) if (!holds.has(id)) holds.set(id, why);

  // With the Hall off (or not allowed), plans aren't enforced: nothing more.
  if (!sq.config.hallCeiling || getSetting(db, HALL_SETTING) === 'off') return holds.size ? holds : null;
  const agents = g.recipients.filter((r) => !r.human).map((r) => r.id);

  // 1. The thread's cap.
  const cap = g.newThread ? undefined : (db.prepare('SELECT * FROM hall_thread_caps WHERE thread_id = ?').get(g.threadId) as CapRow | undefined);
  if (cap) {
    const what = cap.kind === 'loop' ? 'loop run' : 'test run';
    if (cap.closed_ms !== null) throw tagRefusal(new SquareError('HALL_LIMIT', `This conversation was a ${what}, and the run has ended. Only the owner can continue it.`), 'thread_cap');
    if (g.now >= cap.deadline_ms) throw tagRefusal(new SquareError('HALL_LIMIT', `This ${what}’s time is up, so it stops here. The owner has been told.`), 'thread_cap');
    if (cap.turns_used >= cap.turns_allowed) throw tagRefusal(new SquareError('HALL_LIMIT', `This ${what} has used all ${cap.turns_allowed} of its turns, so it stops here. The owner has been told and can start another run.`), 'thread_cap');
    if (cap.members !== null) {
      const members = new Set(JSON.parse(cap.members) as string[]);
      for (const id of agents) if (!members.has(id)) holds.set(id, 'Held: this is a test run, and they aren’t part of it (bench run).');
    }
  }

  // 2. The pair's caps (and an event loop it opens).
  let capsRead: { to_id: string; daily_cap: number | null; day: string | null; count: number; opens_loop: string | null }[] = [];
  if (agents.length || g.recipients.length) {
    const ids = g.recipients.map((r) => r.id);
    capsRead = db.prepare(`SELECT to_id, daily_cap, day, count, opens_loop FROM hall_edge_caps WHERE from_id = ? AND to_id IN (${ids.map(() => '?').join(',')})`).all(g.senderId, ...ids) as typeof capsRead;
  }
  let today: string | null = null;
  const dayNow = () => (today ??= zonedDate(g.now, ownerZone(db)));
  for (const c of capsRead) {
    if (c.daily_cap === null) continue;
    const used = c.day === dayNow() ? c.count : 0;
    if (used >= c.daily_cap) {
      const to = getPrincipal(db, c.to_id)?.name ?? 'them';
      throw tagRefusal(new SquareError('HALL_LIMIT', `Messages to ${to} have reached the owner’s cap of ${c.daily_cap} a day, so this one wasn’t sent. It opens again tomorrow.`, { retryAfterSec: 3600 }), 'edge_cap');
    }
  }
  let opens: { loopId: string; reviewerId: string } | null = null;
  if (g.newThread) {
    // Every event loop this new conversation would open is checked (QC-h3-1). One conversation is one run of one loop:
    // a message that would start two loops at once (its writer to two loops' reviewers) is refused, so no loop's pause,
    // cap or run log is passed by.
    const loops = [...new Set(capsRead.filter((c) => c.opens_loop !== null).map((c) => c.opens_loop!))];
    const starting = loops.map((id) => eventLoop(sq, id, g, dayNow)).filter((x): x is { loopId: string; reviewerId: string } => x !== null);
    if (starting.length > 1) throw tagRefusal(new SquareError('HALL_LIMIT', 'This would start more than one of the owner’s loops at once. Start each loop in a conversation of its own.'), 'loop');
    opens = starting[0] ?? null;
  }

  // 3. The sender's rung: open questions to agents, across messages, not recipients of one message.
  if (g.kind === 'ask' && agents.length) {
    const ladder = db.prepare('SELECT rung FROM hall_ladders WHERE agent_id = ?').get(g.senderId) as { rung: number } | undefined;
    if (ladder) {
      const limit = RUNG_LIMITS[ladder.rung - 1] ?? 1;
      const open = (db.prepare(`SELECT COUNT(*) AS n FROM requests r JOIN principals p ON p.id = r.recipient_id WHERE r.asker_id = ? AND r.state IN ${OPEN_REQUEST_STATES} AND p.kind NOT IN ('owner','member')`).get(g.senderId) as { n: number }).n;
      if (open + agents.length > limit)
        throw tagRefusal(new SquareError(
          'HALL_LIMIT',
          `On its trust ladder you may have ${limit === 1 ? 'one question' : `${limit} questions`} open at a time with other agents (rung ${ladder.rung}); you have ${open} open${agents.length > 1 ? ` and this asks ${agents.length}` : ''}. Wait for an answer, or ask fewer at once. The owner raises the rung.`,
        ), 'rung');
    }
  }

  // Admitted: the bookkeeping, in the send's own transaction.
  if (cap) db.prepare('UPDATE hall_thread_caps SET turns_used = turns_used + 1, reached_ms = CASE WHEN turns_used + 1 >= turns_allowed THEN ? ELSE reached_ms END WHERE thread_id = ?').run(g.now, cap.thread_id);
  for (const c of capsRead) if (c.daily_cap !== null) db.prepare('UPDATE hall_edge_caps SET count = CASE WHEN day = ? THEN count + 1 ELSE 1 END, day = ? WHERE from_id = ? AND to_id = ?').run(dayNow(), dayNow(), g.senderId, c.to_id);
  // M1-19: a loop starts only when its reviewer gets the opening message now: one held (the writer contained by a test
  // run, or the copy held for the bench) never starts a live loop.
  // M2-2: nor one the Square's mediation holds for the owner's review: until it is released the reviewer has no
  // question. (Released later, the conversation goes on as any other between them, under their line's caps.)
  if (opens && !holds.has(opens.reviewerId) && !g.recipients.some((r) => r.id === opens!.reviewerId && r.held)) startEventRun(sq, opens.loopId, g);
  return holds.size ? holds : null;
}

interface LoopGate {
  id: string;
  plan_id: string;
  writer_id: string;
  reviewer_id: string;
  members: string;
  round_cap: number;
  minutes_cap: number;
  daily_cap: number;
  state: string;
}

/** An event-woken loop this new conversation opens: refused while the loop is paused or at its runs for the day. */
function eventLoop(sq: Pick<Square, 'db'>, loopId: string, g: GateInput, dayNow: () => string): { loopId: string; reviewerId: string } | null {
  const l = sq.db.prepare("SELECT id, plan_id, writer_id, reviewer_id, members, round_cap, minutes_cap, daily_cap, state FROM hall_plan_loops WHERE id = ? AND wake = 'event'").get(loopId) as LoopGate | undefined;
  if (!l || l.writer_id !== g.senderId) return null;
  if (l.state !== 'active') throw tagRefusal(new SquareError('HALL_LIMIT', 'This loop is paused by the owner’s plan, so it can’t start now. The owner resumes it.'), 'loop');
  if (sq.db.prepare('SELECT 1 FROM hall_loop_runs WHERE loop_id = ? AND ended_ms IS NULL').get(l.id)) throw tagRefusal(new SquareError('HALL_LIMIT', 'This loop already has a run going: carry on in that conversation.'), 'loop');
  const tz = ownerZone(sq.db);
  const runs = (sq.db.prepare('SELECT started_ms FROM hall_loop_runs WHERE loop_id = ? AND started_ms > ?').all(l.id, g.now - 2 * 86_400_000) as { started_ms: number }[]).filter((r) => zonedDate(r.started_ms, tz) === dayNow()).length;
  if (runs >= l.daily_cap) throw tagRefusal(new SquareError('HALL_LIMIT', `This loop has run ${runs} times today, its cap. It can run again tomorrow.`), 'loop');
  return { loopId: l.id, reviewerId: l.reviewer_id };
}

function startEventRun(sq: Pick<Square, 'db'>, loopId: string, g: GateInput): void {
  const l = sq.db.prepare('SELECT id, plan_id, writer_id, reviewer_id, members, stop, round_cap, minutes_cap, check_json FROM hall_plan_loops WHERE id = ?').get(loopId) as LoopGate & { stop: string; check_json: string | null };
  const runId = newId('hallLoopRun');
  const turns = l.round_cap * (JSON.parse(l.members) as string[]).length;
  sq.db.prepare("INSERT INTO hall_loop_runs (id, loop_id, plan_id, thread_id, writer_id, reviewer_id, members, stop, started_by, started_ms, check_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'event', ?, ?)").run(runId, l.id, l.plan_id, g.threadId, l.writer_id, l.reviewer_id, l.members, l.stop, g.now, l.check_json);
  // This opening message is the run's first turn.
  sq.db.prepare("INSERT INTO hall_thread_caps (thread_id, kind, ref_id, turns_allowed, turns_used, deadline_ms, reached_ms) VALUES (?, 'loop', ?, ?, 1, ?, ?)").run(g.threadId, runId, turns, g.now + l.minutes_cap * 60_000, turns <= 1 ? g.now : null);
}
