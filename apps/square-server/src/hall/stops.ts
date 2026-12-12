import { isSquareError, type ErrorCode } from '@tensorsquare/contracts';
import type { DB } from '../db.js';

// Sends the Square's own limits stopped: HOP_LIMIT, LOOP_DETECTED and RATE_LIMITED are thrown inside
// Square.submit's transaction, so no message or history event records them. Square.submit passes each error it throws
// here after its transaction has rolled back; a stop is counted (sender, thread if known, reason, time) and the error goes
// on exactly as it was. Nothing here can throw or change what submit throws (H-14).

const REASONS: Partial<Record<ErrorCode, 'hop_limit' | 'loop' | 'rate'>> = { HOP_LIMIT: 'hop_limit', LOOP_DETECTED: 'loop', RATE_LIMITED: 'rate' };

/** The thread a refused send was for, if the Square has it (an id the sender gave that names nothing is not kept). */
function threadOf(db: DB, input: { threadId?: string; contextId?: string; requestId?: string }): string | null {
  if (input.threadId !== undefined) return (db.prepare('SELECT id FROM threads WHERE id = ?').get(input.threadId) as { id: string } | undefined)?.id ?? null;
  if (input.contextId !== undefined) return (db.prepare('SELECT id FROM threads WHERE context_id = ?').get(input.contextId) as { id: string } | undefined)?.id ?? null;
  if (input.requestId !== undefined) return (db.prepare('SELECT thread_id FROM requests WHERE id = ?').get(input.requestId) as { thread_id: string } | undefined)?.thread_id ?? null;
  return null;
}

/** Counts a stop if `e` is one of the Square's limits. Best effort: a busy or failing database counts nothing. */
export function noteStop(db: DB, e: unknown, senderId: string, input: { threadId?: string; contextId?: string; requestId?: string }, atMs: number): void {
  try {
    if (!isSquareError(e)) return;
    const reason = REASONS[e.code];
    if (!reason) return;
    db.prepare('INSERT INTO hall_stops (sender_id, thread_id, reason, at_ms) VALUES (?, ?, ?, ?)').run(senderId, threadOf(db, input), reason, atMs);
  } catch {
    // not counted
  }
}
