import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import type { DB } from '../../db.js';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { checkWords, evaluate, type Check } from './checks.js';
import { heldOut, LIMITS, ownerWords, runTask, Skill } from './tasks.js';
import { blindRuns } from './compare.js';
import { cursorOf, pageCursor } from './cursor.js';

// Grades and the failure list. A run's verdict as it stands: the owner's own over the state
// checks', the checks' over the judge's; a run cut off or declined with none of them fails. A failed run lands on the
// failure list (once); a verdict that turns to pass takes it off again. The owner names a failure's category in their
// own words. Real threads can be marked "this went wrong" (onto the list) or "this went well".

export interface RunRow {
  id: string;
  task_id: string;
  version: string;
  comparison_id: string | null;
  state: 'queued' | 'running' | 'ended' | 'canceled';
  entry_id: string;
  vendor: string;
  thread_id: string | null;
  ask_message_id: string | null;
  request_id: string | null;
  budget_entry_id: string | null;
  queued_ms: number;
  started_ms: number | null;
  ended_ms: number | null;
  turns: number;
  end_reason: string | null;
  verdict: 'pass' | 'fail' | null;
  /** H5: the brief the run's version puts before the task's words. */
  brief: string | null;
  /** H8: the plan version's rules for its thread (a 'plan' comparison's run), JSON; null otherwise. */
  plan_rules?: string | null;
  /** The task as queued (QC-h4-10). */
  task_json: string | null;
  queued_by: string;
}

/** End reasons that count as a try (a run that never started or wasn't picked up isn't one). */
export const COUNTED_ENDS = ['answered', 'declined', 'not_answered', 'cut_off_turns', 'cut_off_time'] as const;

export function membersOf(db: DB, threadId: string | null): Set<string> {
  if (!threadId) return new Set();
  return new Set((db.prepare('SELECT principal_id FROM hall_bench_members WHERE thread_id = ?').all(threadId) as { principal_id: string }[]).map((m) => m.principal_id));
}

/** The state checks of a run's task, graded once when the run ends. */
export function gradeChecks(sq: Square, run: RunRow): void {
  // The checks as they were when the run was queued (QC-h4-10).
  const checks: Check[] = runTask(sq, run)?.checks ?? [];
  const members = membersOf(sq.db, run.thread_id);
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'a removed agent';
  const ins = sq.db.prepare("INSERT INTO hall_grades (id, run_id, grader, grader_id, verdict, note, category, created_ms) VALUES (?, ?, 'check', NULL, ?, ?, NULL, ?)");
  for (const c of checks) ins.run(newId('hallGrade'), run.id, evaluate(sq.db, run, members, c) ? 'pass' : 'fail', checkWords(c, name), sq.now());
}

/** The run's verdict now, written back, and the failure list kept in step. */
export function settleVerdict(sq: Square, runId: string): 'pass' | 'fail' | null {
  const run = sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(runId) as RunRow | undefined;
  if (!run || run.state !== 'ended' || !COUNTED_ENDS.includes(run.end_reason as (typeof COUNTED_ENDS)[number])) return null;
  const latest = (grader: string) => sq.db.prepare('SELECT verdict, category, note FROM hall_grades WHERE run_id = ? AND grader = ? AND superseded_ms IS NULL ORDER BY created_ms DESC, rowid DESC LIMIT 1').get(runId, grader) as { verdict: 'pass' | 'fail'; category: string | null; note: string } | undefined;
  const owner = latest('owner');
  const checks = sq.db.prepare("SELECT verdict FROM hall_grades WHERE run_id = ? AND grader = 'check'").all(runId) as { verdict: string }[];
  const judge = latest('judge');
  const verdict: 'pass' | 'fail' | null = owner
    ? owner.verdict
    : checks.length
      ? checks.every((c) => c.verdict === 'pass')
        ? 'pass'
        : 'fail'
      : judge
        ? judge.verdict
        : run.end_reason === 'answered'
          ? null
          : 'fail';
  sq.db.prepare('UPDATE hall_runs SET verdict = ? WHERE id = ?').run(verdict, runId);
  if (verdict === 'fail') {
    sq.db
      .prepare('INSERT INTO hall_failures (id, run_id, mark_id, thread_id, agent_id, to_id, category, note, created_ms) VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, ?) ON CONFLICT(run_id) WHERE run_id IS NOT NULL DO UPDATE SET removed_ms = NULL')
      .run(newId('hallFailure'), runId, run.thread_id, run.entry_id, '', sq.now());
    if (owner?.category) sq.db.prepare('UPDATE hall_failures SET category = ? WHERE run_id = ?').run(owner.category, runId);
  } else {
    sq.db.prepare('UPDATE hall_failures SET removed_ms = ? WHERE run_id = ? AND removed_ms IS NULL').run(sq.now(), runId);
  }
  return verdict;
}

const Grade = z
  .object({
    verdict: z.enum(['pass', 'fail']),
    note: z.string().trim().max(LIMITS.note).default(''),
    category: z.string().trim().max(LIMITS.category).nullable().default(null),
  })
  .strict();

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

/** The owner's verdict on a run: pass or fail with a note; a failure's category in their own words. */
export function gradeByOwner(sq: Square, owner: Principal, runId: string, raw: unknown): { verdict: 'pass' | 'fail' | null } {
  const g = parse(Grade, raw);
  ownerWords(g.note, 'note');
  if (g.category) ownerWords(g.category, 'category');
  const run = sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(runId) as RunRow | undefined;
  if (!run) throw new SquareError('NOT_FOUND', 'No such run.');
  heldOut(sq.db).assert(run.task_id, { comparison: run.comparison_id }); // QC-b2-6: a held-out task's result waits for its final score
  if (run.state !== 'ended' || !COUNTED_ENDS.includes(run.end_reason as (typeof COUNTED_ENDS)[number])) throw new SquareError('CONFLICT', 'Only a run that finished, or was cut off, can be graded.');
  const now = sq.now();
  return sq.db
    .transaction(() => {
      sq.log({ type: 'hall.run_graded', actor: owner.id, chain: [owner.id], subject: runId, payload: { run: runId, verdict: g.verdict } });
      sq.db.prepare("UPDATE hall_grades SET superseded_ms = ? WHERE run_id = ? AND grader = 'owner' AND superseded_ms IS NULL").run(now, runId);
      sq.db
        .prepare("INSERT INTO hall_grades (id, run_id, grader, grader_id, verdict, note, category, created_ms) VALUES (?, ?, 'owner', ?, ?, ?, ?, ?)")
        .run(newId('hallGrade'), runId, owner.id, g.verdict, g.note, g.category || null, now);
      return { verdict: settleVerdict(sq, runId) };
    })
    .immediate();
}

// The failure list

const Mark = z
  .object({
    agent_id: z.string().min(1).max(40),
    to_id: z.string().min(1).max(40).nullable().default(null),
    went: z.enum(['well', 'wrong']),
    skill: Skill.nullable().default(null),
    category: z.string().trim().max(LIMITS.category).nullable().default(null),
    note: z.string().trim().max(LIMITS.note).default(''),
  })
  .strict();

/** The owner marks a real conversation: it went well, or it went wrong (onto the failure list), for an agent or a pair. */
export function markThread(sq: Square, owner: Principal, threadId: string, raw: unknown): { mark_id: string; failure_id: string | null } {
  const m = parse(Mark, raw);
  ownerWords(m.note, 'note');
  if (m.category) ownerWords(m.category, 'category');
  if (!sq.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(threadId)) throw new SquareError('NOT_FOUND', 'No such conversation.');
  const inThread = (id: string) => !!sq.db.prepare('SELECT 1 FROM thread_participants WHERE thread_id = ? AND principal_id = ?').get(threadId, id);
  const agent = getPrincipal(sq.db, m.agent_id);
  if (!agent || agent.kind !== 'agent' || !inThread(agent.id)) throw new SquareError('INVALID_REQUEST', 'Name one of your agents in this conversation.');
  if (m.to_id && (m.to_id === m.agent_id || !inThread(m.to_id))) throw new SquareError('INVALID_REQUEST', 'Name the other side of the pair from this conversation.');
  const now = sq.now();
  const markId = newId('hallThreadMark');
  const failureId = m.went === 'wrong' ? newId('hallFailure') : null;
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.thread_marked', actor: owner.id, chain: [owner.id], subject: threadId, payload: { thread: threadId, agent: m.agent_id, went: m.went } });
      // The note is kept with every mark, went well or wrong (QC-h4-16).
      sq.db.prepare('INSERT INTO hall_thread_marks (id, thread_id, agent_id, went, note, skill, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)').run(markId, threadId, m.agent_id, m.went, m.note, m.skill || null, now);
      if (failureId)
        sq.db
          .prepare('INSERT INTO hall_failures (id, run_id, mark_id, thread_id, agent_id, to_id, category, note, created_ms) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)')
          .run(failureId, markId, threadId, m.agent_id, m.to_id, m.category || null, m.note, now);
    })
    .immediate();
  return { mark_id: markId, failure_id: failureId };
}

const FailureEdit = z.object({ category: z.string().trim().max(LIMITS.category).nullable().optional(), note: z.string().trim().max(LIMITS.note).optional() }).strict();

export function editFailure(sq: Square, owner: Principal, id: string, raw: unknown): { ok: true } {
  const e = parse(FailureEdit, raw);
  if (e.note !== undefined) ownerWords(e.note, 'note');
  if (e.category) ownerWords(e.category, 'category');
  const f = sq.db.prepare('SELECT id FROM hall_failures WHERE id = ? AND removed_ms IS NULL').get(id);
  if (!f) throw new SquareError('NOT_FOUND', 'No such failure.');
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.failure_changed', actor: owner.id, chain: [owner.id], subject: id, payload: { failure: id } });
      if (e.category !== undefined) sq.db.prepare('UPDATE hall_failures SET category = ? WHERE id = ?').run(e.category || null, id);
      if (e.note !== undefined) sq.db.prepare('UPDATE hall_failures SET note = ? WHERE id = ?').run(e.note, id);
    })
    .immediate();
  return { ok: true };
}

/** Off the list (kept, marked removed); a mark it came from is taken back with it. */
export function removeFailure(sq: Square, owner: Principal, id: string): { removed: true } {
  const f = sq.db.prepare('SELECT mark_id FROM hall_failures WHERE id = ? AND removed_ms IS NULL').get(id) as { mark_id: string | null } | undefined;
  if (!f) throw new SquareError('NOT_FOUND', 'No such failure.');
  const now = sq.now();
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.failure_removed', actor: owner.id, chain: [owner.id], subject: id, payload: { failure: id } });
      sq.db.prepare('UPDATE hall_failures SET removed_ms = ? WHERE id = ?').run(now, id);
      if (f.mark_id) sq.db.prepare('UPDATE hall_thread_marks SET removed_ms = ? WHERE id = ? AND removed_ms IS NULL').run(now, f.mark_id);
    })
    .immediate();
  return { removed: true };
}

export const UNNAMED = 'Not named yet';

/** The failure list, newest first, and its heat map: where failures began (an agent or a pair) against category. */
export function failureList(sq: Square, opts: { limit?: number; before?: string } = {}) {
  const at = pageCursor(opts.before); // QC-ab4-20: by time and id
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const name = (id: string | null) => (id ? (getPrincipal(sq.db, id)?.name ?? 'a removed agent') : null);
  // H5: a failed run of a comparison still graded blind would name its version's agent: it joins the list once shown. It is
  // left out in the query itself (QC-h5-13), so a page is never emptied by the filter and its cursor is always a shown row.
  const blind = blindRuns(sq.db);
  const blindIds = [...blind];
  const heldTasks = heldOut(sq.db).ids; // QC-h7-8: failures of held-out tasks wait for the final score
  const notBlind = (blindIds.length ? `AND (f.run_id IS NULL OR f.run_id NOT IN (${blindIds.map(() => '?').join(',')}))` : '') + (heldTasks.length ? ` AND (r.task_id IS NULL OR r.task_id NOT IN (${heldTasks.map(() => '?').join(',')}))` : '');
  const rows = sq.db
    .prepare(
      `SELECT f.*, r.task_id, t.title AS task_title, th.title AS thread_title FROM hall_failures f
       LEFT JOIN hall_runs r ON r.id = f.run_id LEFT JOIN hall_tasks t ON t.id = r.task_id LEFT JOIN threads th ON th.id = f.thread_id
       WHERE f.removed_ms IS NULL AND (f.created_ms < ? OR (f.created_ms = ? AND f.id < ?)) ${notBlind} ORDER BY f.created_ms DESC, f.id DESC LIMIT ?`,
    )
    .all(at.ms, at.ms, at.id, ...blindIds, ...heldTasks, limit + 1) as (Record<string, unknown> & { id: string; run_id: string | null; thread_id: string | null; agent_id: string; to_id: string | null; category: string | null; note: string; created_ms: number; task_title: string | null; thread_title: string | null })[];
  const page = rows.slice(0, limit);
  const heldSet = new Set(heldTasks);
  const all = (sq.db.prepare('SELECT f.run_id, f.agent_id, f.to_id, f.category, r.task_id FROM hall_failures f LEFT JOIN hall_runs r ON r.id = f.run_id WHERE f.removed_ms IS NULL').all() as { run_id: string | null; agent_id: string; to_id: string | null; category: string | null; task_id: string | null }[]).filter((f) => !f.run_id || (!blind.has(f.run_id) && !heldSet.has(f.task_id ?? '')));
  const origins = new Map<string, { key: string; agent: string; to: string | null; label: string; total: number }>();
  const cats = new Map<string, number>();
  const cells = new Map<string, number>();
  for (const f of all) {
    const key = f.to_id ? `${f.agent_id}>${f.to_id}` : f.agent_id;
    const cat = f.category?.trim() || UNNAMED;
    const o = origins.get(key) ?? { key, agent: f.agent_id, to: f.to_id, label: f.to_id ? `${name(f.agent_id)} → ${name(f.to_id)}` : name(f.agent_id)!, total: 0 };
    o.total++;
    origins.set(key, o);
    cats.set(cat, (cats.get(cat) ?? 0) + 1);
    cells.set(`${key}\u0000${cat}`, (cells.get(`${key}\u0000${cat}`) ?? 0) + 1);
  }
  const categories = [...cats.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c, n]) => ({ category: c, total: n }));
  return {
    failures: page.map((f) => ({
      id: f.id,
      at: new Date(f.created_ms).toISOString(),
      from: f.run_id ? 'run' : 'thread',
      run_id: f.run_id,
      thread_id: f.thread_id,
      what: f.task_title ?? f.thread_title ?? 'A conversation',
      agent: { id: f.agent_id, name: name(f.agent_id) },
      to: f.to_id ? { id: f.to_id, name: name(f.to_id) } : null,
      category: f.category,
      note: f.note,
    })),
    next: rows.length > limit ? cursorOf(page[page.length - 1]!.created_ms, page[page.length - 1]!.id) : null,
    heat: {
      categories,
      origins: [...origins.values()]
        .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))
        .map((o) => ({ key: o.key, label: o.label, edge: !!o.to, total: o.total, counts: categories.map((c) => cells.get(`${o.key}\u0000${c.category}`) ?? 0) })),
      total: all.length,
    },
  };
}
