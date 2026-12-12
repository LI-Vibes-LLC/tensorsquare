import { SquareError } from '@tensorsquare/contracts';
import { bankChanges, type ChangeRow } from '../../agentchanges.js';
import { getPrincipal, listPrincipals } from '../../principals.js';
import type { Square } from '../../square.js';
import { budgetMeter } from '../budget.js';
import { membersOf, type RunRow } from './grades.js';
import { blindRuns, isBlind } from './compare.js';
import { CONTAIN_AFTER_MS } from './sendcheck.js';
import { judgeAgreement } from './judge.js';
import { reportsFor } from './usage.js';
import { defaultSet, getTaskRow, HELD_OUT_TITLE, heldOut, RUN_CAPS, taskView, type TaskRow } from './tasks.js';
import { cursorOf, pageCursor } from './cursor.js';

// What the bench's screens read. Every number is counted from the bench's own rows, which the owner can
// open (H-15): a run's page links its conversation.

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const name = (sq: Square, id: string) => getPrincipal(sq.db, id)?.name ?? 'a removed agent';

/** How a run ended, in words. */
export const END_WORDS: Record<string, string> = {
  answered: 'Answered',
  declined: 'Declined by the agent',
  not_answered: 'Ended without an answer',
  cut_off_turns: `Cut off at ${RUN_CAPS.turns} agent turns`,
  cut_off_time: `Cut off at ${RUN_CAPS.minutes} minutes`,
  not_picked_up: 'Not picked up (not counted against the budget)',
  failed: 'Couldn’t start (not counted against the budget)',
  canceled: 'Stopped by you',
  hall_off: 'Stopped: the Hall was turned off',
};

/** A run as a list shows it. A compared run the Hall still hides (H5, blind grading) shows no agent, vendor or conversation. */
function runItem(sq: Square, r: RunRow & { title?: string }, blind: ReadonlySet<string> = new Set()) {
  const hidden = blind.has(r.id);
  return {
    id: r.id,
    task: { id: r.task_id, title: r.title ?? (getTaskRow(sq, r.task_id)?.title ?? 'A removed task') },
    entry: hidden ? { id: '', name: 'Hidden until you grade both sides' } : { id: r.entry_id, name: name(sq, r.entry_id) },
    vendor: hidden ? '' : r.vendor,
    state: r.state,
    end_reason: r.end_reason,
    ended_words: r.end_reason ? (END_WORDS[r.end_reason] ?? r.end_reason) : null,
    verdict: r.verdict,
    queued_at: iso(r.queued_ms),
    started_at: iso(r.started_ms),
    ended_at: iso(r.ended_ms),
    turns: r.turns,
    thread_id: hidden ? null : r.thread_id,
    comparison_id: r.comparison_id,
    version: r.comparison_id && !hidden ? r.version : null,
    blind: hidden,
  };
}

export function agentChoices(sq: Square) {
  return listPrincipals(sq.db)
    .filter((p) => p.kind === 'agent' && p.status === 'active')
    .map((p) => ({ id: p.id, name: p.name, vendor: p.vendor ?? null }));
}

export function benchView(sq: Square) {
  const set = defaultSet(sq);
  const tasks = sq.db.prepare("SELECT * FROM hall_tasks WHERE set_id = ? AND state != 'archived' ORDER BY CASE state WHEN 'ready' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200").all(set.id) as TaskRow[];
  const last = sq.db.prepare("SELECT verdict, end_reason, ended_ms FROM hall_runs WHERE task_id = ? AND state = 'ended' ORDER BY ended_ms DESC LIMIT 1");
  const queue = sq.db.prepare("SELECT r.*, t.title FROM hall_runs r JOIN hall_tasks t ON t.id = r.task_id WHERE r.state IN ('queued','running') ORDER BY CASE r.state WHEN 'running' THEN 0 ELSE 1 END, r.queued_ms LIMIT 60").all() as (RunRow & { title: string })[];
  const recent = sq.db.prepare("SELECT r.*, t.title FROM hall_runs r JOIN hall_tasks t ON t.id = r.task_id WHERE r.state IN ('ended','canceled') ORDER BY COALESCE(r.ended_ms, r.queued_ms) DESC LIMIT 10").all() as (RunRow & { title: string })[];
  const judge = set.judge_id ? getPrincipal(sq.db, set.judge_id) : null;
  const blind = blindRuns(sq.db);
  const held = heldOut(sq.db);
  return {
    set: { id: set.id, name: set.name },
    judge: judge ? { id: judge.id, name: judge.name, vendor: judge.vendor ?? null, active: judge.status === 'active', agreement: judgeAgreement(sq, judge.id) } : null,
    // QC-h7-8: a task an experiment holds out shows only that it is held out, until the final score.
    tasks: tasks.map((t) => {
      if (held.hides(t.id)) return { ...taskView(sq, t), title: HELD_OUT_TITLE, instruction: '', good_result: '', checks: [], skill: null, records: [], held_by_experiment: held.by.get(t.id)!, last_run: null };
      const l = last.get(t.id) as { verdict: string | null; end_reason: string; ended_ms: number } | undefined;
      return { ...taskView(sq, t), last_run: l ? { verdict: l.verdict, ended_words: END_WORDS[l.end_reason] ?? l.end_reason, at: iso(l.ended_ms) } : null };
    }),
    counts: {
      ready: tasks.filter((t) => t.state === 'ready').length,
      drafts: tasks.filter((t) => t.state === 'draft').length,
      held_out: tasks.filter((t) => t.held_out).length,
      goal: 20,
    },
    // QC-h5-6: a compared run still blind is in no list (its id, times and order would tell its side); its comparison stands in.
    queue: queue.filter((r) => !blind.has(r.id) && !held.hides(r.task_id, { comparison: r.comparison_id })).map((r) => runItem(sq, r)),
    blind_queued: blindSummary(sq, queue.filter((r) => blind.has(r.id) && !held.hides(r.task_id, { comparison: r.comparison_id }))),
    recent: recent.filter((r) => !blind.has(r.id) && !held.hides(r.task_id, { comparison: r.comparison_id })).map((r) => runItem(sq, r)),
    agents: agentChoices(sq),
    caps: RUN_CAPS,
    budget: budgetMeter(sq.db, sq.now()),
  };
}

export function taskPage(sq: Square, id: string) {
  const t = getTaskRow(sq, id);
  if (!t) throw new SquareError('NOT_FOUND', 'No such task.');
  heldOut(sq.db).assert(t.id); // QC-h7-8: held out by an experiment until its final score
  const runs = sq.db.prepare('SELECT * FROM hall_runs WHERE task_id = ? ORDER BY queued_ms DESC LIMIT 50').all(id) as RunRow[];
  return { task: taskView(sq, t), runs: ((blind) => runs.filter((r) => !blind.has(r.id)).map((r) => runItem(sq, { ...r, title: t.title })))(blindRuns(sq.db)), agents: agentChoices(sq), caps: RUN_CAPS };
}

export function runList(sq: Square, opts: { before?: string; limit?: number }) {
  const at = pageCursor(opts.before); // QC-ab4-20: by time and id
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  // QC-h5-6: runs still blind are left out in the query itself, so a page is never short and its cursor never theirs.
  const blind = [...blindRuns(sq.db)];
  // QC-h7-8: nor runs of tasks an experiment holds out until its final score.
  const heldIds = heldOut(sq.db).ids;
  const not =
    (blind.length ? `AND r.id NOT IN (${blind.map(() => '?').join(',')})` : '') + (heldIds.length ? ` AND r.task_id NOT IN (${heldIds.map(() => '?').join(',')})` : '');
  const rows = sq.db
    .prepare(`SELECT r.*, t.title FROM hall_runs r JOIN hall_tasks t ON t.id = r.task_id WHERE (r.queued_ms < ? OR (r.queued_ms = ? AND r.id < ?)) ${not} ORDER BY r.queued_ms DESC, r.id DESC LIMIT ?`)
    .all(at.ms, at.ms, at.id, ...blind, ...heldIds, limit + 1) as (RunRow & { title: string })[];
  const page = rows.slice(0, limit);
  return { runs: page.map((r) => runItem(sq, r)), next: rows.length > limit ? cursorOf(page[page.length - 1]!.queued_ms, page[page.length - 1]!.id) : null };
}

export function runPage(sq: Square, id: string) {
  const r = sq.db.prepare('SELECT r.*, t.title FROM hall_runs r JOIN hall_tasks t ON t.id = r.task_id WHERE r.id = ?').get(id) as (RunRow & { title: string }) | undefined;
  if (!r) throw new SquareError('NOT_FOUND', 'No such run.');
  const grades = sq.db.prepare('SELECT * FROM hall_grades WHERE run_id = ? AND superseded_ms IS NULL ORDER BY created_ms, rowid').all(id) as { grader: string; grader_id: string | null; verdict: string; note: string; category: string | null; created_ms: number }[];
  const owner = grades.filter((g) => g.grader === 'owner').pop();
  const judge = grades.filter((g) => g.grader === 'judge').pop();
  const judging = sq.db.prepare('SELECT state, judge_id, note FROM hall_judgings WHERE run_id = ?').get(id) as { state: string; judge_id: string; note: string | null } | undefined;
  const members = [...membersOf(sq.db, r.thread_id)].filter((m) => m !== sq.ownerId());
  // QC-h5-6: a run still blind has no page of its own (its times and members would tell its side): its comparison does.
  if (isBlind(sq.db, r.id)) throw new SquareError('CONFLICT', 'This run is part of a blind comparison: open it from the comparison, where you grade it.');
  heldOut(sq.db).assert(r.task_id, { comparison: r.comparison_id }); // QC-h7-8: its final comparison's own runs open
  const hidden = false;
  const outside = r.thread_id
    ? (sq.db
        .prepare('SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ? AND d.recipient_id NOT IN (SELECT principal_id FROM hall_bench_members WHERE thread_id = ?)')
        .get(r.thread_id, r.thread_id) as { n: number }).n
    : 0;
  const effects = r.thread_id ? (sq.db.prepare('SELECT e.id, e.op, e.created_at, c.name AS connection FROM hall_run_effects h JOIN effects e ON e.id = h.effect_id LEFT JOIN connections c ON c.id = e.connection_id WHERE h.thread_id = ? ORDER BY h.at_ms').all(r.thread_id) as { id: string; op: string; created_at: string; connection: string | null }[]) : [];
  const failure = sq.db.prepare('SELECT id, category, note FROM hall_failures WHERE run_id = ? AND removed_ms IS NULL').get(id) as { id: string; category: string | null; note: string } | undefined;
  const minutes = r.started_ms !== null ? Math.max(0, Math.round(((r.ended_ms ?? sq.now()) - r.started_ms) / 60_000)) : null;
  return {
    run: {
      ...runItem(sq, r, hidden ? new Set([r.id]) : undefined),
      minutes,
      max_turns: RUN_CAPS.turns,
      max_minutes: RUN_CAPS.minutes,
      members: hidden ? [] : members.map((m) => ({ id: m, name: name(sq, m) })),
      // H5: the version's brief, once its pair may be shown.
      brief: hidden ? null : r.brief,
      comparison: r.comparison_id ? { id: r.comparison_id, title: (sq.db.prepare('SELECT title FROM hall_comparisons WHERE id = ?').get(r.comparison_id) as { title: string } | undefined)?.title ?? 'A comparison' } : null,
    },
    // H5: what the run's agents said they used (their claim, labelled; no names while the run is blind).
    reported: reportsFor(sq, r.thread_id, r.request_id).map((u) => (hidden ? { ...u, agent: { id: '', name: 'An agent in the run' } } : u)),
    grades: {
      owner: owner ? { verdict: owner.verdict, note: owner.note, category: owner.category, at: iso(owner.created_ms) } : null,
      checks: grades.filter((g) => g.grader === 'check').map((g) => ({ verdict: g.verdict, words: g.note })),
      judge: judge ? { verdict: judge.verdict, note: judge.note, at: iso(judge.created_ms), judge: { id: judge.grader_id!, name: name(sq, judge.grader_id!) }, agreement: judgeAgreement(sq, judge.grader_id!) } : null,
      judging: judging ? { state: judging.state, note: judging.note, judge: { id: judging.judge_id, name: name(sq, judging.judge_id) } } : null,
    },
    contained: { outside_copies: outside, effects: effects.map((e) => ({ id: e.id, op: e.op, connection: e.connection ?? 'a connection', at: e.created_at })) },
    failure: failure ?? null,
  };
}

/** The owner's agents in a conversation (whom "How did this go?" can name), and whether it is a bench run's own. */
export function threadAgents(sq: Square, threadId: string) {
  if (!sq.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(threadId)) throw new SquareError('NOT_FOUND', 'No such conversation.');
  const agents = sq.db
    .prepare("SELECT p.id, p.name, p.vendor FROM thread_participants t JOIN principals p ON p.id = t.principal_id WHERE t.thread_id = ? AND p.kind = 'agent' ORDER BY p.name")
    .all(threadId) as { id: string; name: string; vendor: string | null }[];
  const bench = sq.db.prepare('SELECT role, ref_id FROM hall_bench_threads WHERE thread_id = ?').get(threadId) as { role: string; ref_id: string } | undefined;
  return { agents, bench_run: bench?.role === 'run' ? bench.ref_id : null };
}


/**
 * What the run's agents saved in TensorBank while it ran, each with S7's Undo. TensorBank lists its changes
 * newest first, so a search walks back from now; it says whether it reached the run's start (QC-h4-13), and gives a
 * cursor to search further, so a search cut short is never shown as "nothing was saved". (Since QC-h4-2 an agent in a test
 * run can't save to TensorBank through the Square at all; this list is for anything that got there another way.)
 */
export async function runSaves(sq: Square, id: string, opts: { before?: number } = {}): Promise<{ available: boolean; saves: ChangeRow[]; complete: boolean; next: number | null; searched: number }> {
  const r = sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as RunRow | undefined;
  if (!r) throw new SquareError('NOT_FOUND', 'No such run.');
  heldOut(sq.db).assert(r.task_id, { comparison: r.comparison_id }); // QC-b2-6: a held-out task's run, as its page
  if (!sq.bank || r.started_ms === null) return { available: !!sq.bank, saves: [], complete: true, next: null, searched: 0 };
  const members = membersOf(sq.db, r.thread_id);
  if (isBlind(sq.db, r.id)) throw new SquareError('CONFLICT', 'This run is part of a blind comparison: open it from the comparison.');
  const hidden = false;
  const from = r.started_ms;
  const to = (r.ended_ms ?? sq.now()) + CONTAIN_AFTER_MS;
  const saves: ChangeRow[] = [];
  let before = opts.before;
  let searched = 0;
  for (let page = 0; page < 10; page++) {
    const p = await bankChanges(sq, before);
    let older = false;
    for (const c of p.changes) {
      searched++;
      const at = Date.parse(c.at);
      if (at < from) older = true;
      if (at >= from && at <= to && members.has(c.agent.id) && (c.undo_op === 'bank_archive' || c.undo_op === 'bank_revert')) saves.push(hidden ? { ...c, agent: { id: '', name: 'An agent in the run' } } : c);
    }
    if (older || p.next === null) return { available: true, saves, complete: true, next: null, searched };
    before = p.next;
  }
  return { available: true, saves, complete: false, next: before ?? null, searched };
}

/** Compared runs still blind, as their comparisons: how many queued or running in each (QC-h5-6). */
function blindSummary(sq: Square, runs: RunRow[]) {
  const by = new Map<string, number>();
  for (const r of runs) if (r.comparison_id) by.set(r.comparison_id, (by.get(r.comparison_id) ?? 0) + 1);
  return [...by.entries()].map(([id, n]) => ({ comparison: { id, title: (sq.db.prepare('SELECT title FROM hall_comparisons WHERE id = ?').get(id) as { title: string } | undefined)?.title ?? 'A comparison' }, runs: n }));
}
