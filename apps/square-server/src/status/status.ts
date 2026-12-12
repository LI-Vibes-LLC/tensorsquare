import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { findSecrets } from '@tensorsquare/policy';
import { getPrincipal, type Principal } from '../principals.js';
import type { Square } from '../square.js';
import { getWork, participates } from '../work/work.js';

// Agents report their own status (S5; D22): working, needs you, done or idle, with a one-line note and,
// optionally, the conversation or work item it is about. It is the agent's own claim, shown as such, and it never
// triggers anything. It goes stale after STATUS_STALE_MS and then shows as unknown. "Needs you" is listed beside held
// items on Today, so the phone inbox (later, D25) reads one list.

export const STATUS_STALE_MS = 4 * 3_600_000;
export const STATUS_NOTE_MAX = 200;
export type AgentState = 'working' | 'needs_you' | 'done' | 'idle';

const Input = z
  .object({
    state: z.enum(['working', 'needs_you', 'done', 'idle']),
    note: z.string().max(STATUS_NOTE_MAX).default(''),
    thread_id: z.string().max(40).optional(),
    work_id: z.string().max(40).optional(),
  })
  .strict();

interface Row {
  principal_id: string;
  state: AgentState;
  note: string;
  thread_id: string | null;
  work_id: string | null;
  set_at: string;
}

/** The agent's own status, set by itself. A link must be to something it takes part in. */
export function setStatus(sq: Square, me: Principal, raw: unknown): { state: AgentState; note: string; set_at: string } {
  const r = Input.safeParse(raw);
  if (!r.success) throw new SquareError('INVALID_REQUEST', `State is working, needs_you, done or idle; the note at most ${STATUS_NOTE_MAX} characters.`);
  const b = r.data;
  const note = b.note.replace(/\s+/g, ' ').trim();
  // Screened as written and as kept (QC1-1 of S5): flattening a note can hide a credential its lines made plain.
  if (findSecrets(b.note).length || findSecrets(note).length) throw new SquareError('INVALID_REQUEST', 'The note looks like it holds a password, key or token: leave it out.');
  // A conversation it can read: one it wrote in, or had a message delivered in (QC1-2 of S5: not one where its message
  // is held or was refused). Hidden and unknown look the same.
  if (
    b.thread_id &&
    !sq.db
      .prepare("SELECT 1 FROM messages m WHERE m.thread_id = ? AND (m.sender_id = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient_id = ? AND d.state IN ('delivered','read'))) LIMIT 1")
      .get(b.thread_id, me.id, me.id)
  )
    throw new SquareError('NOT_FOUND', 'No such conversation of yours.');
  // A work item it takes part in as things are now (broad QC5-2): not one held or refused between the agents.
  const w = b.work_id ? getWork(sq, b.work_id) : null;
  if (b.work_id && !(w && participates(sq, w, me))) throw new SquareError('NOT_FOUND', 'No such work item of yours.');
  const at = new Date(sq.now()).toISOString();
  sq.db
    .prepare(
      `INSERT INTO agent_status (principal_id, state, note, thread_id, work_id, set_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(principal_id) DO UPDATE SET state = excluded.state, note = excluded.note, thread_id = excluded.thread_id, work_id = excluded.work_id, set_at = excluded.set_at`,
    )
    .run(me.id, b.state, note, b.thread_id ?? null, b.work_id ?? null, at);
  return { state: b.state, note, set_at: at };
}

export interface StatusView {
  agent: { id: string; name: string };
  state: AgentState | 'unknown';
  note: string;
  link: string | null;
  set_at: string | null;
}

function view(sq: Square, r: Row): StatusView {
  const stale = Date.parse(r.set_at) <= sq.now() - STATUS_STALE_MS;
  return {
    agent: { id: r.principal_id, name: getPrincipal(sq.db, r.principal_id)?.name ?? 'An agent' },
    state: stale ? 'unknown' : r.state,
    note: stale ? '' : r.note,
    link: stale ? null : r.work_id ? `/work/${r.work_id}` : r.thread_id ? `/conversations?thread=${r.thread_id}` : null,
    set_at: r.set_at,
  };
}

/** Every active agent's status (the owner's view). */
export function listStatuses(sq: Square): StatusView[] {
  const rows = sq.db.prepare("SELECT s.* FROM agent_status s JOIN principals p ON p.id = s.principal_id WHERE p.kind = 'agent' AND p.status = 'active' ORDER BY s.set_at DESC").all() as Row[];
  return rows.map((r) => view(sq, r));
}

export function statusOf(sq: Square, id: string): StatusView | null {
  const r = sq.db.prepare('SELECT * FROM agent_status WHERE principal_id = ?').get(id) as Row | undefined;
  return r ? view(sq, r) : null;
}

/** "Needs you", still fresh: Today lists these beside held items. */
export function needingOwner(sq: Square): StatusView[] {
  return listStatuses(sq).filter((s) => s.state === 'needs_you');
}
