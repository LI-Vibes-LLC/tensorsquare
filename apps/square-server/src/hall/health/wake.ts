import type { DB } from '../../db.js';

// Wake-up tries for TensorHall's retry storm detector (QC-h2-18): each try as it happens, with its own time and whether
// it worked, written by wake/wake.ts right after the try (outside any transaction; it never fails the wake-up). Kept 30
// days; ids and times only.

export const WAKE_TRIES_KEEP_MS = 30 * 86_400_000;

export function recordWakeTry(sq: { db: DB; now: () => number }, agentId: string, ok: boolean): void {
  try {
    sq.db.prepare('INSERT INTO hall_wake_tries (agent_id, at_ms, ok) VALUES (?, ?, ?)').run(agentId, sq.now(), ok ? 1 : 0);
  } catch {
    // A try not counted is a number short, never a wake-up that failed because of it.
  }
}

/** Old tries go (bounded, by index). */
export function pruneWakeTries(db: DB, now: number): number {
  return db.prepare('DELETE FROM hall_wake_tries WHERE id IN (SELECT id FROM hall_wake_tries WHERE at_ms < ? ORDER BY at_ms LIMIT 2000)').run(now - WAKE_TRIES_KEEP_MS).changes;
}
