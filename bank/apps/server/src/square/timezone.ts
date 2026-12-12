import type { DB } from '../db/db.js';
import { bankTimeZone, setBankTimeZone } from '../scheduler.js';

// The owner's time zone from the Square (TensorSquare fork, docs/fork-ledger.md; QC70-12). The owner chooses it in the
// Square; the Bank keeps it as its own (its briefings and built-in schedules run in it). Commands are numbered: the Bank
// applies only a newer one than it last applied (square_state tz_rev), so an older command arriving late never undoes a
// newer zone.

const REV = 'tz_rev';

function lastRev(db: DB): number {
  try {
    return Number((db.prepare('SELECT v FROM square_state WHERE k = ?').get(REV) as { v: string } | undefined)?.v ?? 0);
  } catch {
    return 0;
  }
}

export function squareTimeZoneState(db: DB): { time_zone: string; rev: number } {
  return { time_zone: bankTimeZone(db), rev: lastRev(db) };
}

export function setSquareTimeZone(db: DB, tz: string, rev: number): { applied: boolean; time_zone: string; rev: number } {
  return db
    .transaction(() => {
      if (rev <= lastRev(db)) return { applied: false, ...squareTimeZoneState(db) };
      setBankTimeZone(db, tz);
      db.prepare('INSERT INTO square_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(REV, String(rev));
      return { applied: true, ...squareTimeZoneState(db) };
    })
    .immediate();
}
