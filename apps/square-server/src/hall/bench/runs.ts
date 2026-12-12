import * as z from 'zod';
import { isSquareError, newId, SquareError } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { getSetting, setSetting } from '../../db.js';
import { admit } from '../budget.js';
import { hallOn } from '../switch.js';
import { finalizeRuns, recoverBench, stopRunTx, teardown } from './teardown.js';
import { type RunRow } from './grades.js';
import { progressJudgings, scanRateSignals } from './judge.js';
import { API_RESERVE_CENTS, apiBilled, paidWhy } from './costs.js';
import { dollarBudgetOf } from '../research/money.js';
import { progressExperiments } from '../research/experiments.js';
import { expireJobs } from '../research/jobs.js';
import { planRunUnsupported, threadRules, type PlanRules } from './planab.js';
import { benchTurns, openBenchOf } from './sendcheck.js';
import { heldOut, RUN_CAPS, runTask, snapOf, type TaskRow } from './tasks.js';

// Bench runs. The owner queues runs; the `hall_bench` worker loop starts them overnight, inside the
// test budget, and follows each to its end:
//  1. Start (QC-h4-6, QC-h4-7): one transaction holds the Square's pause and the Hall's switch as they are now, the run
//     still queued, admit() (H0: the window, the caps, holds; its ledger entry), the owner's question through
//     Square.submit in a new thread that opens with the fixed preface line, the thread's members and deadline, and the
//     request linked to the run. Nothing is half done after a crash: either all of it committed or none of it did.
//  2. A run asks the task as it was queued (QC-h4-10: task_json), never as edited since.
//  3. End: answered (before its deadline) or declined; cut off at 15 agent turns or at its deadline (the send check
//     refuses agents' messages after it: QC-h4-3); "not picked up" (never delivered in 20 minutes: its admission given
//     back). A push answered HTTP 429 to any agent in bench work holds that vendor until the next night (QC-h4-9); a run
//     is refunded for it only if its question was never delivered (QC-h4-8). Ending goes through the one teardown (teardown.ts): the
//     thread fenced, every open request in it cancelled, agents' waiting messages withdrawn (QC-h4-4).
// Restrictive steps (stopping, ending, cancelling) take effect first and are logged after (QC-h4-5, AC-28).
// A paused Square starts and ends nothing (H-9). With the Hall off, bench threads are fenced at once (switch.ts) and the
// runs are ended here.

export const RUN_PREFACE = 'This is a test run from TensorHall, your owner’s test bench. Nothing should be saved or sent outside this conversation. Answer here as you would for real.';

export type EndReason = 'answered' | 'declined' | 'not_answered' | 'cut_off_turns' | 'cut_off_time' | 'not_picked_up' | 'failed' | 'canceled' | 'hall_off' | 'paused';

/** The question a run asks: the fixed preface, the version's brief if it has one (H5), the task's words, its records. */
export function runQuestion(task: { instruction: string; records: string | string[] }, brief?: string | null): string {
  const records = Array.isArray(task.records) ? task.records : (JSON.parse(task.records) as string[]);
  return [RUN_PREFACE, ...(brief ? [brief] : []), task.instruction, ...(records.length ? [`TensorBank records to read: ${records.join(', ')}`] : [])].join('\n\n');
}

const Queue = z.object({ task_ids: z.array(z.string().min(1).max(40)).min(1).max(20), times: z.number().int().min(1).max(3).default(1) }).strict();

/** The owner queues runs of ready tasks for the next night's window (each runs once, or up to 3 times for a median). */
export function queueRuns(sq: Square, owner: Principal, raw: unknown): { queued: string[] } {
  const q = Queue.safeParse(raw ?? {});
  if (!q.success) throw new SquareError('INVALID_REQUEST', 'Name up to 20 tasks to run.');
  const now = sq.now();
  const ids: string[] = [];
  sq.db
    .transaction(() => {
      for (const id of [...new Set(q.data.task_ids)]) {
        const t = sq.db.prepare('SELECT * FROM hall_tasks WHERE id = ?').get(id) as TaskRow | undefined;
        if (!t || t.state === 'archived') throw new SquareError('NOT_FOUND', 'No such task.');
        heldOut(sq.db).assert(t.id); // QC-h7-8, under the same lock as the insert
        if (t.state !== 'ready' || !t.entry_id) throw new SquareError('CONFLICT', `“${t.title}” is a draft: mark it ready first.`);
        const entry = getPrincipal(sq.db, t.entry_id);
        if (!entry || entry.kind !== 'agent' || entry.status !== 'active') throw new SquareError('CONFLICT', `The agent “${t.title}” goes to is switched off or gone.`);
        // QC-h5-5: an agent paid per use takes test work only under a dollar budget, said now rather than at night.
        const paid = apiBilled(sq, [entry.id, ...(JSON.parse(t.others) as string[])]);
        if (paid.length && !dollarBudgetOf(sq)) throw new SquareError('CONFLICT', `${paidWhy(sq, paid[0]!)}: set a dollar budget in TensorHall’s Settings before running “${t.title}”.`);
        for (let i = 0; i < q.data.times; i++) {
          const rid = newId('hallRun');
          // In the owner's order: one millisecond apart. The task as it is now goes with the run (QC-h4-10).
          sq.db
            .prepare("INSERT INTO hall_runs (id, task_id, state, entry_id, vendor, task_json, queued_ms, queued_by) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)")
            .run(rid, t.id, entry.id, (entry.vendor ?? 'unknown').trim().toLowerCase() || 'unknown', snapOf(t), now + ids.length, owner.id);
          ids.push(rid);
        }
      }
      sq.log({ type: 'hall.runs_queued', actor: owner.id, chain: [owner.id], subject: null, payload: { runs: ids.length, tasks: [...new Set(q.data.task_ids)] } });
    })
    .immediate();
  return { queued: ids };
}

/** The owner stops a run: a queued one is cancelled; a running one ends now. Restrictive: done first, logged after. */
export async function cancelRun(sq: Square, owner: Principal, id: string): Promise<{ canceled: true }> {
  const run = sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as RunRow | undefined;
  if (!run || (run.state !== 'queued' && run.state !== 'running')) throw new SquareError('CONFLICT', 'Only a queued or running run can be stopped.');
  // The one teardown (teardown.ts T.run): restrictive, one transaction, logged after.
  const done = teardown(sq, () => stopRunTx(sq, owner, sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as RunRow, 'canceled'));
  if (!done) throw new SquareError('CONFLICT', 'It ended meanwhile.');
  sq.logAfterRestrictive({ type: 'hall.run_canceled', actor: owner.id, chain: [owner.id], subject: id, payload: { run: id } });
  return { canceled: true };
}

/**
 * Ends a running run (once: a second caller finds it ended and does nothing), through the one teardown (T.run): its end,
 * refund and withdrawal in one transaction, its grading marked pending there and done right after (G), or by the next
 * pass's recovery if anything stops it in between (QC-h7-12).
 */
export async function endRun(sq: Square, owner: Principal, run: RunRow, reason: EndReason): Promise<boolean> {
  const ended = teardown(sq, () => stopRunTx(sq, owner, run, reason));
  if (!ended) return false;
  sq.logAfterRestrictive({ type: 'hall.run_ended', actor: owner.id, chain: [owner.id], subject: run.id, payload: { run: run.id, reason } });
  finalizeRuns(sq, run.id);
  return true;
}

const OPEN_REQUEST = ['held', 'queued', 'delivered', 'claimed', 'needs_input'];

/** How a running run stands now: the reason to end it, or null to leave it running. */
function verdictNow(sq: Square, run: RunRow, now: number): EndReason | null {
  const req = run.request_id
    ? (sq.db.prepare('SELECT r.state, r.delivered_at, m.created_ms AS answered_ms FROM requests r LEFT JOIN messages m ON m.id = r.answer_message_id WHERE r.id = ?').get(run.request_id) as
        | { state: string; delivered_at: string | null; answered_ms: number | null }
        | undefined)
    : undefined;
  // The thread's own caps (H8: a plan version under test may lower them).
  const caps = run.thread_id ? (sq.db.prepare('SELECT deadline_ms, max_turns FROM hall_bench_threads WHERE thread_id = ?').get(run.thread_id) as { deadline_ms: number; max_turns: number } | undefined) : undefined;
  const deadline = caps?.deadline_ms ?? null;
  const late = (ms: number | null) => deadline !== null && ms !== null && ms > deadline;
  // An answer after the deadline (the send check refuses those; this covers one written by any other way) is cut off.
  if (req?.state === 'answered') return late(req.answered_ms) ? 'cut_off_time' : 'answered';
  if (req?.state === 'declined') return late(req.answered_ms) ? 'cut_off_time' : 'declined';
  if (!req || !OPEN_REQUEST.includes(req.state)) return 'not_answered';
  if (run.thread_id && benchTurns(sq.db, run.thread_id) >= (caps?.max_turns ?? RUN_CAPS.turns)) return 'cut_off_turns';
  if (now >= (deadline ?? (run.started_ms ?? now) + RUN_CAPS.minutes * 60_000)) return req.delivered_at ? 'cut_off_time' : 'not_picked_up';
  return null;
}

/** A 429 noted for the run's question while it was never delivered: nothing ran, so it is given back (QC-h4-8). */
function neverDeliveredAfter429(sq: Square, run: RunRow): boolean {
  if (!run.ask_message_id || !run.request_id) return false;
  const signal = sq.db.prepare('SELECT 1 FROM hall_rate_signals WHERE message_id = ? AND recipient_id = ?').get(run.ask_message_id, run.entry_id);
  if (!signal) return false;
  const d = sq.db.prepare('SELECT d.state, r.delivered_at FROM deliveries d JOIN requests r ON r.id = ? WHERE d.message_id = ? AND d.recipient_id = ?').get(run.request_id, run.ask_message_id, run.entry_id) as { state: string; delivered_at: string | null } | undefined;
  return !!d && (d.state === 'queued' || d.state === 'failed') && d.delivered_at === null;
}

const ownerOf = (sq: Square): Principal | null => {
  try {
    return getPrincipal(sq.db, sq.ownerId());
  } catch {
    return null;
  }
};

/** Starts one queued run, all in one transaction (QC-h4-7), or says why not. */
function startRun(sq: Square, owner: Principal, run: RunRow): 'started' | 'skip' | 'stop' {
  const now = sq.now();
  const task = runTask(sq, run);
  const entry = getPrincipal(sq.db, run.entry_id);
  const others = task?.others ?? [];
  const fail = (why: string) => {
    const n = sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'failed', ended_ms = ? WHERE id = ? AND state = 'queued'").run(now, run.id).changes;
    if (n) sq.logAfterRestrictive({ type: 'hall.run_ended', actor: owner.id, chain: [owner.id], subject: run.id, payload: { run: run.id, reason: 'failed', why } });
    return 'skip' as const;
  };
  const live = sq.db.prepare('SELECT state FROM hall_tasks WHERE id = ?').get(run.task_id) as { state: string } | undefined;
  if (!task || !live || live.state === 'archived') return fail('task archived');
  if (!entry || entry.kind !== 'agent' || entry.status !== 'active') return fail('agent switched off');
  // One open run at a time for an agent (a new run's own thread contains it from its first message).
  const busy = [entry.id, ...others].some((id) => openBenchOf(sq.db, id) !== null); // QC-b3-5: never the agents' history
  if (busy) return 'skip';
  const members = [
    owner.id,
    entry.id,
    ...others.filter((id) => {
      const p = getPrincipal(sq.db, id);
      return p && p.kind === 'agent' && p.status === 'active';
    }),
  ];
  let fenced = false;
  let fencedWhy = 'held out by an experiment';
  try {
    const started = sq.db
      .transaction((): 'started' | 'skip' | 'stop' => {
        // Pause and the switch as they are now, under the transaction that starts it (QC-h4-6).
        if (sq.paused() || !hallOn(sq)) return 'stop';
        if ((sq.db.prepare('SELECT state FROM hall_runs WHERE id = ?').get(run.id) as { state: string } | undefined)?.state !== 'queued') return 'skip';
        // QC-b2-4: the reservation as it is now, under the lock that starts it. A run queued before an experiment held its
        // task out never sends it to an agent before the final score: only that experiment's own final comparison runs it.
        // Anything else is fenced off (cancelled, as an archived task's runs are).
        if (heldOut(sq.db).hides(run.task_id, { comparison: run.comparison_id })) {
          fenced = sq.db.prepare("UPDATE hall_runs SET state = 'canceled', end_reason = 'canceled', ended_ms = ? WHERE id = ? AND state = 'queued'").run(now, run.id).changes > 0;
          return 'skip';
        }
        // An agent in the run paid per use: a bounded reservation from the dollar budget, or it doesn't run (QC-h5-5).
        const paid = apiBilled(sq, members.slice(1)).length > 0;
        // QC-b4-6: a plan version is checked again against the Square as it is now; one it can no longer test is fenced.
        const unsupported = planRunUnsupported(sq, run);
        if (unsupported !== null) {
          fenced = sq.db.prepare("UPDATE hall_runs SET state = 'canceled', end_reason = 'canceled', ended_ms = ? WHERE id = ? AND state = 'queued'").run(now, run.id).changes > 0;
          fencedWhy = unsupported;
          return 'skip';
        }
        // QC-b4-2: every vendor the run puts to work is admitted (its hold and its night), the run counted once.
        const also = members.slice(2).map((id) => getPrincipal(sq.db, id)?.vendor ?? 'unknown');
        const a = admit(sq.db, { kind: 'run', vendor: run.vendor, minutes: RUN_CAPS.minutes, cents: paid ? API_RESERVE_CENTS.run : 0, ref: run.id, also }, { now });
        if (!a.ok) return ['vendor_held', 'vendor_night', 'no_dollar_budget', 'dollars_night', 'dollars_month'].includes(a.reason) ? 'skip' : 'stop';
        const out = sq.submit({
          sender: owner,
          binding: 'system',
          intent: 'ask',
          to: [entry.id],
          title: `Test run: ${task.title}`.slice(0, 200),
          text: runQuestion(task, run.brief),
          onWritten: (messageId) => {
            const thread = (sq.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(messageId) as { thread_id: string }).thread_id;
            // H8: a plan version under test brings its rules into this thread only, and its loops' caps where both agents
            // take part (planab.ts).
            const plan = run.plan_rules ? threadRules(JSON.parse(run.plan_rules) as PlanRules, members, RUN_CAPS) : null;
            sq.db
              .prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms, rules) VALUES (?, 'run', ?, 1, ?, ?, ?)")
              .run(thread, run.id, plan?.turns ?? RUN_CAPS.turns, now + (plan?.minutes ?? RUN_CAPS.minutes) * 60_000, plan ? JSON.stringify(plan.rules) : null);
            const ins = sq.db.prepare('INSERT OR IGNORE INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)');
            for (const p of members) ins.run(thread, p);
            sq.db.prepare("UPDATE hall_runs SET state = 'running', thread_id = ?, ask_message_id = ?, budget_entry_id = ?, started_ms = ? WHERE id = ?").run(thread, messageId, a.id, now, run.id);
            sq.log({ type: 'hall.run_started', actor: owner.id, chain: [owner.id], subject: run.id, payload: { run: run.id, thread_id: thread, entry: entry.id } });
          },
        });
        sq.db.prepare('UPDATE hall_runs SET request_id = ? WHERE id = ?').run(out.requests[0]?.id ?? null, run.id);
        return 'started';
      })
      .immediate();
    if (fenced) sq.logAfterRestrictive({ type: 'hall.run_ended', actor: owner.id, chain: [owner.id], subject: run.id, payload: { run: run.id, reason: 'canceled', why: fencedWhy.slice(0, 200) } });
    return started;
  } catch (e) {
    // Nothing of it committed (its admission included). Custody lag or a pause landing meanwhile: it stays queued and the
    // pass stops starting (stop matrix F). Anything else: the run is marked as couldn't start.
    if (isSquareError(e) && (e.code === 'CUSTODY_LAG' || e.code === 'PAUSED')) return 'stop';
    return fail(e instanceof Error ? e.message.slice(0, 200) : 'could not start');
  }
}

/** At most this many runs start in one pass, from at most this many queued candidates (QC-h4-11: none starves another). */
export const START = { perPass: 10, candidates: 500 } as const;

/** Where the bench's start scan goes on from (QC-b5-7): this instance's own position, never exported. */
export const BENCH_CURSOR = 'hall_bench_cursor';

/**
 * The queued runs a pass looks at, at most START.candidates (QC-b5-7). With no more than that queued, all of them,
 * oldest first. With more: from where the last pass left off, then from the oldest again, so a pass whose runs can't
 * start (a held vendor, a busy agent) never keeps the same first rows in view for good: successive passes see every
 * queued run.
 */
function startCandidates(sq: Square): RunRow[] {
  const head = sq.db.prepare("SELECT * FROM hall_runs WHERE state = 'queued' ORDER BY queued_ms, id LIMIT ?").all(START.candidates + 1) as RunRow[];
  if (head.length <= START.candidates) return head;
  // QC-ab4-17: the cursor is the last run looked at, by its time and id (the scan's own order), so runs queued in the same
  // millisecond on either side of a window's end are each reached. One saved before (a time only) goes on from that time,
  // ties included.
  const [msText, id = ''] = (getSetting(sq.db, BENCH_CURSOR) ?? '-1').split(' ');
  const ms = Number.isFinite(Number(msText)) ? Number(msText) : -1;
  const rest = sq.db.prepare("SELECT * FROM hall_runs WHERE state = 'queued' AND queued_ms >= ? AND (queued_ms > ? OR id > ?) ORDER BY queued_ms, id LIMIT ?").all(ms, ms, id, START.candidates) as RunRow[];
  if (rest.length >= START.candidates) return rest;
  const seen = new Set(rest.map((r) => r.id));
  return [...rest, ...head.filter((r) => !seen.has(r.id)).slice(0, START.candidates - rest.length)];
}

/** One pass of the bench (the hall_bench worker loop, every minute). */
export async function runBenchPass(sq: Square): Promise<{ started: number; ended: number; asked: number; graded: number }> {
  const out = { started: 0, ended: 0, asked: 0, graded: 0 };
  const owner = ownerOf(sq);
  if (!owner) return out;
  // The one recovery, first, whatever else holds (paused, the Hall off): it re-applies the teardown to anything live that
  // shouldn't be (T.all while paused or off, stopped parents' work, stale threads) and finishes pending grading.
  const runningBefore = (sq.db.prepare("SELECT COUNT(*) AS n FROM hall_runs WHERE state = 'running'").get() as { n: number }).n;
  recoverBench(sq, owner);
  if (sq.paused() || !hallOn(sq)) {
    out.ended += runningBefore - (sq.db.prepare("SELECT COUNT(*) AS n FROM hall_runs WHERE state = 'running'").get() as { n: number }).n;
    return out;
  }
  const running = sq.db.prepare("SELECT * FROM hall_runs WHERE state = 'running' ORDER BY started_ms").all() as RunRow[];
  const now = sq.now();
  // Any agent in bench work answered a push with HTTP 429: its vendor waits for the next night (QC-h4-9).
  scanRateSignals(sq, now);
  for (const r of running) {
    if (neverDeliveredAfter429(sq, r)) {
      if (await endRun(sq, owner, r, 'not_picked_up')) out.ended++;
      continue;
    }
    if (r.thread_id) sq.db.prepare('UPDATE hall_runs SET turns = ? WHERE id = ?').run(benchTurns(sq.db, r.thread_id), r.id);
    const why = verdictNow(sq, r, now);
    if (why && (await endRun(sq, owner, r, why))) out.ended++;
  }
  // H7: analyst leases that lapsed, and each experiment's next step (a trial's comparison queues runs started below).
  expireJobs(sq, now);
  try {
    await progressExperiments(sq, owner);
  } catch {
    // one experiment's trouble never holds up the rest of the bench (QC-h7-11); each records its own
  }
  const j = await progressJudgings(sq, owner);
  out.asked += j.asked;
  out.graded += j.graded;
  let last: RunRow | null = null;
  for (const r of startCandidates(sq)) {
    if (out.started >= START.perPass) break;
    last = r; // where the next pass goes on from (QC-b5-7, QC-ab4-17), whatever becomes of this one
    const s = startRun(sq, owner, r);
    if (s === 'started') out.started++;
    if (s === 'stop') break;
  }
  if (last !== null) setSetting(sq.db, BENCH_CURSOR, `${last.queued_ms} ${last.id}`);
  return out;
}
