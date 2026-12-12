import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { hallOn } from '../switch.js';
import { withdrawBenchThread, withdrawThreadDb } from './close.js';
import { COUNTED_ENDS, gradeChecks, settleVerdict, type RunRow } from './grades.js';
import { queueJudging } from './judge.js';
import { refundAdmission } from './refund.js';
import { benchTurns } from './sendcheck.js';
import { closeRun, withdrawRunWork } from '../shape/loops.js';

// The one teardown (QC-h7-4/5/7/12). Every way bench work stops goes through these functions:
// a run's own end, the owner's Stop on it or on its comparison or experiment, the Hall switched off, the Square paused,
// and recovery after a crash. Each *Tx function is synchronous and works inside the caller's transaction, so a stop and
// everything it stops commit together; none writes history (restrictive: logged after, by the caller). recoverBench runs
// first in every bench pass, paused or not, and re-applies them to anything left live under a stopped parent, so a crash
// at any step is finished by the next pass. Grading after a run's end is a separate, idempotent step (finalizeRuns) that
// can never hold up a stop.

export type StopReason = 'answered' | 'declined' | 'not_answered' | 'cut_off_turns' | 'cut_off_time' | 'not_picked_up' | 'failed' | 'canceled' | 'hall_off' | 'paused';
const LIVE_REQ = "('held','queued','delivered','claimed','needs_input')";
/**
 * A closed run thread whose question is somehow still live is withdrawn if it closed within this (integration 4: the
 * recovery reads a bounded window, not every thread there has been). A run's own end withdraws it in the same
 * transaction; this only finishes one a crash interrupted, and the worker runs every minute.
 */
export const RECOVER_WINDOW_MS = 7 * 86_400_000;

interface JudgingRow {
  id: string;
  run_id: string;
  state: string;
  thread_id: string | null;
  request_id: string | null;
  budget_entry_id: string | null;
}

/** T.judging: a queued or asked judging ends; its thread is withdrawn; its admission is given back if its question never arrived. */
export function stopJudgingTx(sq: Square, owner: Principal, j: JudgingRow, state: 'ended' | 'failed' | 'graded' | 'unreadable' = 'ended', note: string | null = null): boolean {
  const c = sq.db.prepare("UPDATE hall_judgings SET state = ?, note = COALESCE(?, note), ended_ms = ? WHERE id = ? AND state IN ('queued','asked')").run(state, note, sq.now(), j.id).changes;
  if (!c) return false;
  if (j.request_id && (state === 'ended' || state === 'failed')) {
    const r = sq.db.prepare('SELECT delivered_at FROM requests WHERE id = ?').get(j.request_id) as { delivered_at: string | null } | undefined;
    if (r && r.delivered_at === null) refundAdmission(sq.db, j.budget_entry_id);
  }
  if (j.thread_id) withdrawBenchThread(sq, owner, j.thread_id, [j.request_id]);
  return true;
}

/** Whether a running run's question reached its agent (its request delivered; a run with none never sent one). */
function questionDelivered(sq: Square, run: RunRow): boolean {
  if (!run.request_id) return false;
  const r = sq.db.prepare('SELECT delivered_at FROM requests WHERE id = ?').get(run.request_id) as { delivered_at: string | null } | undefined;
  return !!r && r.delivered_at !== null;
}

/** T.run: a queued run is cancelled; a running one ends with its reason, its thread withdrawn, its grading marked pending. */
export function stopRunTx(sq: Square, owner: Principal, run: RunRow, reason: StopReason): boolean {
  const now = sq.now();
  let changed: number;
  if (run.state === 'queued') {
    changed = sq.db.prepare("UPDATE hall_runs SET state = 'canceled', end_reason = ?, ended_ms = ? WHERE id = ? AND state = 'queued'").run(reason === 'answered' ? 'canceled' : reason, now, run.id).changes;
  } else {
    const counted = COUNTED_ENDS.includes(reason as (typeof COUNTED_ENDS)[number]) ? 1 : 0;
    const turns = run.thread_id ? benchTurns(sq.db, run.thread_id) : 0;
    changed = sq.db
      .prepare("UPDATE hall_runs SET state = 'ended', end_reason = ?, ended_ms = ?, turns = ?, finalize_pending = ? WHERE id = ? AND state = 'running'")
      .run(reason, now, turns, counted, run.id).changes;
    if (changed) {
      // Given back whenever its question never reached the agent (QC-b4-4), whatever stopped it: the owner's Stop, a pause,
      // the Hall switched off, not picked up or failed. A run whose agent got the question keeps its charge.
      if (reason !== 'answered' && reason !== 'declined' && !questionDelivered(sq, run)) refundAdmission(sq.db, run.budget_entry_id); // an answer means it arrived
      if (run.thread_id) withdrawBenchThread(sq, owner, run.thread_id, [run.request_id]);
    }
  }
  // Its judgings (a run stopped for good takes its grading request with it).
  if (reason !== 'answered' && reason !== 'declined' && !COUNTED_ENDS.includes(reason as (typeof COUNTED_ENDS)[number])) {
    for (const j of sq.db.prepare("SELECT * FROM hall_judgings WHERE run_id = ? AND state IN ('queued','asked')").all(run.id) as JudgingRow[]) stopJudgingTx(sq, owner, j);
  }
  return changed > 0;
}

/** T.comparison: cancelled; its queued and running runs stopped; its queued and asked judgings ended. */
export function stopComparisonTx(sq: Square, owner: Principal, id: string): number {
  let n = sq.db.prepare("UPDATE hall_comparisons SET state = 'canceled', canceled_ms = COALESCE(canceled_ms, ?) WHERE id = ?").run(sq.now(), id).changes;
  for (const r of sq.db.prepare("SELECT * FROM hall_runs WHERE comparison_id = ? AND state IN ('queued','running')").all(id) as RunRow[]) n += stopRunTx(sq, owner, r, 'canceled') ? 1 : 0;
  for (const j of sq.db.prepare("SELECT j.* FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id WHERE r.comparison_id = ? AND j.state IN ('queued','asked')").all(id) as JudgingRow[]) n += stopJudgingTx(sq, owner, j) ? 1 : 0;
  return n;
}

/** T.experiment: stopped (or blocked); its waiting and running trials skipped; their comparisons and the final one stopped; its jobs cancelled. */
export function stopExperimentTx(sq: Square, owner: Principal, id: string, state: 'stopped' | 'blocked' = 'stopped', why: string | null = null): number {
  const now = sq.now();
  let n = sq.db
    .prepare("UPDATE hall_experiments SET state = ?, ended_ms = COALESCE(ended_ms, ?), result = COALESCE(?, result) WHERE id = ? AND state IN ('running','waiting','final','stopped','blocked')")
    .run(state, now, why ? JSON.stringify({ found: false, blocked: why }) : null, id).changes;
  const comparisons = sq.db.prepare('SELECT comparison_id AS id FROM hall_trials WHERE experiment_id = ? AND comparison_id IS NOT NULL UNION SELECT final_comparison_id FROM hall_experiments WHERE id = ? AND final_comparison_id IS NOT NULL').all(id, id) as { id: string }[];
  sq.db.prepare("UPDATE hall_trials SET state = 'skipped', ended_ms = ? WHERE experiment_id = ? AND state IN ('queued','proposed','running')").run(now, id);
  for (const c of comparisons) {
    // QC-h8-2: a run still waiting to be graded counts as live too (its grading could otherwise queue a judging later).
    const live = sq.db
      .prepare("SELECT 1 FROM hall_runs WHERE comparison_id = ? AND (state IN ('queued','running') OR finalize_pending = 1) UNION SELECT 1 FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id WHERE r.comparison_id = ? AND j.state IN ('queued','asked')")
      .get(c.id, c.id);
    if (live) n += stopComparisonTx(sq, owner, c.id);
  }
  n += sq.db.prepare("UPDATE hall_jobs SET state = 'canceled', note = 'Its experiment was stopped.', done_ms = ? WHERE subject_id = ? AND state IN ('queued','taken')").run(now, id).changes;
  return n;
}

/** T.all: the Hall switched off or the Square paused: every running run and live judging stopped; analyst leases released. */
export function stopAllTx(sq: Square, owner: Principal, reason: 'hall_off' | 'paused'): number {
  let n = 0;
  for (const r of sq.db.prepare("SELECT * FROM hall_runs WHERE state = 'running'").all() as RunRow[]) n += stopRunTx(sq, owner, r, reason) ? 1 : 0;
  for (const j of sq.db.prepare("SELECT * FROM hall_judgings WHERE state IN ('queued','asked')").all() as JudgingRow[]) n += stopJudgingTx(sq, owner, j) ? 1 : 0;
  n += sq.db.prepare("UPDATE hall_jobs SET state = 'queued', analyst_id = NULL, lease_until_ms = NULL WHERE state = 'taken'").run().changes;
  // Any bench thread still open (whatever left it): withdrawn.
  for (const t of sq.db.prepare('SELECT thread_id FROM hall_bench_threads WHERE open = 1').all() as { thread_id: string }[]) withdrawBenchThread(sq, owner, t.thread_id, []);
  return n;
}

/**
 * T.agent (QC-b5-1, AC-04): an agent disabled or removed (principals.ts stopWork, in the revocation's own transaction,
 * every path: disable, remove, emergency stop, a Road, a guest, an app): every kind of live Hall work it is in ends or is
 * fenced there, so enabling it again revives none of it. Database only (the revocation has no Square): a queued run it
 * is to do or take part in is cancelled; a running run or a judging it is in is ended, its admission given back if its
 * question never arrived, and its thread fenced (its requests were cancelled by stopWork; the next bench pass's recovery
 * withdraws the rest of a fenced thread whose run is no longer live); an analyst job it holds is taken back (its lease and
 * attempt void: a result it returns is refused); a loop run it is in ends as stopped. Nothing is logged here: the
 * revocation is.
 */
export function stopAgentWorkTx(db: Square['db'], agentId: string, now: number): number {
  let n = 0;
  const others = (json: string | null): string[] => {
    try {
      return json ? ((JSON.parse(json) as { others?: string[] }).others ?? []) : [];
    } catch {
      return [];
    }
  };
  // Queued runs: its own, or one it would take part in.
  for (const r of db.prepare("SELECT id, entry_id, task_json FROM hall_runs WHERE state = 'queued'").all() as { id: string; entry_id: string; task_json: string | null }[]) {
    if (r.entry_id !== agentId && !others(r.task_json).includes(agentId)) continue;
    n += db.prepare("UPDATE hall_runs SET state = 'canceled', end_reason = 'canceled', ended_ms = ? WHERE id = ? AND state = 'queued'").run(now, r.id).changes;
  }
  const member = db.prepare('SELECT 1 FROM hall_bench_members WHERE thread_id = ? AND principal_id = ?');
  const delivered = (requestId: string | null) => !!requestId && (db.prepare('SELECT delivered_at FROM requests WHERE id = ?').get(requestId) as { delivered_at: string | null } | undefined)?.delivered_at != null;
  const endJudging = (j: { id: string; thread_id: string | null; request_id: string | null; budget_entry_id: string | null }) => {
    if (!db.prepare("UPDATE hall_judgings SET state = 'ended', ended_ms = ? WHERE id = ? AND state IN ('queued','asked')").run(now, j.id).changes) return 0;
    if (!delivered(j.request_id)) refundAdmission(db, j.budget_entry_id);
    if (j.thread_id) withdrawThreadDb(db, j.thread_id, [j.request_id], now, { fence: true }); // QC-b6-2: all of it, not only the fence
    return 1;
  };
  // Running runs it is a member of (entry or other): ended, not counted.
  for (const r of db.prepare("SELECT * FROM hall_runs WHERE state = 'running'").all() as RunRow[]) {
    if (r.entry_id !== agentId && !(r.thread_id && member.get(r.thread_id, agentId))) continue;
    const ended = db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'canceled', ended_ms = ?, finalize_pending = 0 WHERE id = ? AND state = 'running'").run(now, r.id).changes;
    if (!ended) continue;
    n++;
    if (!delivered(r.request_id)) refundAdmission(db, r.budget_entry_id);
    if (r.thread_id) withdrawThreadDb(db, r.thread_id, [r.request_id], now, { fence: true }); // QC-b6-2: every member's pending work too
    for (const j of db.prepare("SELECT * FROM hall_judgings WHERE run_id = ? AND state IN ('queued','asked')").all(r.id) as JudgingRow[]) n += endJudging(j);
  }
  // Judgings it is the judge of.
  for (const j of db.prepare("SELECT * FROM hall_judgings WHERE state IN ('queued','asked') AND judge_id = ?").all(agentId) as JudgingRow[]) n += endJudging(j);
  // An analyst job it holds: taken back, its lease and attempt void.
  n += db.prepare("UPDATE hall_jobs SET state = 'queued', analyst_id = NULL, lease_until_ms = NULL WHERE state = 'taken' AND analyst_id = ?").run(agentId).changes;
  // Loop runs it is in (as it was when each began).
  for (const l of db.prepare('SELECT id, thread_id, writer_id, reviewer_id, members FROM hall_loop_runs WHERE ended_ms IS NULL').all() as { id: string; thread_id: string; writer_id: string; reviewer_id: string; members: string }[]) {
    if (l.writer_id !== agentId && l.reviewer_id !== agentId && !(JSON.parse(l.members) as string[]).includes(agentId)) continue;
    if (closeRun({ db }, l.id, 'owner_stopped', null, now)) {
      n++;
      // QC-b6-2, M3-1: the members' pending work among themselves, and the question that opened the run (as Stop withdraws it).
      withdrawRunWork({ db }, l.thread_id, now);
    }
  }
  return n;
}

/** Runs one stop in its own restrictive transaction (the caller logs after). */
export function teardown<T>(sq: Square, fn: () => T): T {
  return sq.db.transaction(fn).immediate();
}

/** The Square paused (square.ts setPaused, in the same transaction as the pause): every live piece of bench work stops. */
export function onSquarePaused(sq: Square): void {
  // A pause never fails because of the Hall: the teardown is a savepoint of its own; if anything in it fails, it alone is
  // rolled back, the pause commits, and recovery (paused too) finishes the teardown on the next pass.
  try {
    const owner = getPrincipal(sq.db, sq.ownerIdOrSystem());
    if (owner) sq.db.transaction(() => stopAllTx(sq, owner, 'paused'))();
  } catch {
    // left to recoverBench
  }
}

/** G: a run's checks, verdict and judging, once, after its end (idempotent; never part of a stop). */
export function finalizeRuns(sq: Square, only?: string): number {
  const rows = (only ? sq.db.prepare('SELECT * FROM hall_runs WHERE id = ? AND finalize_pending = 1').all(only) : sq.db.prepare('SELECT * FROM hall_runs WHERE finalize_pending = 1 LIMIT 50').all()) as RunRow[];
  let n = 0;
  for (const r of rows) {
    try {
      sq.db
        .transaction(() => {
          if (!sq.db.prepare('UPDATE hall_runs SET finalize_pending = 0 WHERE id = ? AND finalize_pending = 1').run(r.id).changes) return;
          sq.db.prepare("DELETE FROM hall_grades WHERE run_id = ? AND grader = 'check'").run(r.id);
          gradeChecks(sq, r);
          settleVerdict(sq, r.id);
          queueJudging(sq, r);
        })
        .immediate();
      n++;
    } catch {
      // left pending: the next pass tries again
    }
  }
  return n;
}

/**
 * R: first in every bench pass. Paused or Hall off: T.all (finishes a pause or switch-off interrupted by a crash). Then
 * anything live under a stopped parent: T.comparison for cancelled comparisons, T.experiment for stopped or blocked
 * experiments, the withdrawal for open threads whose run or judging has ended. Then grading still pending.
 */
export function recoverBench(sq: Square, owner: Principal): number {
  let n = 0;
  teardown(sq, () => {
    if (sq.paused()) n += stopAllTx(sq, owner, 'paused');
    else if (!hallOn(sq)) n += stopAllTx(sq, owner, 'hall_off');
    // Integration 4 (bound matrix rows B): each of these starts from what is live (a queued or running run, a queued or
    // asked judging, a live trial or job, an open bench thread, one closed within RECOVER_WINDOW_MS), by its index, and
    // only then looks up the parent: never a walk over every comparison, experiment or thread there has been.
    for (const c of sq.db
      .prepare(
        `SELECT DISTINCT c.id FROM (
           SELECT r.comparison_id AS id FROM hall_runs r WHERE r.state IN ('queued','running') AND r.comparison_id IS NOT NULL
           UNION SELECT r.comparison_id FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id WHERE j.state IN ('queued','asked') AND r.comparison_id IS NOT NULL
         ) x JOIN hall_comparisons c ON c.id = x.id WHERE c.state = 'canceled'`,
      )
      .all() as { id: string }[])
      n += stopComparisonTx(sq, owner, c.id);
    for (const e of sq.db
      .prepare(
        `SELECT DISTINCT e.id, e.state FROM (
           SELECT t.experiment_id AS id FROM hall_trials t WHERE t.state IN ('queued','proposed','running')
           UNION SELECT j.subject_id FROM hall_jobs j WHERE j.state IN ('queued','taken')
           UNION SELECT t.experiment_id FROM hall_runs r JOIN hall_trials t ON t.comparison_id = r.comparison_id WHERE r.state IN ('queued','running') AND r.comparison_id IS NOT NULL
           UNION SELECT f.id FROM hall_runs r JOIN hall_experiments f ON f.final_comparison_id = r.comparison_id WHERE r.state IN ('queued','running') AND r.comparison_id IS NOT NULL
           UNION SELECT t.experiment_id FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id JOIN hall_trials t ON t.comparison_id = r.comparison_id WHERE j.state IN ('queued','asked')
           UNION SELECT f.id FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id JOIN hall_experiments f ON f.final_comparison_id = r.comparison_id WHERE j.state IN ('queued','asked')
           UNION SELECT t.experiment_id FROM hall_runs r JOIN hall_trials t ON t.comparison_id = r.comparison_id WHERE r.finalize_pending = 1
           UNION SELECT f.id FROM hall_runs r JOIN hall_experiments f ON f.final_comparison_id = r.comparison_id WHERE r.finalize_pending = 1
         ) x JOIN hall_experiments e ON e.id = x.id WHERE e.state IN ('stopped','blocked')`,
      )
      .all() as { id: string; state: 'stopped' | 'blocked' }[])
      n += stopExperimentTx(sq, owner, e.id, e.state);
    // QC-b6-2: a closed run or judging thread is withdrawn again while any agent work is left in it, whatever became of
    // its opening question: an open request an agent (or the Hall) asked, a remote task for a post, an agent's copy waiting.
    for (const t of sq.db
      .prepare(
        `SELECT t.thread_id, COALESCE(r.request_id, j.request_id) AS request_id FROM hall_bench_threads t
         LEFT JOIN hall_runs r ON t.role = 'run' AND r.id = t.ref_id LEFT JOIN hall_judgings j ON t.role = 'judging' AND j.id = t.ref_id
         WHERE (t.open = 1 AND ((t.role = 'run' AND (r.id IS NULL OR r.state != 'running')) OR (t.role = 'judging' AND (j.id IS NULL OR j.state != 'asked'))))
            OR (t.contain_until_ms > ? AND ((t.role = 'run' AND (r.id IS NULL OR r.state != 'running')) OR (t.role = 'judging' AND (j.id IS NULL OR j.state != 'asked')))
                AND (EXISTS (SELECT 1 FROM requests q JOIN principals qa ON qa.id = q.asker_id WHERE q.thread_id = t.thread_id AND q.state IN ${LIVE_REQ} AND (qa.kind NOT IN ('owner','member') OR q.id = COALESCE(r.request_id, j.request_id)))
                  OR EXISTS (SELECT 1 FROM post_tasks pt WHERE pt.thread_id = t.thread_id)
                  OR EXISTS (SELECT 1 FROM messages m JOIN principals mp ON mp.id = m.sender_id JOIN deliveries d ON d.message_id = m.id WHERE m.thread_id = t.thread_id AND mp.kind NOT IN ('owner','member') AND d.state IN ('queued','held'))))`,
      )
      .all(sq.now() - RECOVER_WINDOW_MS) as { thread_id: string; request_id: string | null }[]) {
      withdrawBenchThread(sq, owner, t.thread_id, [t.request_id]);
      n++;
    }
  });
  n += finalizeRuns(sq);
  return n;
}
