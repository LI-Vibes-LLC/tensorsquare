import * as z from 'zod';
import { newId, SquareError } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { blindRuns } from './compare.js';
import { heldOut, Skill } from './tasks.js';

// "Good at" records: per agent and skill tag, tries and passes from three sources, each shown as what it is:
//  - bench: the agent's graded runs of tasks with that skill tag (counted from the runs, so a regrade shows at once);
//  - real: the owner's marks on real conversations ("went well", "went wrong") with that skill;
//  - owner: the owner's own word, as they set it.
// The owner can remove any line: an owner line goes; a bench or real line starts again from now (later runs and marks
// count). They can edit their own lines.

type Source = 'bench' | 'real' | 'owner';
export interface NoteLine {
  agent: { id: string; name: string; vendor: string | null };
  skill: string;
  source: Source;
  tries: number;
  passes: number;
  since: string | null;
  /** Real-traffic lines: the owner's marks behind them, with their notes (QC-h4-16: evidence the owner can open). */
  marks?: { thread_id: string; title: string; went: 'well' | 'wrong'; note: string; at: string }[];
}

export function agentNotes(sq: Square): NoteLine[] {
  const since = new Map<string, number>();
  for (const r of sq.db.prepare("SELECT agent_id, skill, source, since_ms FROM hall_agent_notes WHERE source IN ('bench','real')").all() as { agent_id: string; skill: string; source: Source; since_ms: number }[]) since.set(`${r.source}\u0000${r.agent_id}\u0000${r.skill}`, r.since_ms);
  const out: (Omit<NoteLine, 'agent'> & { agent_id: string })[] = [];
  const bench = sq.db
    .prepare(
      `SELECT r.id AS run_id, r.task_id AS task_id, r.entry_id AS agent_id, CASE WHEN r.task_json IS NULL THEN t.skill ELSE json_extract(r.task_json, '$.skill') END AS skill, r.ended_ms AS at, r.verdict AS verdict FROM hall_runs r JOIN hall_tasks t ON t.id = r.task_id
       WHERE r.state = 'ended' AND r.verdict IS NOT NULL AND COALESCE(CASE WHEN r.task_json IS NULL THEN t.skill ELSE json_extract(r.task_json, '$.skill') END, '') != ''`,
    )
    .all() as { run_id: string; task_id: string; agent_id: string; skill: string; at: number; verdict: string }[];
  // H5: a compared run still graded blind would show its version's agent: it counts once shown.
  const blind = blindRuns(sq.db);
  const real = sq.db
    .prepare("SELECT m.agent_id, m.skill, m.created_ms AS at, m.went, m.note, m.thread_id, t.title FROM hall_thread_marks m LEFT JOIN threads t ON t.id = m.thread_id WHERE m.removed_ms IS NULL AND m.skill IS NOT NULL AND m.skill != '' ORDER BY m.created_ms DESC")
    .all() as { agent_id: string; skill: string; at: number; went: 'well' | 'wrong'; note: string; thread_id: string; title: string | null }[];
  const marks = new Map<string, NonNullable<NoteLine['marks']>>();
  const tally = new Map<string, { agent_id: string; skill: string; source: Source; tries: number; passes: number }>();
  const add = (source: Source, agent_id: string, skill: string, at: number, pass: boolean) => {
    const key = `${source}\u0000${agent_id}\u0000${skill}`;
    if (at <= (since.get(key) ?? -1)) return;
    const t = tally.get(key) ?? { agent_id, skill, source, tries: 0, passes: 0 };
    t.tries++;
    if (pass) t.passes++;
    tally.set(key, t);
  };
  // QC-b2-6: nor a run of a task an experiment holds out, until its final score.
  const held = heldOut(sq.db);
  for (const b of bench) if (!blind.has(b.run_id) && !held.hides(b.task_id)) add('bench', b.agent_id, b.skill, b.at, b.verdict === 'pass');
  for (const r of real) {
    const key = `real\u0000${r.agent_id}\u0000${r.skill}`;
    if (r.at <= (since.get(key) ?? -1)) continue;
    add('real', r.agent_id, r.skill, r.at, r.went === 'well');
    const list = marks.get(key) ?? [];
    if (list.length < 20) list.push({ thread_id: r.thread_id, title: r.title ?? 'A conversation', went: r.went, note: r.note, at: new Date(r.at).toISOString() });
    marks.set(key, list);
  }
  for (const t of tally.values()) out.push({ ...t, since: since.has(`${t.source}\u0000${t.agent_id}\u0000${t.skill}`) ? new Date(since.get(`${t.source}\u0000${t.agent_id}\u0000${t.skill}`)!).toISOString() : null });
  for (const o of sq.db.prepare("SELECT agent_id, skill, tries, passes FROM hall_agent_notes WHERE source = 'owner'").all() as { agent_id: string; skill: string; tries: number; passes: number }[]) out.push({ ...o, source: 'owner', since: null });
  const order: Record<Source, number> = { bench: 0, real: 1, owner: 2 };
  return out
    .map((l) => {
      const p = getPrincipal(sq.db, l.agent_id);
      const m = l.source === 'real' ? marks.get(`real\u0000${l.agent_id}\u0000${l.skill}`) : undefined;
      return { agent: { id: l.agent_id, name: p?.name ?? 'a removed agent', vendor: p?.vendor ?? null }, skill: l.skill, source: l.source, tries: l.tries, passes: l.passes, since: l.since, ...(m ? { marks: m } : {}) };
    })
    .sort((a, b) => a.agent.name.localeCompare(b.agent.name) || a.skill.localeCompare(b.skill) || order[a.source] - order[b.source]);
}

const OwnerNote = z
  .object({
    agent_id: z.string().min(1).max(40),
    skill: Skill.pipe(z.string().min(1, 'a skill tag')),
    tries: z.number().int().min(0).max(10_000),
    passes: z.number().int().min(0).max(10_000),
  })
  .strict()
  .refine((n) => n.passes <= n.tries, 'Passes can’t be more than tries.');

/** The owner's own word: set (made or changed). */
export function setOwnerNote(sq: Square, owner: Principal, raw: unknown): { ok: true } {
  const r = OwnerNote.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? 'Name the agent, a skill tag, tries and passes.');
  const p = getPrincipal(sq.db, r.data.agent_id);
  if (!p || p.kind !== 'agent') throw new SquareError('INVALID_REQUEST', 'Name one of your agents.');
  const iso = new Date(sq.now()).toISOString();
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.note_changed', actor: owner.id, chain: [owner.id], subject: p.id, payload: { agent: p.id, skill: r.data.skill, source: 'owner' } });
      sq.db
        .prepare("INSERT INTO hall_agent_notes (id, agent_id, skill, source, tries, passes, since_ms, updated_at) VALUES (?, ?, ?, 'owner', ?, ?, 0, ?) ON CONFLICT(agent_id, skill, source) DO UPDATE SET tries = excluded.tries, passes = excluded.passes, updated_at = excluded.updated_at")
        .run(newId('hallNote'), p.id, r.data.skill, r.data.tries, r.data.passes, iso);
    })
    .immediate();
  return { ok: true };
}

// The same screened skill tag as everywhere else (QC-h4-12).
const RemoveNote = z.object({ agent_id: z.string().min(1).max(40), skill: Skill.pipe(z.string().min(1)), source: z.enum(['bench', 'real', 'owner']) }).strict();

export function removeNote(sq: Square, owner: Principal, raw: unknown): { removed: true } {
  const r = RemoveNote.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'Name the line to remove.');
  const { agent_id, skill, source } = r.data;
  const now = sq.now();
  sq.db
    .transaction(() => {
      sq.log({ type: 'hall.note_removed', actor: owner.id, chain: [owner.id], subject: agent_id, payload: { agent: agent_id, skill, source } });
      if (source === 'owner') {
        if (!sq.db.prepare("DELETE FROM hall_agent_notes WHERE agent_id = ? AND skill = ? AND source = 'owner'").run(agent_id, skill).changes) throw new SquareError('NOT_FOUND', 'No such line.');
      } else {
        sq.db
          .prepare('INSERT INTO hall_agent_notes (id, agent_id, skill, source, tries, passes, since_ms, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?) ON CONFLICT(agent_id, skill, source) DO UPDATE SET since_ms = excluded.since_ms, updated_at = excluded.updated_at')
          .run(newId('hallNote'), agent_id, skill, source, now, new Date(now).toISOString());
      }
    })
    .immediate();
  return { removed: true };
}
