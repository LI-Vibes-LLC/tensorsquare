import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { findSecrets, redactSecrets } from '@tensorsquare/policy';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { Checks, checkWords, type Check } from './checks.js';

// The bench's tasks: the owner's own words for a job, where it enters (an agent), who else may take part, the
// TensorBank records it names, what a good result looks like, its state checks, a skill tag for "good at", and whether it
// is held out (experiments, H7). "Add to bench" (AC-H22) makes a draft from a conversation, a hand-off or a work item.
// Every stored word is screened (H-5): what the owner types is refused if it looks like a credential; what a draft copies
// from a message is redacted.

export const LIMITS = { title: 120, instruction: 8000, good: 2000, note: 1000, category: 60, skill: 40, others: 4, records: 10 } as const;
export const RUN_CAPS = { turns: 15, minutes: 20 } as const;

export interface TaskRow {
  id: string;
  set_id: string;
  title: string;
  instruction: string;
  entry_id: string | null;
  others: string;
  records: string;
  good_result: string;
  checks: string;
  skill: string | null;
  held_out: number;
  state: 'draft' | 'ready' | 'archived';
  source_kind: 'owner' | 'thread' | 'handoff' | 'work';
  source_id: string | null;
  created_at: string;
  updated_at: string;
}

/** Owner-typed words: refused if they look like a credential (it would be stored and sent to agents). */
export function ownerWords(s: string, what: string): string {
  if (findSecrets(s).length) throw new SquareError('INVALID_REQUEST', `The ${what} looks like it contains a password, key or token. Take it out first.`);
  return s;
}
/** Copied or agent-supplied words: anything shaped like a credential is removed. */
export const screened = (s: string): string => (findSecrets(s).length ? redactSecrets(s).body : s);

/** A skill tag: short, lower case, letters, digits, spaces and dashes. */
export const Skill = z
  .string()
  .trim()
  .max(LIMITS.skill)
  .regex(/^[\p{L}\p{N} _-]*$/u, 'letters, digits, spaces and dashes')
  // Screened before it is normalized, stored or logged anywhere (QC-h4-12): a skill tag is never a credential.
  .refine((s) => findSecrets(s).length === 0, 'that looks like a password, key or token')
  .transform((s) => s.toLowerCase().replace(/\s+/g, ' '));

/** The default task set, made the first time the bench is opened. */
export function defaultSet(sq: Square): { id: string; name: string; judge_id: string | null } {
  const have = sq.db.prepare('SELECT id, name, judge_id FROM hall_task_sets ORDER BY created_at, id LIMIT 1').get() as { id: string; name: string; judge_id: string | null } | undefined;
  if (have) return have;
  const iso = new Date(sq.now()).toISOString();
  const id = newId('hallSet');
  sq.db.prepare('INSERT INTO hall_task_sets (id, name, judge_id, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)').run(id, 'Your bench', iso, iso);
  return { id, name: 'Your bench', judge_id: null };
}

/** An agent that may take part in a run or judge one: one of the owner's own agents, active; never a guest or a Road. */
export function benchAgent(sq: Square, id: string, what: string): Principal {
  const p = getPrincipal(sq.db, id);
  if (!p || p.kind !== 'agent' || p.status !== 'active') throw new SquareError('INVALID_REQUEST', `The ${what} must be one of your own agents, switched on (never a guest or another Square’s agent).`);
  return p;
}

const TaskBody = z
  .object({
    title: z.string().trim().min(1).max(LIMITS.title),
    instruction: z.string().trim().min(1).max(LIMITS.instruction),
    entry_id: z.string().max(40).nullable(),
    others: z.array(z.string().max(40)).max(LIMITS.others).default([]),
    records: z
      .array(z.string().regex(/^rec_[0-9a-z]{26}$/, 'a TensorBank record id (rec_…)'))
      .max(LIMITS.records)
      .default([]),
    good_result: z.string().trim().max(LIMITS.good).default(''),
    checks: Checks.default([]),
    skill: Skill.nullable().default(null),
    held_out: z.boolean().default(false),
    state: z.enum(['draft', 'ready']).default('draft'),
  })
  .strict();
export type TaskInput = z.input<typeof TaskBody>;

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

function validTask(sq: Square, t: z.output<typeof TaskBody>): void {
  ownerWords(t.title, 'title');
  ownerWords(t.instruction, 'instruction');
  ownerWords(t.good_result, 'good result');
  if (t.entry_id) benchAgent(sq, t.entry_id, 'agent the task goes to');
  const others = new Set(t.others);
  if (t.entry_id && others.has(t.entry_id)) throw new SquareError('INVALID_REQUEST', 'The agent the task goes to is already in the run.');
  for (const o of others) benchAgent(sq, o, 'agent taking part');
  for (const c of t.checks) if (c.kind === 'handoff_returned') benchAgent(sq, c.agent_id, 'agent the hand-off goes to');
  if (t.state === 'ready' && !t.entry_id) throw new SquareError('INVALID_REQUEST', 'Choose the agent the task goes to before marking it ready.');
}

export function createTask(sq: Square, owner: Principal, raw: unknown): TaskRow {
  const t = parse(TaskBody, raw);
  validTask(sq, t);
  const set = defaultSet(sq);
  const id = newId('hallTask');
  const iso = new Date(sq.now()).toISOString();
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.task_saved', actor: owner.id, chain: [owner.id], subject: id, payload: { task: id, state: t.state, created: true } });
      sq.db
        .prepare('INSERT INTO hall_tasks (id, set_id, title, instruction, entry_id, others, records, good_result, checks, skill, held_out, state, source_kind, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)')
        .run(id, set.id, t.title, t.instruction, t.entry_id, JSON.stringify([...new Set(t.others)]), JSON.stringify([...new Set(t.records)]), t.good_result, JSON.stringify(t.checks), t.skill || null, t.held_out ? 1 : 0, t.state, 'owner', iso, iso);
    })
    .immediate();
  return getTaskRow(sq, id)!;
}

export function updateTask(sq: Square, owner: Principal, id: string, raw: unknown): TaskRow {
  const cur = getTaskRow(sq, id);
  if (!cur || cur.state === 'archived') throw new SquareError('NOT_FOUND', 'No such task.');
  const t = parse(TaskBody, raw);
  validTask(sq, t);
  const iso = new Date(sq.now()).toISOString();
  // Runs already queued keep the task as it was when they were queued (QC-h4-10). Moving it back to drafts takes it off
  // the bench: its queued runs are cancelled.
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.task_saved', actor: owner.id, chain: [owner.id], subject: id, payload: { task: id, state: t.state, created: false } });
      sq.db
        .prepare("UPDATE hall_tasks SET title = ?, instruction = ?, entry_id = ?, others = ?, records = ?, good_result = ?, checks = ?, skill = ?, held_out = ?, state = ?, updated_at = ? WHERE id = ? AND state != 'archived'")
        .run(t.title, t.instruction, t.entry_id, JSON.stringify([...new Set(t.others)]), JSON.stringify([...new Set(t.records)]), t.good_result, JSON.stringify(t.checks), t.skill || null, t.held_out ? 1 : 0, t.state, iso, id);
      if (t.state === 'draft') sq.db.prepare("UPDATE hall_runs SET state = 'canceled', end_reason = 'canceled', ended_ms = ? WHERE task_id = ? AND state = 'queued'").run(sq.now(), id);
    })
    .immediate();
  return getTaskRow(sq, id)!;
}

/** Archived: off the bench, its runs kept. Queued runs of it are cancelled. */
export function archiveTask(sq: Square, owner: Principal, id: string): { archived: true } {
  const cur = getTaskRow(sq, id);
  if (!cur || cur.state === 'archived') throw new SquareError('NOT_FOUND', 'No such task.');
  // Restrictive: it takes effect first and is logged after (QC-h4-5, AC-28): history being down never stops it.
  sq.db
    .transaction(() => {
      sq.db.prepare("UPDATE hall_tasks SET state = 'archived', updated_at = ? WHERE id = ?").run(new Date(sq.now()).toISOString(), id);
      sq.db.prepare("UPDATE hall_runs SET state = 'canceled', end_reason = 'canceled', ended_ms = ? WHERE task_id = ? AND state = 'queued'").run(sq.now(), id);
    })
    .immediate();
  sq.logAfterRestrictive({ type: 'hall.task_archived', actor: owner.id, chain: [owner.id], subject: id, payload: { task: id } });
  return { archived: true };
}


/** The task as a run was queued with it (QC-h4-10): it starts, is checked, judged and counted by this, never by edits. */
export interface TaskSnap {
  title: string;
  instruction: string;
  records: string[];
  others: string[];
  good_result: string;
  checks: Check[];
  skill: string | null;
}
export function snapOf(t: TaskRow): string {
  const s: TaskSnap = { title: t.title, instruction: t.instruction, records: JSON.parse(t.records) as string[], others: JSON.parse(t.others) as string[], good_result: t.good_result, checks: JSON.parse(t.checks) as Check[], skill: t.skill };
  return JSON.stringify(s);
}
/** A run's task: its snapshot, or (a run from before snapshots, the demo's) the task as it is now. */
export function runTask(sq: Pick<Square, 'db'>, run: { task_id: string; task_json?: string | null }): TaskSnap | null {
  if (run.task_json) return JSON.parse(run.task_json) as TaskSnap;
  const t = sq.db.prepare('SELECT * FROM hall_tasks WHERE id = ?').get(run.task_id) as TaskRow | undefined;
  return t ? (JSON.parse(snapOf(t)) as TaskSnap) : null;
}
export function getTaskRow(sq: Square, id: string): TaskRow | null {
  return (sq.db.prepare('SELECT * FROM hall_tasks WHERE id = ?').get(id) as TaskRow | undefined) ?? null;
}

export function taskView(sq: Square, t: TaskRow) {
  const name = (id: string) => getPrincipal(sq.db, id)?.name ?? 'a removed agent';
  const checks = JSON.parse(t.checks) as Check[];
  const ids = [t.entry_id, ...(JSON.parse(t.others) as string[])].filter((x): x is string => !!x);
  return {
    id: t.id,
    title: t.title,
    instruction: t.instruction,
    entry: t.entry_id ? { id: t.entry_id, name: name(t.entry_id), vendor: getPrincipal(sq.db, t.entry_id)?.vendor ?? null } : null,
    others: (JSON.parse(t.others) as string[]).map((id) => ({ id, name: name(id) })),
    records: JSON.parse(t.records) as string[],
    good_result: t.good_result,
    checks: checks.map((c) => ({ ...c, words: checkWords(c, name) })),
    skill: t.skill,
    held_out: !!t.held_out,
    state: t.state,
    source: { kind: t.source_kind, id: t.source_id },
    members: ids.length,
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

// "Add to bench" (AC-H22)

const From = z.object({ kind: z.enum(['thread', 'handoff', 'work']), id: z.string().min(1).max(40) }).strict();

/** The body of a message as first stored (credentials were already removed then; screened again here). */
function originalBody(sq: Square, messageId: string): string | null {
  const v = sq.db.prepare("SELECT body FROM message_versions WHERE message_id = ? ORDER BY seq LIMIT 1").get(messageId) as { body: string } | undefined;
  return v?.body ?? null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const agentOrNull = (sq: Square, id: string | null | undefined): string | null => {
  if (!id) return null;
  const p = getPrincipal(sq.db, id);
  return p && p.kind === 'agent' && p.status === 'active' ? p.id : null;
};

/** A draft task from a conversation's opening message, a hand-off, or a work item, for the owner to tidy. */
export function draftFrom(sq: Square, owner: Principal, raw: unknown): TaskRow {
  const f = parse(From, raw);
  let title = '';
  let instruction = '';
  let entry: string | null = null;
  if (f.kind === 'thread') {
    const t = sq.db.prepare('SELECT id, title FROM threads WHERE id = ?').get(f.id) as { id: string; title: string } | undefined;
    if (!t) throw new SquareError('NOT_FOUND', 'No such conversation.');
    const first = sq.db.prepare('SELECT id, sender_id FROM messages WHERE thread_id = ? ORDER BY created_ms, rowid LIMIT 1').get(t.id) as { id: string; sender_id: string } | undefined;
    if (!first) throw new SquareError('CONFLICT', 'That conversation has no messages yet.');
    title = t.title;
    instruction = originalBody(sq, first.id) ?? '';
    const to = sq.db.prepare('SELECT recipient_id FROM deliveries WHERE message_id = ? ORDER BY recipient_id').all(first.id) as { recipient_id: string }[];
    entry = to.map((d) => agentOrNull(sq, d.recipient_id)).find((x) => !!x) ?? agentOrNull(sq, first.sender_id);
  } else if (f.kind === 'handoff') {
    const hnd = sq.db.prepare('SELECT h.message_id, h.receiver_id, m.thread_id FROM message_handoffs h JOIN messages m ON m.id = h.message_id WHERE h.message_id = ?').get(f.id) as { message_id: string; receiver_id: string | null; thread_id: string } | undefined;
    if (!hnd) throw new SquareError('NOT_FOUND', 'No such hand-off.');
    const t = sq.db.prepare('SELECT title FROM threads WHERE id = ?').get(hnd.thread_id) as { title: string } | undefined;
    title = t?.title ?? 'A hand-off';
    instruction = originalBody(sq, hnd.message_id) ?? '';
    entry = agentOrNull(sq, hnd.receiver_id);
  } else {
    const w = sq.db.prepare('SELECT title, goal, criteria, assignee_id FROM work_items WHERE id = ?').get(f.id) as { title: string; goal: string; criteria: string; assignee_id: string | null } | undefined;
    if (!w) throw new SquareError('NOT_FOUND', 'No such work item.');
    title = w.title;
    const criteria = (JSON.parse(w.criteria) as { text: string }[]).map((c) => `- ${c.text}`);
    instruction = criteria.length ? `${w.goal}\n\nIt is done when:\n${criteria.join('\n')}` : w.goal;
    entry = agentOrNull(sq, w.assignee_id);
  }
  instruction = clip(screened(instruction.trim()), LIMITS.instruction) || '(The opening message was empty: write the task here.)';
  title = clip(screened(title.trim()), LIMITS.title) || 'A task from your Square';
  const set = defaultSet(sq);
  const id = newId('hallTask');
  const iso = new Date(sq.now()).toISOString();
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.task_saved', actor: owner.id, chain: [owner.id], subject: id, payload: { task: id, state: 'draft', created: true, from: f.kind } });
      sq.db
        .prepare("INSERT INTO hall_tasks (id, set_id, title, instruction, entry_id, others, records, good_result, checks, skill, held_out, state, source_kind, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '[]', '[]', '', ?, NULL, 0, 'draft', ?, ?, ?, ?)")
        .run(id, set.id, title, instruction, entry, JSON.stringify([{ kind: 'answered' }]), f.kind, f.id, iso, iso);
    })
    .immediate();
  return getTaskRow(sq, id)!;
}

/** Where a task is being read or run: in an experiment (by id), or in a comparison (by id). */
export interface HeldOutWhere {
  experiment?: string | null;
  comparison?: string | null;
}

/**
 * The one held-out check (QC-h7-8, QC-b2-4/5/6). A task an experiment holds out is reserved until that experiment ends
 * (running, waiting, or scoring its final comparison): before then nothing reads it, runs it, judges it, grades from it,
 * lists its runs or results, or gives it to the analyst, except that experiment itself and its own final comparison.
 * Every reader of tasks, runs, results and analyst inputs asks this, read under the same lock as what it then does.
 */
export interface HeldOut {
  /** Task id → the experiment holding it out. */
  readonly by: ReadonlyMap<string, string>;
  /** True when the task must stay hidden here (held out, and this isn't its own experiment or final comparison). */
  hides(taskId: string | null | undefined, where?: HeldOutWhere): boolean;
  /** Refuses (409, saying why) what `hides` hides. */
  assert(taskId: string, where?: HeldOutWhere): void;
  /** Every reserved task id, for a query's NOT IN list (a reader with no experiment or comparison of its own). */
  readonly ids: string[];
}

export const HELD_OUT_WORDS = 'That task is held out by an experiment until its final score: it can’t be opened or run before then.';
export const HELD_OUT_TITLE = 'Held out by an experiment';

export function heldOut(db: Pick<Square, 'db'>['db']): HeldOut {
  const by = new Map<string, string>();
  const final = new Map<string, string | null>();
  const rows = db.prepare("SELECT id, held_ids, final_comparison_id FROM hall_experiments WHERE state IN ('running','waiting','final')").all() as { id: string; held_ids: string; final_comparison_id: string | null }[];
  for (const e of rows) {
    final.set(e.id, e.final_comparison_id);
    for (const t of JSON.parse(e.held_ids) as string[]) by.set(t, e.id);
  }
  const hides = (taskId: string | null | undefined, where: HeldOutWhere = {}): boolean => {
    const e = taskId ? by.get(taskId) : undefined;
    if (!e) return false;
    if (where.experiment && where.experiment === e) return false;
    const f = final.get(e);
    return !(where.comparison && f && where.comparison === f);
  };
  return {
    by,
    hides,
    assert(taskId, where) {
      if (hides(taskId, where)) throw new SquareError('CONFLICT', HELD_OUT_WORDS);
    },
    ids: [...by.keys()],
  };
}
