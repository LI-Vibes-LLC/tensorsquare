import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';
import { hallOn } from './switch.js';

// TensorHall's one link (A4; plan: "an honest empty state, and one link after the first hand-off"). Nothing else in the
// Square points to the Hall. Once the owner's agents have made their first hand-off, Today says so in one line, linking
// to the Hall, until the owner opens the Hall's Overview. Never for a test run's traffic, never while the Hall is off,
// and not while a weekly report waits (its own line on Today links to the Hall).

/**
 * A hand-off from one of the owner's own agents to another (a4-14: not to the owner, a guest or a Road's agent), outside
 * the bench's threads (a4-13: a test run's or a judging's, as the bench records them, whenever they were made).
 */
const FIRST_HANDOFF = `SELECT 1 FROM hall_hops h
  JOIN principals s ON s.id = h.from_id AND s.kind = 'agent'
  JOIN principals r ON r.id = h.recipient_id AND r.kind = 'agent'
  WHERE h.kind = 'handoff' AND h.from_id != h.recipient_id
    AND NOT EXISTS (SELECT 1 FROM hall_bench_threads b WHERE b.thread_id = h.thread_id)
  LIMIT 1`;

/** When the owner first opened the Hall's Overview (a settings key under the restore rules' `hall_*`). */
export const HALL_OPENED = 'hall_opened';

export function hallFirstHandoff(sq: Square): boolean {
  if (!hallOn(sq) || getSetting(sq.db, HALL_OPENED) !== null) return false;
  if (sq.db.prepare('SELECT 1 FROM hall_reports WHERE seen_ms IS NULL LIMIT 1').get()) return false;
  return sq.db.prepare(FIRST_HANDOFF).get() !== undefined;
}

/** The owner opened the Overview, and it had something to show (a4-15): the one link has done its job. Written once. */
export function markHallOpened(sq: Square): void {
  if (getSetting(sq.db, HALL_OPENED) === null) setSetting(sq.db, HALL_OPENED, new Date(sq.now()).toISOString());
}
