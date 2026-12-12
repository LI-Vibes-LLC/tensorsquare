import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { comparisonResult, comparisonState, createComparison, type ComparisonRow } from '../bench/compare.js';
import { stopExperimentTx, teardown } from '../bench/teardown.js';
import { benchAgent, heldOut, ownerWords, runTask, type TaskRow } from '../bench/tasks.js';
import { COMPARE } from '../bench/compare.js';
import { HELD_JOB_NOTE, jobTasks, queueJob, type JobRow } from './jobs.js';
import { draftsFor, proposeSuggestion } from './seam.js';

// Experiments (AC-H38, AC-H39): the research loop turned on the owner's own setup. A fixed measure (tasks
// passed, by H5's honest rule), one thing that may change (the brief before each task, or which agent does them), one
// candidate at a time, keep or discard, a full log.
//  - Visible and held-out tasks: the tasks' own held-out flag; at least 2 of each. A trial is an H5 comparison of the best
//    so far (A) against one candidate (B) on the visible tasks only; it is kept only if B wins by the rule, and a tie
//    keeps the simpler (A). The held-out tasks are never in a trial and never in the analyst's inputs; after the last
//    trial, one final comparison of where it started (A) against the best (B) on the held-out tasks.
//  - Caps: max_trials (default 8); stop after 4 in a row with nothing kept; every run inside the test budget.
//  - A prompt fix (GEPA style): an experiment on the brief may ask the analyst for rewrites; they wait for the owner.
//    The end is labelled "tested" only if the best was kept on the visible tasks and, on the held-out ones, passed at
//    least as many as the baseline; otherwise "untested idea".
//  - It ends in a suggestion draft (seam.ts) with its evidence. An experiment applies nothing.

export const EXPERIMENT = { maxTrials: 8, stall: 4, minVisible: 2, minHeld: 2, candidates: 6, brief: 2000, goal: 200 } as const;

type Spec = { brief?: string; entry_id?: string };
const Cand = z.object({ brief: z.string().trim().max(EXPERIMENT.brief).optional(), entry_id: z.string().min(1).max(40).optional() }).strict();
const NewExperiment = z
  .object({
    goal: z.string().trim().min(1).max(EXPERIMENT.goal),
    variable: z.enum(['brief', 'agent']),
    task_ids: z.array(z.string().min(1).max(40)).min(EXPERIMENT.minVisible + EXPERIMENT.minHeld).max(20),
    baseline: Cand,
    candidates: z.array(Cand).max(EXPERIMENT.candidates).default([]),
    use_analyst: z.boolean().default(false),
    max_trials: z.number().int().min(1).max(EXPERIMENT.maxTrials).default(EXPERIMENT.maxTrials),
  })
  .strict();

export interface ExperimentRow {
  id: string;
  goal: string;
  variable: 'brief' | 'agent';
  task_ids: string;
  held_ids: string;
  baseline: string;
  best: string;
  best_trial_id: string | null;
  max_trials: number;
  trials_run: number;
  stall: number;
  use_analyst: number;
  state: 'running' | 'waiting' | 'final' | 'done' | 'stopped' | 'blocked';
  final_comparison_id: string | null;
  result: string | null;
  created_by: string;
  created_ms: number;
  ended_ms: number | null;
}
interface TrialRow {
  id: string;
  experiment_id: string;
  n: number | null;
  source: 'owner' | 'analyst';
  spec: string;
  addresses: string;
  state: string;
  comparison_id: string | null;
  passes_best: number | null;
  passes_candidate: number | null;
  note?: string | null;
  created_ms: number;
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

const specKey = (s: Spec) => (s.entry_id ? `agent:${s.entry_id}` : `brief:${s.brief ?? ''}`);

function checkSpec(sq: Square, variable: 'brief' | 'agent', s: z.infer<typeof Cand>, what: string): Spec {
  if (variable === 'agent') {
    if (!s.entry_id || s.brief) throw new SquareError('INVALID_REQUEST', `Name the agent for ${what}.`);
    return { entry_id: benchAgent(sq, s.entry_id, `agent for ${what}`).id };
  }
  if (s.entry_id) throw new SquareError('INVALID_REQUEST', `${what} is a brief, not an agent.`);
  return s.brief ? { brief: ownerWords(s.brief, `brief for ${what}`) } : {};
}

/** The analyst's inputs for a prompt fix: the goal, the brief, the visible tasks and their failures. Never a held-out task. */
function promptFixInputs(sq: Square, goal: string, brief: string, visible: TaskRow[]): Record<string, unknown> {
  const ids = visible.map((t) => t.id);
  const marks = ids.map(() => '?').join(',');
  const failures = sq.db
    .prepare(
      `SELECT f.category, f.note, r.task_id FROM hall_failures f JOIN hall_runs r ON r.id = f.run_id
       WHERE f.removed_ms IS NULL AND r.task_id IN (${marks}) ORDER BY f.created_ms DESC LIMIT 30`,
    )
    .all(...ids) as { category: string | null; note: string; task_id: string }[];
  const title = new Map(visible.map((t) => [t.id, t.title]));
  return {
    goal,
    current_brief: brief,
    tasks: visible.map((t) => ({ title: t.title, instruction: t.instruction, good_result: t.good_result })),
    failures: failures.map((f) => ({ task: title.get(f.task_id) ?? '', category: f.category, note: f.note })),
  };
}

export function createExperiment(sq: Square, owner: Principal, raw: unknown): ExperimentRow {
  const e = parse(NewExperiment, raw);
  ownerWords(e.goal, 'goal');
  const tasks = [...new Set(e.task_ids)].map((id) => {
    const t = sq.db.prepare('SELECT * FROM hall_tasks WHERE id = ?').get(id) as TaskRow | undefined;
    if (!t || t.state === 'archived') throw new SquareError('NOT_FOUND', 'No such task.');
    if (t.state !== 'ready') throw new SquareError('CONFLICT', `“${t.title}” is a draft: mark it ready first.`);
    return t;
  });
  const visible = tasks.filter((t) => !t.held_out);
  const held = tasks.filter((t) => t.held_out);
  if (visible.length < EXPERIMENT.minVisible || held.length < EXPERIMENT.minHeld)
    throw new SquareError('INVALID_REQUEST', `Choose at least ${EXPERIMENT.minVisible} tasks to try candidates on and ${EXPERIMENT.minHeld} held-out tasks for the final score (about a third of them).`);
  // Each side must fit one comparison (QC-h7-10): an experiment that couldn't run a single trial is refused now.
  if (visible.length > COMPARE.maxTasks || held.length > COMPARE.maxTasks) throw new SquareError('INVALID_REQUEST', `At most ${COMPARE.maxTasks} tasks to try candidates on, and ${COMPARE.maxTasks} held out: each is one comparison.`);
  // A task another experiment holds out can't be used here until that one has its final score (QC-h7-8).
  for (const t of tasks) heldOut(sq.db).assert(t.id);
  const baseline = checkSpec(sq, e.variable, e.baseline, 'where it starts');
  const cands = e.candidates.map((c, i) => checkSpec(sq, e.variable, c, `candidate ${i + 1}`));
  const seen = new Set([specKey(baseline)]);
  for (const c of cands) {
    if (seen.has(specKey(c))) throw new SquareError('INVALID_REQUEST', 'Each candidate must differ from where it starts and from the others.');
    seen.add(specKey(c));
  }
  if (e.use_analyst && e.variable !== 'brief') throw new SquareError('INVALID_REQUEST', 'The analyst proposes rewrites of a brief: choose the brief as what changes.');
  if (!cands.length && !e.use_analyst) throw new SquareError('INVALID_REQUEST', 'Give at least one candidate, or ask the analyst for rewrites.');
  const id = newId('hallExperiment');
  const now = sq.now();
  let fenced: string[] = [];
  sq.db
    .transaction(() => {
      // QC-b2-4/5: holding tasks out is a reservation, made under the write lock against everything that has them now.
      fenced = reserve(sq, tasks, held);
      sq.log({ type: 'hall.experiment_started', actor: owner.id, chain: [owner.id], subject: id, payload: { experiment: id, variable: e.variable, visible: visible.length, held: held.length } });
      sq.db
        .prepare("INSERT INTO hall_experiments (id, goal, variable, task_ids, held_ids, baseline, best, max_trials, use_analyst, state, created_by, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)")
        .run(id, e.goal, e.variable, JSON.stringify(visible.map((t) => t.id)), JSON.stringify(held.map((t) => t.id)), JSON.stringify(baseline), JSON.stringify(baseline), e.max_trials, e.use_analyst ? 1 : 0, owner.id, now);
      const ins = sq.db.prepare("INSERT INTO hall_trials (id, experiment_id, n, source, spec, state, created_ms) VALUES (?, ?, NULL, 'owner', ?, 'queued', ?)");
      cands.forEach((c, i) => ins.run(newId('hallTrial'), id, JSON.stringify(c), now + i));
      if (e.use_analyst) queueJob(sq, 'prompt_fix', promptFixInputs(sq, e.goal, baseline.brief ?? '', visible), { kind: 'experiment', id });
    })
    .immediate();
  for (const j of fenced) sq.logAfterRestrictive({ type: 'hall.job_canceled', actor: owner.id, chain: [owner.id], subject: j, payload: { job: j, why: 'held out' } });
  return sq.db.prepare('SELECT * FROM hall_experiments WHERE id = ?').get(id) as ExperimentRow;
}

/**
 * Holding tasks out (QC-b2-4, QC-b2-5): run under the write lock that creates the experiment. Refused, saying why, while
 * anything already has one of them: another experiment's reservation or its trials, a run queued or under way, a judging
 * not yet done, or an analyst job taken (its inputs already disclosed). Analyst jobs still queued that would disclose one
 * are fenced (cancelled) here; the analyst never sees them. Returns the jobs fenced, to be logged after.
 */
function reserve(sq: Square, tasks: TaskRow[], held: TaskRow[]): string[] {
  const h = heldOut(sq.db);
  for (const t of tasks) h.assert(t.id);
  const ids = new Set(held.map((t) => t.id));
  const runLive = sq.db.prepare("SELECT 1 FROM hall_runs WHERE task_id = ? AND state IN ('queued','running') LIMIT 1");
  const judging = sq.db.prepare("SELECT 1 FROM hall_judgings j JOIN hall_runs r ON r.id = j.run_id WHERE r.task_id = ? AND j.state IN ('queued','asked') LIMIT 1");
  const live = sq.db.prepare("SELECT task_ids FROM hall_experiments WHERE state IN ('running','waiting','final')").all() as { task_ids: string }[];
  const tried = new Set(live.flatMap((e) => JSON.parse(e.task_ids) as string[]));
  for (const t of held) {
    if (tried.has(t.id)) throw new SquareError('CONFLICT', `“${t.title}” is one another experiment still going tries its candidates on: it can be held out once that one ends.`);
    if (runLive.get(t.id)) throw new SquareError('CONFLICT', `“${t.title}” has a run queued or under way: let it finish, or stop it, before holding it out.`);
    if (judging.get(t.id)) throw new SquareError('CONFLICT', `Your judge is still grading a run of “${t.title}”: hold it out once that is done.`);
  }
  const fenced: string[] = [];
  for (const j of sq.db.prepare("SELECT * FROM hall_jobs WHERE state IN ('queued','taken') ORDER BY created_ms LIMIT 500").all() as JobRow[]) {
    if (!jobTasks(sq.db, j).some((t) => ids.has(t))) continue;
    if (j.state === 'taken') throw new SquareError('CONFLICT', 'Your analyst is working on a job that includes one of these tasks: hold it out once that job is done, or cancel the job.');
    if (sq.db.prepare("UPDATE hall_jobs SET state = 'canceled', note = ?, done_ms = ? WHERE id = ? AND state = 'queued'").run(HELD_JOB_NOTE, sq.now(), j.id).changes) fenced.push(j.id);
  }
  return fenced;
}

const Pick =z.object({ trial_ids: z.array(z.string().min(1).max(40)).min(1).max(EXPERIMENT.candidates), approve: z.boolean() }).strict();

/** The owner tries the analyst's ideas (or drops them): only then are they sent to agents and spend budget (H-6). */
export function decideCandidates(sq: Square, owner: Principal, id: string, raw: unknown): { changed: number } {
  const p = parse(Pick, raw);
  const e = sq.db.prepare("SELECT id FROM hall_experiments WHERE id = ? AND state IN ('running','waiting')").get(id);
  if (!e) throw new SquareError('CONFLICT', 'That experiment has ended.');
  let changed = 0;
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.experiment_candidates', actor: owner.id, chain: [owner.id], subject: id, payload: { experiment: id, approve: p.approve, trials: p.trial_ids } });
      for (const t of p.trial_ids) changed += sq.db.prepare("UPDATE hall_trials SET state = ? WHERE id = ? AND experiment_id = ? AND state = 'proposed'").run(p.approve ? 'queued' : 'dropped', t, id).changes;
      if (p.approve && changed) sq.db.prepare("UPDATE hall_experiments SET state = 'running' WHERE id = ? AND state = 'waiting'").run(id);
    })
    .immediate();
  return { changed };
}

/** Stopped by the owner: no more trials; a comparison under way is stopped. Restrictive: done first, logged after. */
export function stopExperiment(sq: Square, owner: Principal, id: string): { stopped: true } {
  const e = sq.db.prepare("SELECT * FROM hall_experiments WHERE id = ? AND state IN ('running','waiting','final')").get(id) as ExperimentRow | undefined;
  if (!e) throw new SquareError('CONFLICT', 'That experiment has ended.');
  // The one teardown, T.experiment (QC-h7-7): the stop, its trials, its comparisons' runs and judgings, and its analyst jobs,
  // all in one restrictive transaction; recovery re-applies it to anything a crash left live.
  teardown(sq, () => stopExperimentTx(sq, owner, id));
  sq.logAfterRestrictive({ type: 'hall.experiment_stopped', actor: owner.id, chain: [owner.id], subject: id, payload: { experiment: id } });
  return { stopped: true };
}

const labelOf = (sq: Square, variable: 'brief' | 'agent', s: Spec): string => (variable === 'agent' ? (getPrincipal(sq.db, s.entry_id!)?.name ?? 'an agent') : s.brief ? 'the brief' : 'no brief');

function compare(sq: Square, owner: Principal, e: ExperimentRow, a: Spec, b: Spec, tasks: string[], title: string, labels: [string, string] = ['A: best so far', 'B: candidate'], heldFor?: string): ComparisonRow {
  const side = (s: Spec, label: string) => ({ label, ...(s.entry_id ? { entry_id: s.entry_id } : s.brief ? { brief: s.brief } : {}) });
  return createComparison(sq, owner, { title: title.slice(0, 120), kind: e.variable === 'agent' ? 'agent' : 'words', a: side(a, labels[0]), b: side(b, labels[1]), task_ids: tasks, repeats: 1 }, null, heldFor);
}

/** Starts the final score: the held-out tasks, once, linked in the same transaction, the state re-checked (QC-h7-6). */
function finish(sq: Square, owner: Principal, e: ExperimentRow): void {
  const now = sq.now();
  const baseline = JSON.parse(e.baseline) as Spec;
  const best = JSON.parse(e.best) as Spec;
  if (specKey(best) === specKey(baseline)) {
    const n = sq.db.prepare("UPDATE hall_experiments SET state = 'done', ended_ms = ?, result = ? WHERE id = ? AND state IN ('running','waiting')").run(now, JSON.stringify({ found: false }), e.id).changes;
    if (n) sq.logAfterRestrictive({ type: 'hall.experiment_done', actor: owner.id, chain: [owner.id], subject: e.id, payload: { experiment: e.id, found: false } });
    return;
  }
  try {
    teardownFree(sq, () => {
      const cur = sq.db.prepare('SELECT * FROM hall_experiments WHERE id = ?').get(e.id) as ExperimentRow;
      if (!['running', 'waiting'].includes(cur.state) || cur.final_comparison_id) return;
      // Only now: the held-out tasks, once (AC-H39).
      const c = compare(sq, owner, cur, baseline, best, JSON.parse(cur.held_ids) as string[], `Experiment: ${cur.goal} (final score, held-out tasks)`, ['A: where it started', 'B: the best found'], cur.id);
      sq.db.prepare("UPDATE hall_experiments SET state = 'final', final_comparison_id = ? WHERE id = ? AND state IN ('running','waiting') AND final_comparison_id IS NULL").run(c.id, e.id);
    });
  } catch (err) {
    // It can't be scored (a held-out task archived, an agent switched off): blocked, with why, and nothing else held up (QC-h7-11).
    const why = err instanceof Error ? err.message.slice(0, 200) : 'Its final score couldn’t start.';
    teardown(sq, () => stopExperimentTx(sq, owner, e.id, 'blocked', why));
    sq.logAfterRestrictive({ type: 'hall.experiment_done', actor: owner.id, chain: [owner.id], subject: e.id, payload: { experiment: e.id, blocked: true } });
  }
}

/** A transaction for starts (not stops): creation and its links commit together. */
const teardownFree = <T>(sq: Square, fn: () => T): T => sq.db.transaction(fn).immediate();

/** One step for each experiment going (from the bench's worker pass). One experiment's trouble never stops another's. */
export async function progressExperiments(sq: Square, owner: Principal): Promise<number> {
  let steps = 0;
  for (const e of sq.db.prepare("SELECT * FROM hall_experiments WHERE state IN ('running','waiting','final')").all() as ExperimentRow[]) {
    try {
      steps += stepExperiment(sq, owner, e);
    } catch {
      // left for the next pass; the rest go on (QC-h7-11)
    }
  }
  return steps;
}

function stepExperiment(sq: Square, owner: Principal, e: ExperimentRow): number {
  const now = sq.now();
  if (e.state === 'final') {
    const c = sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(e.final_comparison_id) as ComparisonRow | undefined;
    if (!c) return 0;
    const st = comparisonState(sq.db, c);
    if (st !== 'done' && st !== 'canceled') return 0;
    const r = comparisonResult(sq.db, c);
    const held = (JSON.parse(e.held_ids) as string[]).length;
    const kept = !!e.best_trial_id && (sq.db.prepare('SELECT state FROM hall_trials WHERE id = ?').get(e.best_trial_id) as { state: string } | undefined)?.state === 'kept';
    // Holds: on every held-out task (at least 2), none of them left out, and the final comparison not stopped, it passed
    // at least as many as where it started (QC-h7-14). Anything less is inconclusive: never Tested.
    const complete = c.state !== 'canceled' && held >= EXPERIMENT.minHeld && r.complete === held;
    const holds = complete && r.passes.b >= r.passes.a;
    const label: 'tested' | 'untested idea' = kept && holds ? 'tested' : 'untested idea';
    const baseline = JSON.parse(e.baseline) as Spec;
    const best = JSON.parse(e.best) as Spec;
    const trials = sq.db.prepare('SELECT state, passes_best, passes_candidate, comparison_id FROM hall_trials WHERE experiment_id = ? AND n IS NOT NULL ORDER BY n').all(e.id) as { state: string; passes_best: number | null; passes_candidate: number | null; comparison_id: string }[];
    let done = false;
    sq.db
      .transaction(() => {
        // Fenced on the state as it is now (QC-h7-7): a Stop meanwhile wins.
        if (!sq.db.prepare("UPDATE hall_experiments SET state = 'done', ended_ms = ?, result = ? WHERE id = ? AND state = 'final'").run(now, JSON.stringify({ found: true, holds, complete, missing: held - r.complete, label, final: { tasks: r.complete, of: held, passes_baseline: r.passes.a, passes_best: r.passes.b } }), e.id).changes) return;
        proposeSuggestion(sq, {
          source: 'experiment',
          kind: e.variable === 'brief' ? 'prompt_fix' : 'agent_for_tasks',
          subject: { kind: 'experiment', id: e.id },
          title: e.variable === 'brief' ? `A new brief for: ${e.goal}` : `Another agent for: ${e.goal}`,
          evidence: { experiment: e.id, trials, final: { comparison: c.id, tasks: r.complete, of: held, passes_baseline: r.passes.a, passes_best: r.passes.b }, holds, complete },
          before: e.variable === 'brief' ? (baseline.brief ?? '') : labelOf(sq, 'agent', baseline),
          after: e.variable === 'brief' ? (best.brief ?? '') : labelOf(sq, 'agent', best),
          label,
        });
        done = true;
      })
      .immediate();
    if (done) sq.logAfterRestrictive({ type: 'hall.experiment_done', actor: owner.id, chain: [owner.id], subject: e.id, payload: { experiment: e.id, found: true, label } });
    return done ? 1 : 0;
  }
  const running = sq.db.prepare("SELECT * FROM hall_trials WHERE experiment_id = ? AND state = 'running'").get(e.id) as TrialRow | undefined;
  if (running) {
    const c = sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(running.comparison_id) as ComparisonRow | undefined;
    if (!c) return 0;
    const st = comparisonState(sq.db, c);
    if (st !== 'done' && st !== 'canceled') return 0;
    const r = comparisonResult(sq.db, c);
    // Kept only if the candidate wins by the honest rule; a tie keeps the simpler (the best so far).
    const kept = r.verdict === 'b';
    sq.db
      .transaction(() => {
        // Fenced (QC-h7-7): only a trial still running in an experiment still going.
        if (!sq.db.prepare("SELECT 1 FROM hall_experiments WHERE id = ? AND state IN ('running','waiting')").get(e.id)) return;
        if (!sq.db.prepare("UPDATE hall_trials SET state = ?, passes_best = ?, passes_candidate = ?, ended_ms = ? WHERE id = ? AND state = 'running'").run(kept ? 'kept' : 'discarded', r.passes.a, r.passes.b, now, running.id).changes) return;
        if (kept) sq.db.prepare("UPDATE hall_experiments SET best = ?, best_trial_id = ?, stall = 0, trials_run = trials_run + 1 WHERE id = ? AND state IN ('running','waiting')").run(running.spec, running.id, e.id);
        else sq.db.prepare("UPDATE hall_experiments SET stall = stall + 1, trials_run = trials_run + 1 WHERE id = ? AND state IN ('running','waiting')").run(e.id);
      })
      .immediate();
    return 1;
  }
  const capped = e.trials_run >= e.max_trials || e.stall >= EXPERIMENT.stall;
  const next = capped ? undefined : (sq.db.prepare("SELECT * FROM hall_trials WHERE experiment_id = ? AND state = 'queued' ORDER BY created_ms LIMIT 1").get(e.id) as TrialRow | undefined);
  if (next) {
    const best = JSON.parse(e.best) as Spec;
    const cand = JSON.parse(next.spec) as Spec;
    if (specKey(cand) === specKey(best)) {
      sq.db.prepare("UPDATE hall_trials SET state = 'dropped', note = 'The same as the best so far.', ended_ms = ? WHERE id = ? AND state = 'queued'").run(now, next.id);
      return 1;
    }
    try {
      // The comparison, its runs and the trial's link in one transaction, the experiment's state and caps re-checked
      // inside it (QC-h7-6): a crash leaves either a running trial with its comparison, or neither.
      teardownFree(sq, () => {
        const cur = sq.db.prepare('SELECT * FROM hall_experiments WHERE id = ?').get(e.id) as ExperimentRow;
        if (!['running', 'waiting'].includes(cur.state) || cur.trials_run >= cur.max_trials || cur.stall >= EXPERIMENT.stall) return;
        if ((sq.db.prepare('SELECT state FROM hall_trials WHERE id = ?').get(next.id) as { state: string }).state !== 'queued') return;
        const c = compare(sq, owner, cur, best, cand, JSON.parse(cur.task_ids) as string[], `Experiment: ${cur.goal} (trial ${cur.trials_run + 1})`);
        sq.db.prepare("UPDATE hall_trials SET state = 'running', n = ?, comparison_id = ? WHERE id = ? AND state = 'queued'").run(cur.trials_run + 1, c.id, next.id);
        if (cur.state === 'waiting') sq.db.prepare("UPDATE hall_experiments SET state = 'running' WHERE id = ? AND state = 'waiting'").run(e.id);
      });
    } catch (err) {
      // It can't be compared now (a task archived, an agent switched off): dropped, saying why (QC-h7-10).
      sq.db.prepare("UPDATE hall_trials SET state = 'dropped', note = ?, ended_ms = ? WHERE id = ? AND state = 'queued'").run(err instanceof Error ? err.message.slice(0, 200) : 'It couldn’t be compared.', now, next.id);
    }
    return 1;
  }
  if (capped) sq.db.prepare("UPDATE hall_trials SET state = 'skipped', note = 'The limits came first.', ended_ms = ? WHERE experiment_id = ? AND state IN ('queued','proposed')").run(now, e.id);
  const waitingOnOwner = !capped && !!sq.db.prepare("SELECT 1 FROM hall_trials WHERE experiment_id = ? AND state = 'proposed'").get(e.id);
  const waitingOnAnalyst = !capped && !!sq.db.prepare("SELECT 1 FROM hall_jobs WHERE subject_id = ? AND state IN ('queued','taken')").get(e.id);
  if (waitingOnOwner || waitingOnAnalyst) {
    if (e.state !== 'waiting') sq.db.prepare("UPDATE hall_experiments SET state = 'waiting' WHERE id = ? AND state = 'running'").run(e.id);
    return 0;
  }
  finish(sq, owner, e);
  return 1;
}

// Views

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function specView(sq: Square, s: Spec) {
  return s.entry_id ? { agent: { id: s.entry_id, name: getPrincipal(sq.db, s.entry_id)?.name ?? 'a removed agent' }, brief: null } : { agent: null, brief: s.brief ?? '' };
}

export function experimentList(sq: Square) {
  const rows = sq.db.prepare('SELECT * FROM hall_experiments ORDER BY created_ms DESC LIMIT 50').all() as ExperimentRow[];
  return rows.map((e) => ({
    id: e.id,
    goal: e.goal,
    variable: e.variable,
    state: e.state,
    trials_run: e.trials_run,
    max_trials: e.max_trials,
    created_at: iso(e.created_ms),
    result: e.result ? (JSON.parse(e.result) as Record<string, unknown>) : null,
  }));
}

export function experimentPage(sq: Square, id: string) {
  const e = sq.db.prepare('SELECT * FROM hall_experiments WHERE id = ?').get(id) as ExperimentRow | undefined;
  if (!e) throw new SquareError('NOT_FOUND', 'No such experiment.');
  const title = (tid: string) => {
    const run = { task_id: tid };
    return runTask(sq, run)?.title ?? 'A removed task';
  };
  const trials = sq.db.prepare('SELECT * FROM hall_trials WHERE experiment_id = ? ORDER BY COALESCE(n, 1000), created_ms').all(id) as TrialRow[];
  const final = e.final_comparison_id ? (sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(e.final_comparison_id) as ComparisonRow | undefined) : undefined;
  const finalDone = final ? ['done', 'canceled'].includes(comparisonState(sq.db, final)) : false;
  return {
    experiment: {
      id: e.id,
      goal: e.goal,
      variable: e.variable,
      state: e.state,
      max_trials: e.max_trials,
      trials_run: e.trials_run,
      stall: e.stall,
      stall_limit: EXPERIMENT.stall,
      use_analyst: !!e.use_analyst,
      created_at: iso(e.created_ms),
      ended_at: iso(e.ended_ms),
      visible: (JSON.parse(e.task_ids) as string[]).map((t) => ({ id: t, title: title(t) })),
      // Held-out tasks stay unnamed until the final score is in (QC-h7-8): only how many.
      held_count: (JSON.parse(e.held_ids) as string[]).length,
      held: e.state === 'done' || e.state === 'stopped' || e.state === 'blocked' ? (JSON.parse(e.held_ids) as string[]).map((t) => ({ id: t, title: title(t) })) : [],
      baseline: specView(sq, JSON.parse(e.baseline) as Spec),
      best: specView(sq, JSON.parse(e.best) as Spec),
      result: e.result ? (JSON.parse(e.result) as Record<string, unknown>) : null,
      // The held-out score is shown only once the final comparison is over.
      final: final ? { comparison_id: final.id, done: finalDone, ...(finalDone ? { result: comparisonResult(sq.db, final) } : {}) } : null,
    },
    trials: trials.map((t) => ({
      id: t.id,
      n: t.n,
      source: t.source,
      ...specView(sq, JSON.parse(t.spec) as Spec),
      addresses: t.addresses,
      state: t.state,
      comparison_id: t.comparison_id,
      passes_best: t.passes_best,
      passes_candidate: t.passes_candidate,
      note: t.note ?? null,
      label: t.state === 'kept' ? 'kept on the visible tasks' : t.source === 'analyst' ? 'untested idea' : null,
    })),
    drafts: draftsFor(sq, 'experiment', id),
  };
}
