import * as z from 'zod';
import { CONVERSATION_LIMITS, isSquareError, newId, SquareError } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { getSetting, setSetting, type DB } from '../../db.js';
import { admit, holdVendor, normVendor } from '../budget.js';
import { hallOn } from '../switch.js';
import { stopJudgingTx, teardown } from './teardown.js';
import { API_RESERVE_CENTS, apiBilled } from './costs.js';
import { judgeConflicts } from './compare.js';
import { settleVerdict, type RunRow } from './grades.js';
import { benchAgent, defaultSet, heldOut, RUN_CAPS, runTask, screened } from './tasks.js';
import { openBenchOf } from './sendcheck.js';

// The judge (AC-H31): another of the owner's agents grades an answered run against the task's "good
// result". Never the agent under test, nor anyone in the run; never a guest or a Road; a different vendor is preferred
// (the owner is told when it isn't). A judge call is admitted against the budget as 'judge' and asked by the owner in a
// thread of its own, contained like a run (a deadline; closed through withdrawBenchThread). Its answer is untrusted (H-6):
// only a first line that is PASS or FAIL counts; the reason is cut, screened and kept as text. It can grade a run and do
// nothing else. How often the judge has agreed with the owner's own verdicts is shown, and under 80% it is labelled
// unreliable. Asking is one transaction (QC-h4-7): admission, the question, its thread and the request link.

export const JUDGE_PREFACE = 'This is a grading request from TensorHall, your owner’s test bench. Nothing should be saved or sent outside this conversation.';
export const JUDGE_NOTE_MAX = 500;
/** A pass asks at most `ask` judges, looking at most `scan` queued judgings (oldest first) to find them (M1-18). */
export const JUDGINGS = { ask: 5, scan: 200 } as const;
/** Where the judgings' scan goes on from (M2-22): this instance's (HALL_LOCAL_SETTINGS), never exported. */
export const JUDGING_CURSOR = 'hall_judging_cursor';
/** The whole question, in bytes, fits one message with room to spare (QC-h4-17). */
export const JUDGE_BYTES = CONVERSATION_LIMITS.messageBytes - 1024;
const CUT = '\n[…the rest was cut]';

/** The first `max` bytes of a string, never splitting a character. */
export function utf8Cut(s: string, max: number): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= max) return s;
  let end = Math.max(0, max);
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--;
  return b.subarray(0, end).toString('utf8');
}

/** The judge's question, all of it within JUDGE_BYTES: the answer takes what the task and the rubric leave. */
export function judgeQuestion(instruction: string, good: string, answer: string): string {
  const head = [
    JUDGE_PREFACE,
    'Reply with PASS or FAIL alone on the first line, then one or two sentences saying why.',
    `The task:\n${instruction}`,
    `What a good result looks like:\n${good || '(The owner didn’t say: judge whether the task was done well.)'}`,
    'The answer to grade:\n',
  ].join('\n\n');
  const room = JUDGE_BYTES - Buffer.byteLength(head);
  const a = Buffer.byteLength(answer) > room ? `${utf8Cut(answer, Math.max(0, room - Buffer.byteLength(CUT)))}${CUT}` : answer;
  return `${head}${a}`;
}

/** A judge's answer as untrusted data: the verdict if its first line is exactly PASS or FAIL, and a short screened reason. */
export function parseJudge(text: string): { verdict: 'pass' | 'fail'; note: string } | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const first = (lines[0] ?? '').trim().replace(/[.!*_`]+$/g, '').replace(/^[*_`]+/, '').toUpperCase();
  if (first !== 'PASS' && first !== 'FAIL') return null;
  const rest = lines.slice(1).join(' ').replace(/\s+/g, ' ').trim();
  const note = screened(rest).slice(0, JUDGE_NOTE_MAX);
  return { verdict: first === 'PASS' ? 'pass' : 'fail', note };
}

const JUDGE_CHANGED = 'The judge was changed before it was asked.';

/** The judge a run's set names now (none: no judge). */
const judgeNow = (sq: Square, taskId: string): string | null =>
  (sq.db.prepare('SELECT s.judge_id FROM hall_task_sets s JOIN hall_tasks t ON t.set_id = s.id WHERE t.id = ?').get(taskId) as { judge_id: string | null } | undefined)?.judge_id ?? null;

const SetJudge = z.object({ judge_id: z.string().min(1).max(40).nullable() }).strict();

export function setJudge(sq: Square, owner: Principal, raw: unknown): { judge_id: string | null } {
  const r = SetJudge.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'Name the judge (one of your agents), or none.');
  if (r.data.judge_id) benchAgent(sq, r.data.judge_id, 'judge');
  const set = defaultSet(sq);
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.judge_set', actor: owner.id, chain: [owner.id], subject: set.id, payload: { judge: r.data.judge_id } });
      sq.db.prepare('UPDATE hall_task_sets SET judge_id = ?, updated_at = ? WHERE id = ?').run(r.data.judge_id, new Date(sq.now()).toISOString(), set.id);
      // QC-ab4-8: judgings still queued for another judge are withdrawn with it (none was asked yet): a judge the owner
      // cleared or replaced is never sent a run afterwards. (One already asked was sent while it was the judge.)
      const queued = sq.db
        .prepare("SELECT j.* FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id JOIN hall_tasks t ON t.id = r.task_id WHERE j.state = 'queued' AND t.set_id = ? AND j.judge_id IS NOT ?")
        .all(set.id, r.data.judge_id) as JudgingRow[];
      for (const j of queued) stopJudgingTx(sq, owner, j, 'ended', JUDGE_CHANGED);
    })
    .immediate();
  return { judge_id: r.data.judge_id };
}

/** How often a judge agreed with the owner, on runs both graded. */
export function judgeAgreement(sq: Square, judgeId: string): { pairs: number; agreed: number; share: number | null; reliable: boolean | null } {
  const rows = sq.db
    .prepare(
      `SELECT j.verdict AS jv, o.verdict AS ov FROM hall_grades j JOIN hall_grades o ON o.run_id = j.run_id
       WHERE j.grader = 'judge' AND j.grader_id = ? AND j.superseded_ms IS NULL AND o.grader = 'owner' AND o.superseded_ms IS NULL`,
    )
    .all(judgeId) as { jv: string; ov: string }[];
  const agreed = rows.filter((r) => r.jv === r.ov).length;
  const share = rows.length ? agreed / rows.length : null;
  return { pairs: rows.length, agreed, share, reliable: share === null ? null : share >= 0.8 };
}

/**
 * Whether a comparison's parent has stopped (QC-h8-2): the comparison was cancelled, or it is a trial's or the final
 * score's of an experiment that was stopped or blocked. Stopped work makes no new work: no judging is queued or asked.
 */
export function parentStopped(sq: Pick<Square, 'db'>, comparisonId: string | null): boolean {
  if (!comparisonId) return false;
  if ((sq.db.prepare('SELECT state FROM hall_comparisons WHERE id = ?').get(comparisonId) as { state: string } | undefined)?.state === 'canceled') return true;
  return !!sq.db
    .prepare("SELECT 1 FROM hall_trials t JOIN hall_experiments e ON e.id = t.experiment_id WHERE t.comparison_id = ? AND e.state IN ('stopped','blocked') UNION ALL SELECT 1 FROM hall_experiments WHERE final_comparison_id = ? AND state IN ('stopped','blocked')")
    .get(comparisonId, comparisonId);
}

/** After an answered run: a judging is queued if the set has a judge who isn't in the run. */
export function queueJudging(sq: Square, run: RunRow): boolean {
  if (run.end_reason !== 'answered') return false;
  // Never for a run whose comparison was stopped (QC-h7-5): stopped work makes no new work.
  if (parentStopped(sq, run.comparison_id)) return false; // QC-h8-2: nor for a stopped experiment's

  const set = sq.db.prepare('SELECT s.judge_id FROM hall_task_sets s JOIN hall_tasks t ON t.set_id = s.id WHERE t.id = ?').get(run.task_id) as { judge_id: string | null } | undefined;
  const judge = set?.judge_id;
  if (!judge || judge === run.entry_id) return false;
  if (judgeConflicts(sq.db, run, judge)) return false; // H5: never a judge of a comparison it is one side of
  if (run.thread_id && sq.db.prepare('SELECT 1 FROM hall_bench_members WHERE thread_id = ? AND principal_id = ?').get(run.thread_id, judge)) return false;
  sq.db.prepare("INSERT OR IGNORE INTO hall_judgings (id, run_id, judge_id, state, created_ms) VALUES (?, ?, ?, 'queued', ?)").run(newId('hallJudging'), run.id, judge, sq.now());
  return true;
}

interface JudgingRow {
  id: string;
  run_id: string;
  judge_id: string;
  state: string;
  thread_id: string | null;
  ask_message_id: string | null;
  request_id: string | null;
  budget_entry_id: string | null;
  created_ms: number;
  started_ms: number | null;
}

/** The answer the owner received for a run (as delivered to them). */
export function answerText(sq: Square, run: RunRow): string | null {
  if (!run.request_id) return null;
  const r = sq.db.prepare('SELECT answer_message_id FROM requests WHERE id = ?').get(run.request_id) as { answer_message_id: string | null } | undefined;
  if (!r?.answer_message_id) return null;
  const v = sq.db.prepare('SELECT v.body FROM deliveries d JOIN message_versions v ON v.id = d.version_id WHERE d.message_id = ? AND d.recipient_id = ?').get(r.answer_message_id, sq.ownerId()) as { body: string } | undefined;
  return v?.body ?? null;
}

/**
 * Any push to an agent in bench work answered HTTP 429, noted once: that agent's vendor waits for the next night (QC-h4-9).
 * Integration 4: from the live bench threads (open, or still containing their members) outward, by their indexes: a
 * thread's messages are capped by its turns, so this never reads the Square's deliveries at large (bound matrix B).
 */
export function scanRateSignals(sq: Square, now: number): number {
  const rows = sq.db
    .prepare(
      `SELECT d.message_id, d.recipient_id, p.vendor FROM hall_bench_threads t CROSS JOIN messages m ON m.thread_id = t.thread_id CROSS JOIN deliveries d ON d.message_id = m.id JOIN principals p ON p.id = d.recipient_id
       WHERE (t.open = 1 OR t.contain_until_ms > ?) AND p.kind = 'agent' AND d.reason LIKE '%HTTP 429%'
       AND NOT EXISTS (SELECT 1 FROM hall_rate_signals s WHERE s.message_id = d.message_id AND s.recipient_id = d.recipient_id)`,
    )
    .all(now) as { message_id: string; recipient_id: string; vendor: string | null }[];
  for (const r of rows) {
    sq.db.prepare('INSERT OR IGNORE INTO hall_rate_signals (message_id, recipient_id, at_ms) VALUES (?, ?, ?)').run(r.message_id, r.recipient_id, now);
    holdVendor(sq.db, r.vendor ?? 'unknown', 'rate_limit', { now });
  }
  return rows.length;
}

/** A judging's end goes through the one teardown (T.judging): its thread withdrawn, its admission given back if its question never arrived. */
async function endJudging(sq: Square, owner: Principal, j: JudgingRow, state: 'graded' | 'unreadable' | 'ended' | 'failed', note: string | null = null, _refund = false): Promise<void> {
  teardown(sq, () => stopJudgingTx(sq, owner, j, state, note));
}

/** One pass: reads the answers of judgings asked, ends late or stalled ones, asks queued ones (budget permitting). */
export async function progressJudgings(sq: Square, owner: Principal, opts: { stopAll?: boolean } = {}): Promise<{ asked: number; graded: number }> {
  let asked = 0;
  let graded = 0;
  const now = sq.now();
  if (opts.stopAll) {
    for (const j of sq.db.prepare("SELECT * FROM hall_judgings WHERE state IN ('queued','asked')").all() as JudgingRow[]) await endJudging(sq, owner, j, 'ended');
    return { asked, graded };
  }
  for (const j of sq.db.prepare("SELECT * FROM hall_judgings WHERE state = 'asked'").all() as JudgingRow[]) {
    const req = j.request_id ? (sq.db.prepare('SELECT state, answer_message_id, delivered_at FROM requests WHERE id = ?').get(j.request_id) as { state: string; answer_message_id: string | null; delivered_at: string | null } | undefined) : undefined;
    const deadline = j.thread_id ? ((sq.db.prepare('SELECT deadline_ms FROM hall_bench_threads WHERE thread_id = ?').get(j.thread_id) as { deadline_ms: number } | undefined)?.deadline_ms ?? 0) : 0;
    if (req?.state === 'answered' && req.answer_message_id) {
      const v = sq.db
        .prepare('SELECT v.body, m.created_ms FROM deliveries d JOIN message_versions v ON v.id = d.version_id JOIN messages m ON m.id = d.message_id WHERE d.message_id = ? AND d.recipient_id = ?')
        .get(req.answer_message_id, owner.id) as { body: string; created_ms: number } | undefined;
      const parsed = v && v.created_ms <= deadline ? parseJudge(v.body) : null;
      if (parsed) {
        sq.db
          .transaction(() => {
            sq.db.prepare("UPDATE hall_grades SET superseded_ms = ? WHERE run_id = ? AND grader = 'judge' AND superseded_ms IS NULL").run(now, j.run_id);
            sq.db.prepare("INSERT INTO hall_grades (id, run_id, grader, grader_id, verdict, note, category, created_ms) VALUES (?, ?, 'judge', ?, ?, ?, NULL, ?)").run(newId('hallGrade'), j.run_id, j.judge_id, parsed.verdict, parsed.note, now);
            settleVerdict(sq, j.run_id);
          })
          .immediate();
        await endJudging(sq, owner, j, 'graded');
      } else await endJudging(sq, owner, j, 'unreadable');
      graded++;
      continue;
    }
    const open = !!req && ['held', 'queued', 'delivered', 'claimed', 'needs_input'].includes(req.state);
    // A 429 on its question before the judge ever got it: given back, like a run not picked up (QC-h4-8, QC-h4-9).
    const limited = !!j.ask_message_id && !!sq.db.prepare('SELECT 1 FROM hall_rate_signals WHERE message_id = ? AND recipient_id = ?').get(j.ask_message_id, j.judge_id) && !req?.delivered_at;
    if (!open || limited || now > deadline) await endJudging(sq, owner, j, 'ended', null, limited || (open && !req?.delivered_at));
  }
  // M1-18: at most JUDGINGS.ask asked a pass, from JUDGINGS.scan queued: one whose judge is busy (in a test run or another
  // judging) or can't be admitted is passed over without counting. M2-22: each pass goes on from where the last stopped
  // (JUDGING_CURSOR, by created_ms and id), starting again from the oldest once the queue's end is reached, so judgings
  // that can't be asked never take every pass's whole scan and keep later ones waiting.
  const cursor = (() => {
    const [ms, id] = (getSetting(sq.db, JUDGING_CURSOR) ?? '').split(' ');
    return Number.isFinite(Number(ms)) && id ? { ms: Number(ms), id } : { ms: -1, id: '' };
  })();
  const batch = sq.db.prepare(`SELECT * FROM hall_judgings WHERE state = 'queued' AND (created_ms, id) > (?, ?) ORDER BY created_ms, id LIMIT ${JUDGINGS.scan}`).all(cursor.ms, cursor.id) as JudgingRow[];
  let considered: JudgingRow | null = null;
  let beforeThis: JudgingRow | null = null;
  let halted = false;
  for (const j of batch) {
    if (asked >= JUDGINGS.ask) break;
    beforeThis = considered;
    considered = j;
    const run = sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(j.run_id) as RunRow;
    const judge = getPrincipal(sq.db, j.judge_id);
    const task = runTask(sq, run);
    const answer = answerText(sq, run);
    const stopped = parentStopped(sq, run.comparison_id); // QC-h8-2: a stopped comparison's or experiment's
    // QC-b2-4: a task an experiment now holds out is never given to a judge before its final score (but in it).
    const held = (): boolean => heldOut(sq.db).hides(run.task_id, { comparison: run.comparison_id });

    if (stopped || held() || !judge || judge.kind !== 'agent' || judge.status !== 'active' || judge.id === run.entry_id || !answer || !task || judgeNow(sq, run.task_id) !== j.judge_id) {
      await endJudging(sq, owner, j, 'ended');
      continue;
    }
    if (openBenchOf(sq.db, judge.id)) continue; // QC-b3-5: from the open threads, never the judge's history
    let stop = false;
    try {
      const started = sq.db
        .transaction((): boolean => {
          // Pause and the switch as they are now, under the transaction that asks (QC-h4-6).
          if (sq.paused() || !hallOn(sq)) {
            stop = true;
            return false;
          }
          if ((sq.db.prepare('SELECT state FROM hall_judgings WHERE id = ?').get(j.id) as { state: string } | undefined)?.state !== 'queued') return false;
          // QC-ab4-8: still the set's judge, under the lock that asks (the owner may have cleared or replaced it).
          if (judgeNow(sq, run.task_id) !== j.judge_id) {
            stopJudgingTx(sq, owner, j, 'ended', JUDGE_CHANGED);
            return false;
          }
          if (held()) throw new SquareError('CONFLICT', 'Its task is now held out by an experiment until its final score.');
          // A judge paid per use: a bounded reservation from the dollar budget, or it doesn't judge (QC-h5-5).
          const a = admit(sq.db, { kind: 'judge', vendor: judge.vendor ?? 'unknown', cents: apiBilled(sq, [judge.id]).length ? API_RESERVE_CENTS.judge : 0, ref: j.id }, { now });
          if (!a.ok) {
            // Outside the window or over tonight's judge calls: it waits for a later pass (a later night).
            if (a.reason === 'outside_window' || a.reason === 'judge_night') stop = true;
            return false;
          }
          const out = sq.submit({
            sender: owner,
            binding: 'system',
            intent: 'ask',
            to: [judge.id],
            title: 'TensorHall: grading a test run',
            text: judgeQuestion(task.instruction, task.good_result, answer),
            onWritten: (messageId) => {
              const thread = (sq.db.prepare('SELECT thread_id FROM messages WHERE id = ?').get(messageId) as { thread_id: string }).thread_id;
              sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES (?, 'judging', ?, 1, 2, ?)").run(thread, j.id, now + RUN_CAPS.minutes * 60_000);
              for (const p of [owner.id, judge.id]) sq.db.prepare('INSERT OR IGNORE INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)').run(thread, p);
              sq.db.prepare("UPDATE hall_judgings SET state = 'asked', thread_id = ?, ask_message_id = ?, budget_entry_id = ?, started_ms = ? WHERE id = ?").run(thread, messageId, a.id, now, j.id);
            },
          });
          sq.db.prepare('UPDATE hall_judgings SET request_id = ? WHERE id = ?').run(out.requests[0]?.id ?? null, j.id);
          return true;
        })
        .immediate();
      if (started) asked++;
    } catch (e) {
      // Nothing of it committed (its admission included). Custody lag or a pause landing meanwhile (QC-b4-7, stop matrix
      // F): it stays queued and is asked once that clears, as a run's start does; the pass stops asking. Anything else:
      // marked as couldn't be asked, with the reason the owner sees (QC-h4-17).
      if (isSquareError(e) && (e.code === 'CUSTODY_LAG' || e.code === 'PAUSED')) {
        stop = true;
        halted = true;
        break;
      }
      await endJudging(sq, owner, j, 'failed', e instanceof Error ? e.message.slice(0, 200) : 'It couldn’t be asked.');
    }
    if (stop) {
      halted = true;
      break;
    }
  }
  // Where the next pass goes on from (M2-22): after the last one this pass looked at (not one it stopped at, which waits);
  // from the oldest again once it reached the end of the queue.
  const done = halted ? beforeThis : considered;
  if (batch.length === 0 || (!halted && asked < JUDGINGS.ask && batch.length < JUDGINGS.scan)) sq.db.prepare('DELETE FROM settings WHERE k = ?').run(JUDGING_CURSOR);
  else if (done) setSetting(sq.db, JUDGING_CURSOR, `${done.created_ms} ${done.id}`);
  return { asked, graded };
}

/**
 * Called by Square.markPushFailed when a push fails (QC-h5-10): a 429 to an agent in bench work (an open or contained
 * bench thread) is recorded as a structured signal and its vendor held, in one transaction, at the moment it happens; a
 * later retry's error can't erase it. Best effort: it never changes what markPushFailed does.
 */
/**
 * Called by Square.pushAllowed right before each push (QC-b4-3, AC-H29): a delivery in bench work (an open or contained
 * bench thread) to an agent whose vendor is held waits, whatever it is (the run's question, a follow-up, a member's post
 * to another), until the hold ends; the run meanwhile ends at its caps through the one teardown, which withdraws it. A
 * dispatch check only: it defers, never sends, and the send path's one Hall check is unchanged (H-14).
 */
export function benchPushHeld(db: DB, d: { message_id: string; recipient_id: string }, now: number): boolean {
  if (!db.prepare('SELECT 1 FROM messages m JOIN hall_bench_threads t ON t.thread_id = m.thread_id WHERE m.id = ? AND (t.open = 1 OR t.contain_until_ms > ?)').get(d.message_id, now)) return false;
  return vendorHeldFor(db, d.recipient_id, now);
}

/** Whether an agent's vendor is held now (a rate or usage limit signalled in bench work): bench deliveries to it wait. */
export function vendorHeldFor(db: DB, recipientId: string, now: number): boolean {
  const p = db.prepare('SELECT kind, vendor FROM principals WHERE id = ?').get(recipientId) as { kind: string; vendor: string | null } | undefined;
  if (!p || (p.kind !== 'agent' && p.kind !== 'guest' && p.kind !== 'road_agent')) return false;
  return !!db.prepare('SELECT 1 FROM hall_budget_holds WHERE vendor = ? AND until_ms > ?').get(normVendor(p.vendor ?? 'unknown'), now);
}

export function noteRateSignal(db: DB, d: { message_id: string; recipient_id: string }, why: string, now: number): void {
  try {
    if (!/\bHTTP 429\b/.test(why)) return;
    if (!db.prepare('SELECT 1 FROM messages m JOIN hall_bench_threads t ON t.thread_id = m.thread_id WHERE m.id = ? AND (t.open = 1 OR t.contain_until_ms > ?)').get(d.message_id, now)) return;
    const vendor = (db.prepare('SELECT vendor FROM principals WHERE id = ?').get(d.recipient_id) as { vendor: string | null } | undefined)?.vendor ?? 'unknown';
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO hall_rate_signals (message_id, recipient_id, at_ms) VALUES (?, ?, ?)').run(d.message_id, d.recipient_id, now);
      holdVendor(db, vendor, 'rate_limit', { now });
    }).immediate();
  } catch {
    // not recorded: the scan in the next bench pass is the backstop
  }
}
