// Per-playbook evaluation sets: the owner keeps a set of cases for a playbook (each a past work item's inputs and
// parameters), drafts a candidate version of the playbook, and runs both the current version and the candidate on every
// case. The AI worker does the runs as ordinary work (task playbook-eval: each item carries the playbook to follow), so
// nothing is sent anywhere work isn't already sent. Outputs are kept with the run, never as records. The owner compares
// them side by side, marks which is better per case, and promotes the candidate: it becomes the playbook in use
// (playbooks.ts loadPlaybook) while it is newer than the repository's file.
import fs from 'node:fs';
import type { DB } from './db/db.js';
import { findSecrets, findSecretsAcross, TooManyToCheck } from './secrets.js';
import { listPlaybookTasks, loadPlaybook, loadPlaybookFile, parsePlaybook, type Playbook } from './playbooks.js';
import { newId, nowIso, sha256hex } from './util.js';
import { createWorkItem, inputFingerprints, workInputsChanged } from './work.js';

export const EVAL_TASK = 'playbook-eval';

export const EVAL_LIMITS = {
  casesPerTask: 30,
  nameMax: 120,
  expectationMax: 2000,
  noteMax: 500,
  playbookMax: 60_000,
  /** What one output may hold, as JSON. */
  outputMax: 200_000,
  runsKept: 20,
};

export class EvalError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'invalid' | 'conflict' = 'invalid',
  ) {
    super(message);
  }
}

/**
 * Tasks that can be evaluated: those whose work is its records and plain parameters, checked as that task's work is
 * (work.ts evalInvalid). Not a memory import (its output goes through its own tool), a bot index or a briefing (they
 * carry catalogs and copied context from many places), or a voice distillation (its material is voice items, not
 * records, and changes as the owner reviews them).
 */
const EVALUABLE = new Set(['answer', 'brief', 'commitments', 'conflicts', 'digest', 'summarize']);

/** Whether a task can be evaluated (work.ts refuses evaluation work for any other, queued before or restored). */
export function isEvaluable(task: string): boolean {
  return EVALUABLE.has(task);
}

export function evaluableTasks(dir: string): string[] {
  return listPlaybookTasks(dir).filter((t) => EVALUABLE.has(t));
}

function checkTask(dir: string, task: string): void {
  if (!evaluableTasks(dir).includes(task)) throw new EvalError('No such playbook.', 'not_found');
}

/** Promoted playbook texts, for playbooks.ts (setPromotedPlaybooks). */
export function promotedSource(db: DB): (task: string) => string | null {
  return (task) => (db.prepare('SELECT text FROM playbook_overrides WHERE task = ?').get(task) as { text: string } | undefined)?.text ?? null;
}

/** The playbook in use for a task, its text, and whether it is the repository's file or a promoted version. */
export function currentPlaybook(db: DB, dir: string, task: string): { pb: Playbook; text: string; source: 'file' | 'promoted'; file_version: number } {
  const file = loadPlaybookFile(dir, task);
  const pb = loadPlaybook(dir, task);
  const promoted = pb.file.startsWith('promoted:');
  const text = promoted ? promotedSource(db)(task)! : textOf(file.file);
  return { pb, text, source: promoted ? 'promoted' : 'file', file_version: file.version };
}

function textOf(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function cleanText(v: unknown, max: number, what: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new EvalError(`${what} must be text.`);
  const s = v.trim();
  if (s.length > max) throw new EvalError(`${what} must be at most ${max} characters.`);
  if (findSecrets(s).length) throw new EvalError(`${what} must not contain a credential.`);
  return s || null;
}

// ---------------------------------------------------------------------------------------------------------------
// Cases

export interface EvalCase {
  id: string;
  task: string;
  name: string;
  input_record_ids: string[];
  params: Record<string, unknown> | null;
  expectation: string | null;
  source_work_id: string | null;
  created_at: string;
  updated_at: string;
}

interface CaseRow {
  id: string;
  task: string;
  name: string;
  input_record_ids: string;
  params: string | null;
  expectation: string | null;
  source_work_id: string | null;
  created_at: string;
  updated_at: string;
}

const toCase = (r: CaseRow): EvalCase => ({ ...r, input_record_ids: JSON.parse(r.input_record_ids) as string[], params: r.params ? (JSON.parse(r.params) as Record<string, unknown>) : null });

export function listCases(db: DB, task: string): EvalCase[] {
  return (db.prepare('SELECT * FROM eval_cases WHERE task = ? ORDER BY created_at, id').all(task) as CaseRow[]).map(toCase);
}

export function getCase(db: DB, id: string): EvalCase {
  const r = db.prepare('SELECT * FROM eval_cases WHERE id = ?').get(id) as CaseRow | undefined;
  if (!r) throw new EvalError('No such case.', 'not_found');
  return toCase(r);
}

/** Work items of a task the owner may make cases of: done ones, newest first, with what they produced. */
export function caseSources(db: DB, task: string, limit = 30): { work_id: string; completed_at: string | null; inputs: number; result_title: string | null }[] {
  return (
    db
      .prepare(
        `SELECT w.id AS work_id, w.completed_at, w.input_record_ids AS ids, r.title AS result_title FROM work_items w LEFT JOIN records r ON r.id = w.result_record_id
         WHERE w.task = ? AND w.status = 'done' ORDER BY w.completed_at DESC LIMIT ?`,
      )
      .all(task, limit) as { work_id: string; completed_at: string | null; ids: string; result_title: string | null }[]
  ).map((w) => ({ work_id: w.work_id, completed_at: w.completed_at, inputs: (JSON.parse(w.ids) as string[]).length, result_title: w.result_title }));
}

/** Parameters of a work item a case keeps: what its task was given, without the queue's own bookkeeping. */
export function caseParams(params: string | null): Record<string, unknown> | null {
  if (!params) return null;
  const { input_fp: _fp, fp_v: _v, ...rest } = JSON.parse(params) as Record<string, unknown>;
  return Object.keys(rest).length ? rest : null;
}

/** A case made from a done work item of the task: its inputs and parameters, as they were. */
export function addCase(db: DB, dir: string, task: string, input: { work_id: string; name?: string; expectation?: string | null }): EvalCase {
  checkTask(dir, task);
  return db.transaction(() => {
    const w = db.prepare("SELECT id, task, status, input_record_ids, params FROM work_items WHERE id = ?").get(input.work_id) as
      | { id: string; task: string; status: string; input_record_ids: string; params: string | null }
      | undefined;
    if (!w || w.task !== task || w.status !== 'done') throw new EvalError(`That is not a finished ${task} work item.`, 'not_found');
    // Its parameters (a digest part's slice, say) were made for its records as they were: once one changed, they no
    // longer fit, and a newer finished item is the case to keep.
    if (workInputsChanged(db, w)) throw new EvalError('The records of that work item changed after it was done; add a newer finished item of this playbook instead.', 'conflict');
    if ((db.prepare('SELECT COUNT(*) AS n FROM eval_cases WHERE task = ?').get(task) as { n: number }).n >= EVAL_LIMITS.casesPerTask) {
      throw new EvalError(`At most ${EVAL_LIMITS.casesPerTask} cases per playbook; remove one first.`, 'conflict');
    }
    if (db.prepare('SELECT 1 FROM eval_cases WHERE source_work_id = ?').get(w.id)) throw new EvalError('That work item is already a case.', 'conflict');
    const name = cleanText(input.name, EVAL_LIMITS.nameMax, 'The name') ?? `Case from ${w.id.slice(-6)}`;
    const expectation = cleanText(input.expectation, EVAL_LIMITS.expectationMax, 'What good looks like');
    const id = newId('evc');
    const now = nowIso();
    const params = caseParams(w.params);
    // Its records as they are now: a run refuses the case once one of them changes (startRun).
    const fp = JSON.stringify(inputFingerprints(db, JSON.parse(w.input_record_ids) as string[]));
    db.prepare('INSERT INTO eval_cases (id, task, name, input_record_ids, params, expectation, source_work_id, input_fp, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      task,
      name,
      w.input_record_ids,
      params ? JSON.stringify(params) : null,
      expectation,
      w.id,
      fp,
      now,
      now,
    );
    return getCase(db, id);
  })();
}

export function updateCase(db: DB, id: string, patch: { name?: string; expectation?: string | null }): EvalCase {
  const c = getCase(db, id);
  const name = patch.name !== undefined ? (cleanText(patch.name, EVAL_LIMITS.nameMax, 'The name') ?? c.name) : c.name;
  const expectation = patch.expectation !== undefined ? cleanText(patch.expectation, EVAL_LIMITS.expectationMax, 'What good looks like') : c.expectation;
  db.prepare('UPDATE eval_cases SET name = ?, expectation = ?, updated_at = ? WHERE id = ?').run(name, expectation, nowIso(), id);
  return getCase(db, id);
}

export function deleteCase(db: DB, id: string): void {
  if (db.prepare('DELETE FROM eval_cases WHERE id = ?').run(id).changes === 0) throw new EvalError('No such case.', 'not_found');
}

// ---------------------------------------------------------------------------------------------------------------
// Candidates

export interface Candidate {
  id: string;
  task: string;
  version: number;
  text: string;
  note: string | null;
  status: 'draft' | 'promoted' | 'discarded';
  created_at: string;
  decided_at: string | null;
}

export function listCandidates(db: DB, task: string): Candidate[] {
  return db.prepare("SELECT * FROM playbook_candidates WHERE task = ? AND status <> 'discarded' ORDER BY created_at DESC LIMIT 20").all(task) as Candidate[];
}

export function getCandidate(db: DB, id: string): Candidate {
  const c = db.prepare('SELECT * FROM playbook_candidates WHERE id = ?').get(id) as Candidate | undefined;
  if (!c) throw new EvalError('No such candidate.', 'not_found');
  return c;
}

/**
 * A candidate version of a playbook: the whole file text, frontmatter included, checked as a playbook is (the same task,
 * a version above the one in use).
 */
export function addCandidate(db: DB, dir: string, task: string, input: { text: string; note?: string | null }): Candidate {
  checkTask(dir, task);
  if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > EVAL_LIMITS.playbookMax) throw new EvalError(`The playbook must be 1-${EVAL_LIMITS.playbookMax} characters.`);
  if (findSecrets(input.text).length) throw new EvalError('The playbook must not contain a credential.');
  let pb: Playbook;
  try {
    pb = parsePlaybook(input.text, `candidate:${task}`);
  } catch (err) {
    throw new EvalError(`Not a valid playbook: ${err instanceof Error ? err.message.slice(0, 300) : 'unreadable'}`);
  }
  if (pb.task !== task) throw new EvalError(`The frontmatter's task must be ${task}.`);
  // As parsed too: YAML escapes can spell a credential the raw text doesn't show.
  if (findSecrets([pb.title, ...pb.models].join('\n')).length) throw new EvalError('The playbook must not contain a credential.');
  const floor = versionFloor(db, dir, task);
  if (pb.version <= floor) throw new EvalError(`The version must be above ${floor}: the one in use, and every version promoted before (a version names one text only).`);
  const current = currentPlaybook(db, dir, task);
  if (input.text.trim() === current.text.trim()) throw new EvalError('That is the playbook in use; change something first.');
  const note = cleanText(input.note, EVAL_LIMITS.noteMax, 'The note');
  const id = newId('pbc');
  db.prepare("INSERT INTO playbook_candidates (id, task, version, text, note, status, created_at) VALUES (?, ?, ?, ?, ?, 'draft', ?)").run(id, task, pb.version, input.text, note, nowIso());
  return getCandidate(db, id);
}

export function discardCandidate(db: DB, id: string): void {
  db.transaction(() => {
    const c = getCandidate(db, id);
    if (c.status !== 'draft') throw new EvalError('Only a draft candidate can be discarded.', 'conflict');
    for (const r of db.prepare("SELECT id FROM eval_runs WHERE candidate_id = ? AND status = 'running'").all(id) as { id: string }[]) cancelRun(db, r.id);
    db.prepare("UPDATE playbook_candidates SET status = 'discarded', decided_at = ? WHERE id = ?").run(nowIso(), id);
  })();
}

/**
 * The candidate becomes the playbook in use (kept in the database: playbook_overrides) while it is newer than the
 * repository's file. Work queued before carries on under it (a submission under the old version is refused, as after
 * any playbook update, and the worker asks again).
 */
export function promoteCandidate(db: DB, dir: string, id: string): Candidate {
  return db.transaction(() => {
    const c = getCandidate(db, id);
    if (c.status !== 'draft') throw new EvalError('Only a draft candidate can be promoted.', 'conflict');
    const floor = versionFloor(db, dir, c.task);
    if (c.version <= floor) throw new EvalError(`Version ${c.version} is no longer above ${floor} (the one in use, or one promoted before); draft it again from the current playbook.`, 'conflict');
    const now = nowIso();
    db.prepare(
      'INSERT INTO playbook_overrides (task, version, text, sha256, candidate_id, promoted_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (task) DO UPDATE SET version = excluded.version, text = excluded.text, sha256 = excluded.sha256, candidate_id = excluded.candidate_id, promoted_at = excluded.promoted_at',
    ).run(c.task, c.version, c.text, sha256hex(c.text), c.id, now);
    db.prepare("UPDATE playbook_candidates SET status = 'promoted', decided_at = ? WHERE id = ?").run(now, id);
    return getCandidate(db, id);
  })();
}

/**
 * The version a new candidate must be above: the one in use, and every version ever promoted for the task (kept after a
 * revert), so a version number never names two texts: work fetched under one can't be submitted as another.
 */
function versionFloor(db: DB, dir: string, task: string): number {
  const promoted = (db.prepare("SELECT MAX(version) AS v FROM playbook_candidates WHERE task = ? AND status = 'promoted'").get(task) as { v: number | null }).v ?? 0;
  return Math.max(currentPlaybook(db, dir, task).pb.version, promoted);
}

/** Back to the repository's file for a task. */
export function revertPromoted(db: DB, task: string): boolean {
  return db.prepare('DELETE FROM playbook_overrides WHERE task = ?').run(task).changes > 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Runs

export interface RunRow {
  id: string;
  task: string;
  candidate_id: string;
  current_version: number;
  current_sha256: string;
  candidate_version: number;
  status: 'running' | 'done' | 'cancelled';
  created_at: string;
  finished_at: string | null;
}

/**
 * The playbook a run item carries for the worker to follow, with its settings: the models and effort it asks for, and its
 * token budget, which bounds the records handed out with the item as for its own work (work.ts nextWork).
 */
export const carried = (pb: Playbook) => ({ task: pb.task, version: pb.version, title: pb.title, models: pb.models, effort: pb.effort, token_budget: pb.tokenBudget, instructions: pb.instructions });

/**
 * A run: every case of the task, once under the playbook in use and once under the candidate, queued as playbook-eval
 * work (the case's inputs and parameters, and the playbook to follow). One run at a time per task.
 */
export function startRun(db: DB, dir: string, candidateId: string): RunRow {
  return db.transaction(() => {
    const c = getCandidate(db, candidateId);
    checkTask(dir, c.task);
    if (c.status !== 'draft') throw new EvalError('Only a draft candidate can be evaluated.', 'conflict');
    if (db.prepare("SELECT 1 FROM eval_runs WHERE task = ? AND status = 'running'").get(c.task)) throw new EvalError('An evaluation of this playbook is already running; let it finish or cancel it.', 'conflict');
    const cases = listCases(db, c.task);
    if (!cases.length) throw new EvalError('Add cases first: finished work items of this playbook.', 'conflict');
    // A case is compared on the records it was saved with: one changed (or gone) since can't be run as it was.
    const stored = new Map((db.prepare('SELECT id, input_fp FROM eval_cases WHERE task = ?').all(c.task) as { id: string; input_fp: string | null }[]).map((r) => [r.id, r.input_fp]));
    const changed = cases.filter((k) => stored.get(k.id) !== JSON.stringify(inputFingerprints(db, k.input_record_ids)));
    if (changed.length) {
      throw new EvalError(`The records of ${changed.length === 1 ? 'a case' : `${changed.length} cases`} changed since you saved ${changed.length === 1 ? 'it' : 'them'} (${changed.map((k) => k.name).join(', ').slice(0, 300)}): remove ${changed.length === 1 ? 'it' : 'them'} and add newer finished work of this playbook to evaluate on the records as they are now.`, 'conflict');
    }
    const current = currentPlaybook(db, dir, c.task);
    const candidate = parsePlaybook(c.text, `candidate:${c.task}`);
    const id = newId('evr');
    const now = nowIso();
    db.prepare("INSERT INTO eval_runs (id, task, candidate_id, current_version, current_sha256, candidate_version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)").run(
      id,
      c.task,
      c.id,
      current.pb.version,
      current.pb.sha256,
      candidate.version,
      now,
    );
    const out = db.prepare("INSERT INTO eval_outputs (run_id, case_id, variant, work_id, status) VALUES (?, ?, ?, ?, 'pending')");
    for (const k of cases) {
      for (const [variant, pb] of [['current', current.pb], ['candidate', candidate]] as const) {
        const work = createWorkItem(db, EVAL_TASK, k.input_record_ids, false, { ...(k.params ?? {}), eval: { run_id: id, case_id: k.id, variant, playbook: carried(pb) } });
        out.run(id, k.id, variant, work);
      }
    }
    // Only the newest runs are kept, with their outputs.
    db.prepare(`DELETE FROM eval_runs WHERE task = ? AND status <> 'running' AND id NOT IN (SELECT id FROM eval_runs WHERE task = ? ORDER BY created_at DESC LIMIT ${EVAL_LIMITS.runsKept})`).run(c.task, c.task);
    return getRun(db, id);
  })();
}

export function getRun(db: DB, id: string): RunRow {
  const r = db.prepare('SELECT * FROM eval_runs WHERE id = ?').get(id) as RunRow | undefined;
  if (!r) throw new EvalError('No such evaluation.', 'not_found');
  return r;
}

/** A run's outputs brought up to date: one whose work item was withdrawn (its inputs deleted, say) is marked so; done when none is pending. */
function settleRun(db: DB, id: string): void {
  db.prepare("UPDATE eval_outputs SET status = 'withdrawn' WHERE run_id = ? AND status = 'pending' AND work_id IN (SELECT id FROM work_items WHERE status = 'cancelled')").run(id);
  const pending = (db.prepare("SELECT COUNT(*) AS n FROM eval_outputs WHERE run_id = ? AND status = 'pending'").get(id) as { n: number }).n;
  if (!pending) db.prepare("UPDATE eval_runs SET status = 'done', finished_at = COALESCE(finished_at, ?) WHERE id = ? AND status = 'running'").run(nowIso(), id);
}

/**
 * A case of a run whose inputs or context changed or went (work.ts evalInvalid): both its outputs are withdrawn, their
 * pending work cancelled and any verdict on it cleared, so the comparison is never of outputs from different inputs.
 * Returns whether a slot was found.
 */
export function withdrawCase(db: DB, workId: string): boolean {
  const o = db.prepare('SELECT run_id, case_id FROM eval_outputs WHERE work_id = ?').get(workId) as { run_id: string; case_id: string } | undefined;
  if (!o) {
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = ? WHERE id = ? AND status = 'pending'").run(nowIso(), workId);
    return false;
  }
  db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = ? WHERE status = 'pending' AND id IN (SELECT work_id FROM eval_outputs WHERE run_id = ? AND case_id = ?)").run(nowIso(), o.run_id, o.case_id);
  db.prepare("UPDATE eval_outputs SET status = 'withdrawn', output = NULL WHERE run_id = ? AND case_id = ?").run(o.run_id, o.case_id);
  // Their work keeps no copy of the case's parameters (only which evaluation and case they were).
  db.prepare("UPDATE work_items SET params = json_object('eval', json_object('run_id', ?, 'case_id', ?), 'withdrawn', 'case withdrawn') WHERE id IN (SELECT work_id FROM eval_outputs WHERE run_id = ? AND case_id = ?)").run(o.run_id, o.case_id, o.run_id, o.case_id);
  db.prepare('DELETE FROM eval_verdicts WHERE run_id = ? AND case_id = ?').run(o.run_id, o.case_id);
  settleRun(db, o.run_id);
  return true;
}

/** The task an evaluation item evaluates (the playbook it carries). */
export function evaluatedTask(params: Record<string, unknown>): string {
  const e = params.eval as { playbook?: { task?: unknown } } | undefined;
  return typeof e?.playbook?.task === 'string' ? e.playbook.task : '';
}

export function cancelRun(db: DB, id: string): void {
  db.transaction(() => {
    const r = getRun(db, id);
    if (r.status !== 'running') throw new EvalError('This evaluation is not running.', 'conflict');
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'eval_withdrawn', updated_at = ? WHERE status = 'pending' AND id IN (SELECT work_id FROM eval_outputs WHERE run_id = ?)").run(nowIso(), id);
    db.prepare("UPDATE eval_outputs SET status = 'withdrawn' WHERE run_id = ? AND status = 'pending'").run(id);
    db.prepare("UPDATE eval_runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(nowIso(), id);
  })();
}

export function listRuns(db: DB, task: string): (RunRow & { cases: number; done: number; verdicts: { current: number; candidate: number; same: number } })[] {
  for (const r of db.prepare("SELECT id FROM eval_runs WHERE task = ? AND status = 'running'").all(task) as { id: string }[]) settleRun(db, r.id);
  return (db.prepare('SELECT * FROM eval_runs WHERE task = ? ORDER BY created_at DESC LIMIT 20').all(task) as RunRow[]).map((r) => {
    const counts = db.prepare("SELECT COUNT(DISTINCT case_id) AS cases, SUM(status = 'done') AS done FROM eval_outputs WHERE run_id = ?").get(r.id) as { cases: number; done: number | null };
    const v = { current: 0, candidate: 0, same: 0 };
    for (const x of db.prepare('SELECT pick, COUNT(*) AS n FROM eval_verdicts WHERE run_id = ? GROUP BY pick').all(r.id) as { pick: keyof typeof v; n: number }[]) v[x.pick] = x.n;
    return { ...r, cases: counts.cases, done: counts.done ?? 0, verdicts: v };
  });
}

/** A run side by side: per case, both outputs (as submitted) and the owner's verdict. */
export function runView(db: DB, id: string) {
  settleRun(db, id);
  const run = getRun(db, id);
  const outputs = db.prepare('SELECT case_id, variant, status, output, model, submitted_at FROM eval_outputs WHERE run_id = ?').all(id) as {
    case_id: string;
    variant: 'current' | 'candidate';
    status: string;
    output: string | null;
    model: string | null;
    submitted_at: string | null;
  }[];
  const verdicts = new Map((db.prepare('SELECT case_id, pick, note FROM eval_verdicts WHERE run_id = ?').all(id) as { case_id: string; pick: string; note: string | null }[]).map((v) => [v.case_id, v]));
  const names = new Map((db.prepare('SELECT id, name, expectation FROM eval_cases WHERE task = ?').all(run.task) as { id: string; name: string; expectation: string | null }[]).map((c) => [c.id, c]));
  const caseIds = [...new Set(outputs.map((o) => o.case_id))];
  const side = (caseId: string, variant: string) => {
    const o = outputs.find((x) => x.case_id === caseId && x.variant === variant);
    return o ? { status: o.status, output: o.output ? (JSON.parse(o.output) as Record<string, unknown>) : null, model: o.model, submitted_at: o.submitted_at } : null;
  };
  return {
    run,
    candidate: getCandidate(db, run.candidate_id),
    cases: caseIds.map((c) => ({
      case_id: c,
      name: names.get(c)?.name ?? '(case removed)',
      expectation: names.get(c)?.expectation ?? null,
      current: side(c, 'current'),
      candidate: side(c, 'candidate'),
      verdict: verdicts.get(c) ?? null,
    })),
  };
}

export function setVerdict(db: DB, runId: string, caseId: string, pick: 'current' | 'candidate' | 'same' | null, note?: string | null): void {
  getRun(db, runId);
  if (!db.prepare('SELECT 1 FROM eval_outputs WHERE run_id = ? AND case_id = ?').get(runId, caseId)) throw new EvalError('That case is not in this evaluation.', 'not_found');
  // Only both outputs in: a withdrawn case (its records changed or went) has nothing to judge.
  if (pick !== null && db.prepare("SELECT 1 FROM eval_outputs WHERE run_id = ? AND case_id = ? AND status <> 'done'").get(runId, caseId)) throw new EvalError('Both outputs must be in before you judge this case.', 'conflict');
  if (pick === null) {
    db.prepare('DELETE FROM eval_verdicts WHERE run_id = ? AND case_id = ?').run(runId, caseId);
    return;
  }
  const n = cleanText(note, EVAL_LIMITS.noteMax, 'The note');
  db.prepare('INSERT INTO eval_verdicts (run_id, case_id, pick, note, decided_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (run_id, case_id) DO UPDATE SET pick = excluded.pick, note = excluded.note, decided_at = excluded.decided_at').run(
    runId,
    caseId,
    pick,
    n,
    nowIso(),
  );
}

/**
 * A playbook-eval result (work.ts, inside the submission's transaction): kept with its run as the output of that case and
 * variant. Every field the worker sent is kept as it sent it (the evaluated playbook decides what they are); a
 * credential anywhere refuses it. Throws EvalError with what to fix.
 */
export function recordEvalOutput(db: DB, workId: string, output: Record<string, unknown>, meta: { model: string; principal_id: string }): { run_id: string; case_id: string; variant: string } {
  const o = db.prepare('SELECT run_id, case_id, variant, status FROM eval_outputs WHERE work_id = ?').get(workId) as { run_id: string; case_id: string; variant: string; status: string } | undefined;
  if (!o) throw new EvalError('This evaluation item is no longer part of an evaluation.', 'not_found');
  if (o.status !== 'pending') throw new EvalError('This evaluation item was already answered or withdrawn.', 'conflict');
  const json = checkedOutput(output, meta.model);
  db.prepare("UPDATE eval_outputs SET status = 'done', output = ?, model = ?, submitted_by = ?, submitted_at = ? WHERE work_id = ?").run(json, meta.model, meta.principal_id, nowIso(), workId);
  settleRun(db, o.run_id);
  return o;
}

/**
 * An output as an evaluation keeps it (as JSON), once checked: a credential anywhere refuses it, as does one too large.
 * Shared with Model Lab's trials (lab.ts). Throws EvalError with what to fix.
 */
export function checkedOutput(output: Record<string, unknown>, model: string): string {
  const leaves = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(leaves) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...leaves(x)]) : []);
  // Joined, and each text value with each other one, as the task's own validators read fields (a name in one field and
  // its value in another, with other fields between them when flattened: QC361-2). Too many to compare is refused.
  const values = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(values) : v && typeof v === 'object' ? Object.values(v).flatMap(values) : []);
  let found = findSecrets(leaves(output).join('\n'));
  if (!found.length) {
    try {
      // (The model name too: stored and shown with the output, QC362-1.)
      found = findSecretsAcross([model, ...values(output)]);
    } catch (err) {
      if (err instanceof TooManyToCheck) throw new EvalError('The result has too many fields to check for credentials at once; send fewer.');
      throw err;
    }
  }
  if (found.length) throw new EvalError(`The result contains ${found.join(' and ')}. Remove it and submit again.`);
  const json = JSON.stringify(output);
  if (json.length > EVAL_LIMITS.outputMax) throw new EvalError(`The result is too large (at most ${EVAL_LIMITS.outputMax} characters as JSON).`);
  return json;
}

/** What the owner sees per playbook (admin API). */
export function evalOverview(db: DB, dir: string, task: string) {
  checkTask(dir, task);
  const current = currentPlaybook(db, dir, task);
  return {
    task,
    playbook: { version: current.pb.version, title: current.pb.title, source: current.source, file_version: current.file_version, text: current.text },
    cases: listCases(db, task).map((c) => ({ ...c, params: c.params ? Object.keys(c.params) : [] })),
    sources: caseSources(db, task),
    candidates: listCandidates(db, task),
    runs: listRuns(db, task),
  };
}
