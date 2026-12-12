import { SquareError } from '@tensorsquare/contracts';
import type { DB } from '../../db.js';
import { tagRefusal } from '../shape/seams.js';
import type { PlanRules } from './planab.js';

// The bench's part of the Hall's one check on the send path (for bench threads; H-7,
// H-14). Square.submit calls benchSendCheck once, inside its IMMEDIATE transaction, before anything is written; it does
// indexed reads only and can only refuse a send or hold some of its copies. It never applies to the owner's own messages.
//
//  - In a bench thread (a run's or a judging's): once the run has ended, its deadline has passed (QC-h4-3: checked here,
//    in the send's own transaction, not only by the worker), or its agents have used their turns, an agent's message is
//    refused in plain words. A copy for anyone outside the run's members is held, can't be released (benchReleaseGuard)
//    and is rejected when the run ends.
//  - Anywhere else: a message from an agent in bench work (open, or closed less than CONTAIN_AFTER_MS ago: QC-h4-4, so
//    work it was already given can't act outside), to anyone but the owner, is held for the owner (H-7).
// The same "in bench work" test fences an agent's connection changes and model calls (contain.ts), its work-layer changes
// and its TensorBank saves (benchWriteGuard, QC-h4-1, QC-h4-2).
// Integration 2: this is step 0 of the Hall's one send check (shape/gate.ts hallGate), which Square.submit calls once.
// Its refusals use the Hall's one code, HALL_LIMIT, and are counted (hall_refusals, kind 'bench'). Containment does not
// depend on the Hall's switch: it only ever restricts.

export const BENCH_HOLD_REASON = 'Held: a TensorHall test run (bench run). Nobody outside the run receives its messages; this copy is discarded when the run ends';
export const BENCH_SIDE_HOLD_REASON = 'Held: sent while this agent was in a TensorHall test run (bench run). It goes only if you approve it';
/** After a run or judging closes, its members stay contained this long (work already given to them can't act outside). */
export const CONTAIN_AFTER_MS = 30 * 60_000;

export interface BenchDecision {
  /** Recipients whose copies are held. */
  hold: ReadonlySet<string>;
  reason: string;
  /** H8: members' copies held by the plan version under test in this run, each with its own reason. */
  also?: ReadonlyMap<string, string>;
}

export const PLAN_HOLD_REASON = 'Held: the plan under test in this TensorHall test run has these wait for your approval';

/**
 * H8 (plans as an A/B kind, stricter-or-equal only): the plan version under test in this run, inside its thread only. It
 * can only refuse or hold more (H-14): a pair it holds is held for the owner; a pair at its cap, or an agent at its open
 * questions, is refused in plain words. Indexed reads in the run's own (small) thread.
 */
function planUnderTest(db: DB, rules: PlanRules, senderId: string, threadId: string, recipients: readonly Party[], kind: string | undefined): Map<string, string> {
  const name = (id: string) => (db.prepare('SELECT name FROM principals WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? 'that agent';
  const limit = rules.rungs[senderId];
  // M3-2: as the live gate counts a rung (hall/shape/gate.ts): questions open with agents, and only an ask of agents is
  // held to it; an ask of the owner neither counts nor is counted.
  const agents = recipients.filter((r) => !humanKind(r.kind));
  if (limit !== undefined && kind === 'ask' && agents.length) {
    const open = (db.prepare("SELECT COUNT(*) AS n FROM requests r JOIN principals p ON p.id = r.recipient_id WHERE r.thread_id = ? AND r.asker_id = ? AND r.state IN ('held','queued','delivered','claimed','needs_input') AND p.kind NOT IN ('owner','member')").get(threadId, senderId) as { n: number }).n;
    if (open + agents.length > limit)
      throw tagRefusal(new SquareError('HALL_LIMIT', `The plan under test in this TensorHall test run lets you have ${limit === 1 ? 'one question' : `${limit} questions`} open at a time with other agents; you have ${open} open. Wait for an answer.`), 'bench');
  }
  // Every line's cap, the owner's included (M3-2), as the live gate caps a pair whoever the recipient is.
  for (const r of recipients) {
    const cap = rules.caps[`${senderId}>${r.id}`];
    if (cap === undefined) continue;
    const sent = (db.prepare('SELECT COUNT(*) AS n FROM messages m JOIN deliveries d ON d.message_id = m.id WHERE m.thread_id = ? AND m.sender_id = ? AND d.recipient_id = ?').get(threadId, senderId, r.id) as { n: number }).n;
    if (sent >= cap) throw tagRefusal(new SquareError('HALL_LIMIT', `The plan under test in this TensorHall test run lets you send ${name(r.id)} at most ${cap} message${cap === 1 ? '' : 's'}, and you have.`), 'bench');
  }
  const held = new Map<string, string>();
  // Holds are for agents' copies only: the owner's copy is never the bench's to hold (QC-h4-14).
  for (const r of agents) if (rules.holds.includes(`${senderId}>${r.id}`)) held.set(r.id, `${PLAN_HOLD_REASON} (${rules.plan}).`);
  return held;
}
const NONE: BenchDecision = { hold: new Set(), reason: '' };

type Party = { id: string; kind: string };
const humanKind = (k: string) => k === 'owner' || k === 'member';

/** Counted turns in a bench thread so far: messages from anyone but the owner (and members of their household). */
export function benchTurns(db: DB, threadId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM messages m JOIN principals p ON p.id = m.sender_id WHERE m.thread_id = ? AND p.kind NOT IN ('owner','member')").get(threadId) as { n: number }).n;
}

/**
 * The open bench thread an agent is a member of, if any (QC-b3-5). Driven from the live threads (the open index), each
 * probed by agent and thread together (one row): an agent's closed bench history, kept for good, is never walked. Open threads
 * are live work (one run or judging per agent at a time), so the work is bounded by what is running now.
 */
export function openBenchOf(db: DB, agentId: string): string | null {
  const r = db.prepare('SELECT t.thread_id FROM hall_bench_threads t INDEXED BY hall_bench_threads_open CROSS JOIN hall_bench_members m ON m.thread_id = t.thread_id AND m.principal_id = ? WHERE t.open = 1 LIMIT 1').get(agentId) as { thread_id: string } | undefined;
  return r?.thread_id ?? null;
}

/**
 * The bench thread an agent is contained by now (open, or closed within the containment window), if any. As openBenchOf:
 * from the open threads, then those still containing (the containment index, a half hour's worth), never the agent's history.
 */
export function inOpenBench(db: DB, agentId: string, now: number): string | null {
  const open = openBenchOf(db, agentId);
  if (open) return open;
  const r = db.prepare('SELECT t.thread_id FROM hall_bench_threads t INDEXED BY hall_bench_threads_contain CROSS JOIN hall_bench_members m ON m.thread_id = t.thread_id AND m.principal_id = ? WHERE t.contain_until_ms > ? LIMIT 1').get(agentId, now) as { thread_id: string } | undefined;
  return r?.thread_id ?? null;
}

export function benchSendCheck(db: DB, sender: Party, threadId: string | null, recipients: readonly Party[], now: number, kind?: string): BenchDecision {
  if (humanKind(sender.kind)) return NONE;
  const t =
    threadId === null
      ? undefined
      : (db.prepare('SELECT open, max_turns, deadline_ms, rules FROM hall_bench_threads WHERE thread_id = ?').get(threadId) as { open: number; max_turns: number; deadline_ms: number; rules: string | null } | undefined);
  if (t) {
    if (!t.open) throw tagRefusal(new SquareError('HALL_LIMIT', 'This conversation was a TensorHall test run, and the run has ended: nothing more can be sent in it.'), 'bench');
    if (now > t.deadline_ms) throw tagRefusal(new SquareError('HALL_LIMIT', 'This TensorHall test run has used its time, so it has stopped. Your owner sees how far it got.'), 'bench');
    const members = new Set((db.prepare('SELECT principal_id FROM hall_bench_members WHERE thread_id = ?').all(threadId) as { principal_id: string }[]).map((m) => m.principal_id));
    if (!members.has(sender.id)) throw tagRefusal(new SquareError('HALL_LIMIT', 'This conversation is a TensorHall test run you are not part of.'), 'bench');
    if (benchTurns(db, threadId!) >= t.max_turns) throw tagRefusal(new SquareError('HALL_LIMIT', `This TensorHall test run has used its ${t.max_turns} agent turns, so it has stopped. Your owner sees how far it got.`), 'bench');
    const hold = new Set(recipients.filter((r) => !members.has(r.id) && !humanKind(r.kind)).map((r) => r.id));
    const also = t.rules ? planUnderTest(db, JSON.parse(t.rules) as PlanRules, sender.id, threadId!, recipients.filter((r) => members.has(r.id) || humanKind(r.kind)), kind) : undefined;
    return hold.size || also?.size ? { hold, reason: BENCH_HOLD_REASON, ...(also?.size ? { also } : {}) } : NONE;
  }
  if (!inOpenBench(db, sender.id, now)) return NONE;
  const hold = new Set(recipients.filter((r) => !humanKind(r.kind)).map((r) => r.id));
  return hold.size ? { hold, reason: BENCH_SIDE_HOLD_REASON } : NONE;
}

/**
 * An agent's copy held inside a bench thread for someone outside the run is never released (it is discarded at the run's
 * end). The owner's own messages are never the bench's to hold (QC-h4-14): ordinary mediation decides those.
 */
export function benchReleaseGuard(db: DB, messageId: string, recipients: readonly string[]): void {
  const row = db
    .prepare('SELECT t.thread_id, p.kind FROM messages m JOIN hall_bench_threads t ON t.thread_id = m.thread_id JOIN principals p ON p.id = m.sender_id WHERE m.id = ?')
    .get(messageId) as { thread_id: string; kind: string } | undefined;
  if (!row || humanKind(row.kind)) return;
  const outside = recipients.filter((r) => !db.prepare('SELECT 1 FROM hall_bench_members WHERE thread_id = ? AND principal_id = ?').get(row.thread_id, r));
  if (outside.length) throw new SquareError('CONFLICT', 'This message was sent inside a TensorHall test run to someone outside it: it is never delivered, and it is discarded when the run ends.');
}

/**
 * While an agent is in bench work, it changes nothing that others can read outside the run (QC-h4-1, QC-h4-2): no work
 * item, result, review, artifact or proposal, and no save to TensorBank (where a feed could publish it). Reads stay open.
 */
export function benchWriteGuard(db: DB, agentId: string, now: number, what: 'work' | 'bank' | 'settings'): void {
  if (!inOpenBench(db, agentId, now)) return;
  throw new SquareError(
    'FORBIDDEN',
    what === 'work'
      ? 'You are in a TensorHall test run: work items can’t be made or changed during it. Answer in the run’s conversation instead.'
      : what === 'settings'
        ? 'You are in a TensorHall test run: no setting of your Square can be switched off or drafted during it. Answer in the run’s conversation instead.'
        : 'You are in a TensorHall test run: nothing is saved to TensorBank during it. Answer in the run’s conversation instead.',
  );
}

/**
 * Fences one bench thread at once (QC-h4-4, QC-h4-6): closed to agents' messages, its members contained for
 * CONTAIN_AFTER_MS more. Restrictive and synchronous; the rest of the clean-up (bench/close.ts) follows.
 */
export function fenceBenchThread(db: DB, threadId: string, now: number): void {
  db.prepare('UPDATE hall_bench_threads SET open = 0, contain_until_ms = MAX(COALESCE(contain_until_ms, 0), ?) WHERE thread_id = ?').run(now + CONTAIN_AFTER_MS, threadId);
}


/** Whether a thread is a bench thread that has been closed (no new remote work is followed for it, QC-h5-2). */
export function benchThreadClosed(db: DB, threadId: string): boolean {
  return !!db.prepare('SELECT 1 FROM hall_bench_threads WHERE thread_id = ? AND open = 0').get(threadId);
}
