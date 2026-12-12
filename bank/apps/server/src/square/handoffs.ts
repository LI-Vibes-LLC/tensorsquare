import type { DB } from '../db/db.js';
import { createHandoff, HANDOFF_LIMITS, HandoffError } from '../handoffs.js';
import { readable } from '../memory.js';
import { getPrincipal, type Principal, type PrincipalKind } from '../principals.js';
import { getRecord } from '../records.js';
import { squareCarries, squareProjected } from './mode.js';

/** Who a carried handoff goes between: the Square's bots (agent) and assistants (the owner's app kinds). */
const HANDOFF_KINDS: readonly PrincipalKind[] = ['agent', 'assistant', 'chatgpt'];

// Handoffs between a Square's agents (TensorSquare fork, docs/fork-ledger.md; B19). An agent hands work to another
// through the Square (square_handoff): a message like any other, under the roster, the owner's mediation (held, edited
// or refused), history and the Square's limits. Only once the receiver has it, as delivered, does the Square make the
// TensorBank handoff here, from the delivered words, so the pack (the records handed over, as they were then, and
// supporting records for the goal) is assembled under the receiver's own access, as upstream does (handoffs.ts). The
// sender may name only records it may read itself; the ones it can't (now) are left out and counted. One handoff per
// delivered message and receiver (its ref), however often the Square asks.

export interface SquareHandoffInput {
  /** The Square's message id and receiver: one handoff each. */
  ref: string;
  from: string;
  to: string;
  goal: string;
  questions: string[];
  record_ids: string[];
  /** Records the sender named and the owner took out (QC68-5): kept out of the pack's supporting records too. */
  exclude: string[];
  project: string | null;
}

export class SquareHandoffError extends Error {}

function ensure(db: DB): void {
  db.exec('CREATE TABLE IF NOT EXISTS square_handoffs (ref TEXT PRIMARY KEY, handoff_id TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS square_handoff_exclusions (handoff_id TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY (handoff_id, record_id))');
}

const RECORD_ID = /^rec_[0-9a-z]{26}$/;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Which of these handoffs the Square carried, and for which message and receiver (their ref): the Bank's own record,
 * so the Square can check each read of one against the message it came from (QC69-1), whatever it kept itself.
 */
export function squareCarried(db: DB, ids: string[]): Record<string, string> {
  ensure(db);
  const out: Record<string, string> = {};
  const q = db.prepare('SELECT ref FROM square_handoffs WHERE handoff_id = ?');
  const from = db.prepare('SELECT from_principal_id AS f FROM handoffs WHERE id = ?');
  for (const id of ids.slice(0, 200)) {
    const r = q.get(id) as { ref: string } | undefined;
    if (r) out[id] = r.ref;
    // QC1-2 (cutover): a handoff an agent made in TensorBank before the migration was never mediated by the Square. It
    // is not the owner's (theirs have no sender), so it is given a reference that names no message and no receiver:
    // the Square then lets no agent read it (apps/square-server/src/handoffs.ts mayRead), adopted or not.
    else if ((from.get(id) as { f: string | null } | undefined)?.f) out[id] = 'uncarried:';
  }
  return out;
}

export function squareHandoff(db: DB, input: SquareHandoffInput): { handoff_id: string; left_out: number; created: boolean } {
  ensure(db);
  // One transaction (QC68-8): the handoff, what is kept out of it and its reference are made together or not at all, so
  // the Square asking again never makes a second one.
  return db.transaction(() => make(db, input)).immediate();
}

function make(db: DB, input: SquareHandoffInput): { handoff_id: string; left_out: number; created: boolean } {
  const known = db.prepare('SELECT handoff_id FROM square_handoffs WHERE ref = ?').get(input.ref) as { handoff_id: string } | undefined;
  if (known) return { handoff_id: known.handoff_id, left_out: 0, created: false };
  const sender = getPrincipal(db, input.from);
  const receiver = getPrincipal(db, input.to);
  // A bot or an assistant (B5), the Square's own (projected), active and unremoved.
  const live = (p: Principal | undefined): p is Principal => !!p && !p.removed_at && p.status === 'active' && !p.parent_id && HANDOFF_KINDS.includes(p.kind) && squareProjected(db, p.id);
  if (!live(sender)) throw new SquareHandoffError('The sender is no longer an active agent here.');
  if (!live(receiver)) throw new SquareHandoffError('The receiver is no longer an active agent here.');
  if (sender.id === receiver.id) throw new SquareHandoffError('A handoff goes to another agent.');
  // Only what the sender may read now: the rest is left out, and counted.
  const ids = [...new Set(input.record_ids)].filter((id) => RECORD_ID.test(id)).slice(0, HANDOFF_LIMITS.records);
  const kept = ids.filter((id) => {
    const r = getRecord(db, id);
    return !!r && r.lifecycle_state !== 'deleted' && r.lifecycle_state !== 'deletion_pending' && readable(db, sender, id);
  });
  const questions = input.questions.map((q) => cut(q.trim(), HANDOFF_LIMITS.questionMax)).filter(Boolean).slice(0, HANDOFF_LIMITS.questions);
  const goal = cut(input.goal.trim(), HANDOFF_LIMITS.goalMax) || 'See the message this handoff came with.';
  let made: { id: string; to: { id: string } };
  try {
    made = squareCarries(() => createHandoff(db, sender, { to: receiver.name, goal, questions, record_ids: kept, ...(input.project ? { project: input.project } : {}) }));
  } catch (err) {
    if (err instanceof HandoffError) throw new SquareHandoffError(err.message);
    throw err;
  }
  // Addressed by name upstream: one that reached anyone but this receiver (a name two share) is undone with the
  // transaction.
  if (made.to.id !== receiver.id) {
    throw new SquareHandoffError('The receiver’s name here is not its own: rename it in the Square and try again.');
  }
  const keepOut = db.prepare('INSERT OR IGNORE INTO square_handoff_exclusions (handoff_id, record_id) VALUES (?, ?)');
  for (const id of new Set(input.exclude)) if (RECORD_ID.test(id)) keepOut.run(made.id, id);
  db.prepare('INSERT INTO square_handoffs (ref, handoff_id, created_at) VALUES (?, ?, ?)').run(input.ref, made.id, new Date().toISOString());
  return { handoff_id: made.id, left_out: ids.length - kept.length, created: true };
}
