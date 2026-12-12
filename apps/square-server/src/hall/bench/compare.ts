import { randomInt } from 'node:crypto';
import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import type { DB } from '../../db.js';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { COUNTED_ENDS, gradeByOwner, type RunRow } from './grades.js';
import { stopComparisonTx, teardown } from './teardown.js';
import { benchAgent, heldOut, ownerWords, snapOf, type TaskRow } from './tasks.js';
import { planRules } from './planab.js';

// A/B comparisons (AC-H30). Two versions of one thing, on the same tasks under the same caps: which agent does
// it ('agent'), or a brief the Square owns put before each task's words ('words'). Plans, contracts and schedules as
// versions come with H3's plans (the version is stored per run, so they are more columns of the same spec).
//  - Equal budget: each task runs once per version (or three times, for a median), queued interleaved A, B, B, A by task,
//    every run admitted by the test budget like any other.
//  - Blind grading: each pair shows its two answers as Left and Right in an order drawn at random and kept; the Hall hides
//    which run is which version (bench, runs, run page) until the owner has graded both sides, or the comparison is done.
//  - The honest result: a winner only when one side passes at least 2 more tasks of 5 (40% of the tasks compared, and at
//    least 2); turns and minutes count as a difference only beyond twice the spread between repeats.
// A comparison applies nothing.

export const COMPARE = { minTasks: 2, maxTasks: 10, defaultTasks: 5, label: 40, brief: 2000, title: 120 } as const;

const Side = z
  .object({
    label: z.string().trim().max(COMPARE.label).optional(),
    entry_id: z.string().min(1).max(40).optional(),
    brief: z.string().trim().max(COMPARE.brief).optional(),
    // H8: a plan version (absent: the Square as it is).
    plan_id: z.string().min(1).max(40).optional(),
    version: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();
const NewComparison = z
  .object({
    title: z.string().trim().min(1).max(COMPARE.title),
    kind: z.enum(['agent', 'words', 'plan']),
    a: Side,
    b: Side,
    task_ids: z.array(z.string().min(1).max(40)).min(COMPARE.minTasks).max(COMPARE.maxTasks),
    repeats: z.union([z.literal(1), z.literal(3)]).default(1),
  })
  .strict();

export interface ComparisonRow {
  id: string;
  title: string;
  kind: 'agent' | 'words' | 'plan';
  a_label: string;
  b_label: string;
  a_spec: string;
  b_spec: string;
  task_ids: string;
  repeats: 1 | 3;
  state: 'open' | 'canceled';
  parent_id: string | null;
  created_by: string;
  created_ms: number;
  canceled_ms: number | null;
}
interface PairRow {
  comparison_id: string;
  task_id: string;
  rep: number;
  a_run: string;
  b_run: string;
  left_side: 'a' | 'b';
}
type Spec = { entry_id?: string; brief?: string; plan_id?: string; version?: number };

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

const vendorOf = (p: Principal) => (p.vendor ?? 'unknown').trim().toLowerCase() || 'unknown';

/** The owner starts a comparison: its runs queued interleaved, its pairs drawn Left and Right (H-12: in history). */
export function createComparison(sq: Square, owner: Principal, raw: unknown, parentId: string | null = null, heldFor?: string): ComparisonRow {
  const c = parse(NewComparison, raw);
  ownerWords(c.title, 'title');
  const ids = [...new Set(c.task_ids)];
  if (ids.length < COMPARE.minTasks) throw new SquareError('INVALID_REQUEST', `Choose at least ${COMPARE.minTasks} different tasks.`);
  const tasks = ids.map((id) => {
    const t = sq.db.prepare('SELECT * FROM hall_tasks WHERE id = ?').get(id) as TaskRow | undefined;
    if (!t || t.state === 'archived') throw new SquareError('NOT_FOUND', 'No such task.');
    heldOut(sq.db).assert(t.id, { experiment: heldFor }); // QC-h7-8: held-out tasks only in their experiment's final score
    if (t.state !== 'ready') throw new SquareError('CONFLICT', `“${t.title}” is a draft: mark it ready first.`);
    return t;
  });
  let a: Spec;
  let b: Spec;
  let aLabel: string;
  let bLabel: string;
  // H8: a plan version's rules inside each run's thread (planab.ts), per side; none for the other kinds.
  const rulesOf: Record<'a' | 'b', string | null> = { a: null, b: null };
  if (c.kind === 'plan') {
    const side = (s: z.infer<typeof Side>, which: 'a' | 'b'): { spec: Spec; label: string } => {
      if (!s.plan_id) return { spec: {}, label: s.label || `${which.toUpperCase()}: your Square as it is` };
      if (s.version === undefined) throw new SquareError('INVALID_REQUEST', `Choose which version of the plan ${which.toUpperCase()} is.`);
      const r = planRules(sq, s.plan_id, s.version);
      rulesOf[which] = JSON.stringify({ plan: r.plan, holds: r.holds, caps: r.caps, rungs: r.rungs, loops: r.loops });
      return { spec: { plan_id: s.plan_id, version: s.version }, label: s.label || `${which.toUpperCase()}: ${r.name}` };
    };
    const sa = side(c.a, 'a');
    const sb = side(c.b, 'b');
    if (JSON.stringify(sa.spec) === JSON.stringify(sb.spec)) throw new SquareError('INVALID_REQUEST', 'The two versions are the same: choose another for one of them.');
    for (const t of tasks) {
      const entry = t.entry_id ? getPrincipal(sq.db, t.entry_id) : null;
      if (!entry || entry.kind !== 'agent' || entry.status !== 'active') throw new SquareError('CONFLICT', `The agent “${t.title}” goes to is switched off or gone.`);
    }
    a = sa.spec;
    b = sb.spec;
    aLabel = sa.label;
    bLabel = sb.label;
  } else if (c.kind === 'agent') {
    if (!c.a.entry_id || !c.b.entry_id) throw new SquareError('INVALID_REQUEST', 'Choose the two agents to compare.');
    if (c.a.entry_id === c.b.entry_id) throw new SquareError('INVALID_REQUEST', 'Choose two different agents.');
    const pa = benchAgent(sq, c.a.entry_id, 'agent for A');
    const pb = benchAgent(sq, c.b.entry_id, 'agent for B');
    for (const t of tasks) {
      const others = JSON.parse(t.others) as string[];
      for (const p of [pa, pb]) if (others.includes(p.id)) throw new SquareError('INVALID_REQUEST', `${p.name} already takes part in “${t.title}”: it can’t also be one of the versions.`);
    }
    a = { entry_id: pa.id };
    b = { entry_id: pb.id };
    aLabel = c.a.label || pa.name;
    bLabel = c.b.label || pb.name;
  } else {
    const ab = c.a.brief ?? '';
    const bb = c.b.brief ?? '';
    ownerWords(ab, 'brief for A');
    ownerWords(bb, 'brief for B');
    if (ab === bb) throw new SquareError('INVALID_REQUEST', 'The two briefs are the same: change one.');
    for (const t of tasks) {
      const entry = t.entry_id ? getPrincipal(sq.db, t.entry_id) : null;
      if (!entry || entry.kind !== 'agent' || entry.status !== 'active') throw new SquareError('CONFLICT', `The agent “${t.title}” goes to is switched off or gone.`);
    }
    a = ab ? { brief: ab } : {};
    b = bb ? { brief: bb } : {};
    aLabel = c.a.label || (ab ? 'A: with brief A' : 'A: as it is');
    bLabel = c.b.label || (bb ? 'B: with brief B' : 'B: as it is');
  }
  ownerWords(aLabel, 'label for A');
  ownerWords(bLabel, 'label for B');
  if (aLabel === bLabel) bLabel = `${bLabel} (B)`;
  const id = newId('hallComparison');
  const now = sq.now();
  sq.db
    .transaction(() => {
      // Again under the write lock (QC-b2-4): an experiment that reserved one of these tasks meanwhile wins.
      const held = heldOut(sq.db);
      for (const t of tasks) held.assert(t.id, { experiment: heldFor });
      sq.log({ type: 'hall.comparison_queued', actor: owner.id, chain: [owner.id], subject: id, payload: { comparison: id, kind: c.kind, tasks: ids.length, repeats: c.repeats } });
      sq.db
        .prepare("INSERT INTO hall_comparisons (id, title, kind, a_label, b_label, a_spec, b_spec, task_ids, repeats, state, parent_id, created_by, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)")
        .run(id, c.title, c.kind, aLabel, bLabel, JSON.stringify(a), JSON.stringify(b), JSON.stringify(ids), c.repeats, parentId, owner.id, now);
      const insRun = sq.db.prepare("INSERT INTO hall_runs (id, task_id, version, comparison_id, state, entry_id, vendor, brief, task_json, queued_ms, queued_by, plan_rules) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)");
      const insPair = sq.db.prepare('INSERT INTO hall_ab_pairs (comparison_id, task_id, rep, a_run, b_run, left_side) VALUES (?, ?, ?, ?, ?, ?)');
      let seq = 0;
      tasks.forEach((t, i) => {
        for (let rep = 0; rep < c.repeats; rep++) {
          const made: Record<'a' | 'b', string> = { a: newId('hallRun'), b: newId('hallRun') };
          // A, B for one task; B, A for the next: neither version always goes first (time of night, a warm agent).
          const order: ('a' | 'b')[] = (i + rep) % 2 === 0 ? ['a', 'b'] : ['b', 'a'];
          for (const side of order) {
            const spec = side === 'a' ? a : b;
            const entry = getPrincipal(sq.db, spec.entry_id ?? t.entry_id!)!;
            insRun.run(made[side], t.id, side.toUpperCase(), id, entry.id, vendorOf(entry), spec.brief ?? null, snapOf(t), now + seq++, owner.id, rulesOf[side]);
          }
          insPair.run(id, t.id, rep, made.a, made.b, randomInt(2) === 0 ? 'a' : 'b');
        }
      });
    })
    .immediate();
  return sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(id) as ComparisonRow;
}

/** Stopped: its queued runs are cancelled; runs already going finish. */
export function cancelComparison(sq: Square, owner: Principal, id: string): { canceled: true } {
  const c = sq.db.prepare("SELECT id FROM hall_comparisons WHERE id = ? AND state = 'open'").get(id);
  if (!c) throw new SquareError('NOT_FOUND', 'No such comparison going.');
  // The one teardown, T.comparison (QC-h7-5): its queued runs cancelled, its running runs ended and withdrawn, its judgings
  // ended, all in one restrictive transaction, logged after (QC-h5-1, AC-28).
  teardown(sq, () => stopComparisonTx(sq, owner, id));
  sq.logAfterRestrictive({ type: 'hall.comparison_canceled', actor: owner.id, chain: [owner.id], subject: id, payload: { comparison: id } });
  return { canceled: true };
}

/** The same comparison again, as a median of 3 (offered when the result was "no clear difference"). */
export function rerunComparison(sq: Square, owner: Principal, id: string): ComparisonRow {
  const c = sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(id) as ComparisonRow | undefined;
  if (!c) throw new SquareError('NOT_FOUND', 'No such comparison.');
  const a = JSON.parse(c.a_spec) as Spec;
  const b = JSON.parse(c.b_spec) as Spec;
  return createComparison(
    sq,
    owner,
    { title: `${c.title} (median of 3)`.slice(0, COMPARE.title), kind: c.kind, a: { label: c.a_label, ...a }, b: { label: c.b_label, ...b }, task_ids: JSON.parse(c.task_ids) as string[], repeats: 3 },
    c.id,
  );
}

// Blindness and the result

const counted = (r: RunRow) => r.state === 'ended' && COUNTED_ENDS.includes(r.end_reason as (typeof COUNTED_ENDS)[number]);
const ownerGraded = (db: DB, runId: string) => !!db.prepare("SELECT 1 FROM hall_grades WHERE run_id = ? AND grader = 'owner' AND superseded_ms IS NULL").get(runId);

export type ComparisonState = 'queued' | 'running' | 'grading' | 'done' | 'canceled';

/** Where a comparison stands: done once every run has ended and every one that counts has a verdict. */
export function comparisonState(db: DB, c: Pick<ComparisonRow, 'id' | 'state'>): ComparisonState {
  const runs = db.prepare('SELECT * FROM hall_runs WHERE comparison_id = ?').all(c.id) as RunRow[];
  if (runs.some((r) => r.state === 'running')) return 'running';
  if (runs.some((r) => r.state === 'queued')) return runs.some((r) => r.state !== 'queued') ? 'running' : c.state === 'canceled' ? 'canceled' : 'queued';
  if (c.state === 'canceled' && !runs.some(counted)) return 'canceled';
  return runs.some((r) => counted(r) && r.verdict === null) ? 'grading' : 'done';
}

/** Whether a pair's versions may be shown: both sides graded by the owner, or the comparison done. */
export function pairRevealed(db: DB, p: PairRow, done: boolean): boolean {
  return done || (ownerGraded(db, p.a_run) && ownerGraded(db, p.b_run));
}

/** The runs whose version the Hall still hides (in comparisons not done, in pairs the owner hasn't graded both sides of). */
export function blindRuns(db: DB): Set<string> {
  const out = new Set<string>();
  const open = db.prepare('SELECT DISTINCT c.id, c.state FROM hall_comparisons c JOIN hall_runs r ON r.comparison_id = c.id').all() as { id: string; state: 'open' | 'canceled' }[];
  for (const c of open) {
    const done = comparisonState(db, c) === 'done';
    if (done) continue;
    for (const p of db.prepare('SELECT * FROM hall_ab_pairs WHERE comparison_id = ?').all(c.id) as PairRow[]) {
      if (!pairRevealed(db, p, false)) {
        out.add(p.a_run);
        out.add(p.b_run);
      }
    }
  }
  return out;
}

export function isBlind(db: DB, runId: string): boolean {
  const p = db.prepare('SELECT p.*, c.state FROM hall_ab_pairs p JOIN hall_comparisons c ON c.id = p.comparison_id WHERE p.a_run = ? OR p.b_run = ?').get(runId, runId) as (PairRow & { state: 'open' | 'canceled' }) | undefined;
  if (!p) return false;
  return !pairRevealed(db, p, comparisonState(db, { id: p.comparison_id, state: p.state }) === 'done');
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const minutesOf = (r: RunRow) => (r.started_ms !== null && r.ended_ms !== null ? (r.ended_ms - r.started_ms) / 60_000 : null);

export interface Measure {
  a: number | null;
  b: number | null;
  /** Median spread between a task's repeats on one side (null with one run each). */
  spread: number | null;
  /** Lower is better for both measures; null: not judged. */
  better: 'a' | 'b' | 'none' | null;
}

export interface ComparisonResult {
  state: ComparisonState;
  tasks: number;
  complete: number;
  left_out: number;
  /** Tasks left out of this view because an experiment holds them out until its final score (QC-b2-6). */
  held_out: number;
  passes: { a: number; b: number };
  needed: number;
  verdict: 'a' | 'b' | 'no_clear_difference' | null;
  turns: Measure;
  minutes: Measure;
}

/**
 * The result as it stands, by the honest rule. A view passes `hide` (the held-out check, QC-b2-6): a task an
 * experiment holds out until its final score is left out of every count, and only how many were is said.
 */
export function comparisonResult(db: DB, c: ComparisonRow, opts: { hide?: (taskId: string) => boolean } = {}): ComparisonResult {
  const state = comparisonState(db, c);
  const runs = new Map((db.prepare('SELECT * FROM hall_runs WHERE comparison_id = ?').all(c.id) as RunRow[]).map((r) => [r.id, r]));
  const pairs = db.prepare('SELECT * FROM hall_ab_pairs WHERE comparison_id = ? ORDER BY task_id, rep').all(c.id) as PairRow[];
  const byTask = new Map<string, PairRow[]>();
  let heldBack = 0;
  for (const p of pairs) {
    if (opts.hide?.(p.task_id)) {
      if (p.rep === 0) heldBack++;
      continue;
    }
    byTask.set(p.task_id, [...(byTask.get(p.task_id) ?? []), p]);
  }
  let complete = 0;
  const passes = { a: 0, b: 0 };
  const turns: Record<'a' | 'b', number[]> = { a: [], b: [] };
  const mins: Record<'a' | 'b', number[]> = { a: [], b: [] };
  const spreadT: number[] = [];
  const spreadM: number[] = [];
  const settledState = state === 'done' || state === 'canceled';
  for (const ps of byTask.values()) {
    // Matched pairs only (QC-h5-8): a pair counts when both its runs counted and have a verdict; a side without its
    // counterpart is left out with it. While the comparison isn't done, only pairs already shown count (QC-h5-7), so a
    // total never tells which blind side is which.
    const whole = ps.filter((p) => {
      const ra = runs.get(p.a_run);
      const rb = runs.get(p.b_run);
      return !!ra && !!rb && counted(ra) && counted(rb) && ra.verdict !== null && rb.verdict !== null && (settledState || pairRevealed(db, p, false));
    });
    // Every repeat is needed: a median of three is three matched pairs, never one survivor.
    if (whole.length < c.repeats || whole.length === 0) continue;
    const ga = whole.map((p) => runs.get(p.a_run)!);
    const gb = whole.map((p) => runs.get(p.b_run)!);
    complete++;
    // Median of the repeats: a side passes a task when most of its graded runs passed.
    for (const [side, g] of [['a', ga], ['b', gb]] as const) {
      if (g.filter((r) => r.verdict === 'pass').length * 2 > g.length) passes[side]++;
      for (const r of g) {
        turns[side].push(r.turns);
        const m = minutesOf(r);
        if (m !== null) mins[side].push(m);
      }
      if (g.length > 1) {
        spreadT.push(Math.max(...g.map((r) => r.turns)) - Math.min(...g.map((r) => r.turns)));
        const ms = g.map(minutesOf).filter((x): x is number => x !== null);
        if (ms.length > 1) spreadM.push(Math.max(...ms) - Math.min(...ms));
      }
    }
  }
  const needed = Math.max(2, Math.ceil(complete * 0.4));
  const diff = passes.a - passes.b;
  const settled = settledState;
  const verdict = !settled || complete === 0 ? null : Math.abs(diff) >= needed ? (diff > 0 ? 'a' : 'b') : 'no_clear_difference';
  const measure = (xs: Record<'a' | 'b', number[]>, spreads: number[]): Measure => {
    const ma = median(xs.a);
    const mb = median(xs.b);
    const spread = median(spreads);
    const better = ma === null || mb === null || spread === null ? null : Math.abs(ma - mb) > 2 * spread ? (ma < mb ? 'a' : 'b') : 'none';
    return { a: ma, b: mb, spread, better };
  };
  return {
    state,
    tasks: byTask.size,
    complete,
    left_out: settled ? byTask.size - complete : 0,
    held_out: heldBack,
    passes,
    needed,
    verdict,
    turns: measure(turns, spreadT),
    minutes: measure(mins, spreadM),
  };
}

/** A judge never grades a comparison of agents it is one of. */
export function judgeConflicts(db: DB, run: Pick<RunRow, 'comparison_id'>, judgeId: string): boolean {
  if (!run.comparison_id) return false;
  const c = db.prepare('SELECT kind, a_spec, b_spec FROM hall_comparisons WHERE id = ?').get(run.comparison_id) as { kind: string; a_spec: string; b_spec: string } | undefined;
  if (!c || c.kind !== 'agent') return false;
  return [c.a_spec, c.b_spec].some((s) => (JSON.parse(s) as Spec).entry_id === judgeId);
}

const GradePair = z
  .object({ task_id: z.string().min(1).max(40), rep: z.number().int().min(0).max(2), side: z.enum(['left', 'right']), verdict: z.enum(['pass', 'fail']), note: z.string().trim().max(1000).default('') })
  .strict();

/** The owner grades one side of a pair by where it shows (Left or Right): no run id needed while it is blind (QC-h5-6). */
export function gradePair(sq: Square, owner: Principal, id: string, raw: unknown): { verdict: 'pass' | 'fail' | null } {
  const g = parse(GradePair, raw);
  const p = sq.db.prepare('SELECT * FROM hall_ab_pairs WHERE comparison_id = ? AND task_id = ? AND rep = ?').get(id, g.task_id, g.rep) as PairRow | undefined;
  if (!p) throw new SquareError('NOT_FOUND', 'No such pair.');
  const which = g.side === 'left' ? p.left_side : p.left_side === 'a' ? 'b' : 'a';
  return gradeByOwner(sq, owner, which === 'a' ? p.a_run : p.b_run, { verdict: g.verdict, note: g.note });
}
