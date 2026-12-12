import type { DB } from '../db/db.js';
import { squareModeOn } from './mode.js';

// The Square's pause, in the Bank (TensorSquare fork, docs/fork-ledger.md; B18). TensorBank 0.7 runs more AI work on
// its own timetable (repeatable jobs, lessons from corrections, the Librarian, briefings), all through the owner's AI
// worker. While the owner's Square is paused, none of it runs: the Square sends its pause here (numbered, so an older
// command never undoes a newer one) and the Bank's own "AI work paused" counts it (settings.ts aiPaused). The owner's own
// pause in the Bank's settings is kept apart and unchanged.
//
// "Not paused" is a lease (end-to-end QC M1-9): the Square renews it every few minutes, paused or not, and a Bank that
// hasn't heard from its Square for LEASE_MS (a pause that never arrived, the Square down or cut off) takes it as paused,
// until the Square's next command. Timed by elapsed time in this process (QC-ab4-6: a monotonic clock, so setting the
// wall clock back never stretches it), from when it applied the command; a Bank process just started holds no lease until
// the Square's next command (it reports that, and the Square sends one at once).

const PAUSED = 'square_paused';
const REV = 'square_paused_rev';
const AT = 'square_paused_at';
export const SQUARE_PAUSE_LEASE_MS = 15 * 60_000;

function state(db: DB, k: string): string | null {
  try {
    return (db.prepare('SELECT v FROM square_state WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  } catch {
    // Before the fork's table exists (routes.ts ensureSquareTables): nothing was sent yet.
    return null;
  }
}

/**
 * Whether the Square has said it is paused, or holds no current "not paused" lease (plain TensorBank: never). AI work
 * needs a lease (M2-11): before the Square's first command, and for a "not paused" applied before leases existed (no time
 * recorded), there is none yet, so it is paused until the Square's next command (its worker sends one within seconds of
 * reaching the Bank).
 */
export function squarePaused(db: DB, now = monoNow()): boolean {
  if (!squareModeOn()) return false;
  if (state(db, PAUSED) === '1') return true;
  return !leaseCurrent(db, now);
}
const CLOCK_SLACK_MS = 5_000;

/** Elapsed time in this process (never set back): the epoch-based origin plus a monotonic offset. */
const monoNow = (): number => performance.timeOrigin + performance.now();
/** The lease this process holds: the command number it applied and when (QC-ab4-6). None after a restart. */
let lease: { rev: number; at: number } | null = null;

/**
 * Whether this process holds a current "not paused" lease: it applied the Square's latest command itself, within
 * LEASE_MS of elapsed time. M2-11: none before the Square's first command; M3-17: one from the future (more than a few
 * seconds) is none; QC-ab4-6: one applied by an earlier process (only in the database) is none.
 */
function leaseCurrent(db: DB, now: number): boolean {
  if (!lease || lease.rev !== Number(state(db, REV) ?? NaN)) return false;
  const age = now - lease.at;
  return age >= -CLOCK_SLACK_MS && age <= SQUARE_PAUSE_LEASE_MS;
}

/** The Square's last command as held here, and whether this process holds a current lease from it (the Square resends if not). */
export function squarePauseState(db: DB): { paused: boolean; rev: number; leased: boolean } {
  return { paused: state(db, PAUSED) === '1', rev: Number(state(db, REV) ?? 0), leased: leaseCurrent(db, monoNow()) };
}

/** Applies the Square's pause command unless a newer one was applied already (each applied one renews the lease). */
export function setSquarePaused(db: DB, paused: boolean, rev: number, now = monoNow()): { applied: boolean; paused: boolean; rev: number } {
  const out = db
    .transaction(() => {
      const cur = squarePauseState(db);
      if (rev <= cur.rev) return { applied: false, paused: cur.paused, rev: cur.rev };
      const put = db.prepare('INSERT INTO square_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
      put.run(PAUSED, paused ? '1' : '0');
      put.run(REV, String(rev));
      // Kept for the record (a person reading the database); the lease itself is this process's (above).
      put.run(AT, String(Date.now()));
      return { applied: true, paused, rev };
    })
    .immediate();
  if (out.applied) lease = { rev, at: now };
  return out;
}
