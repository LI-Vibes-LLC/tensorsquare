import type { DB } from '../../db.js';
import { partRef } from '../budget.js';

// An admission given back: a run that was never picked up, or never started, doesn't count against the
// budget. Its ledger entry goes and the night's counters come down by what it took, in one transaction; a run's
// participations (the other vendors it put to work, QC-b4-2) go with it.

export function refundAdmission(db: DB, entryId: string | null): boolean {
  if (!entryId) return false;
  return db
    .transaction(() => {
      const e = db.prepare('SELECT kind, vendor, night, minutes, cents, ref FROM hall_budget_entries WHERE id = ?').get(entryId) as { kind: 'run' | 'analyst' | 'judge'; vendor: string; night: string; minutes: number; cents: number; ref: string | null } | undefined;
      if (!e) return false;
      const col = e.kind === 'run' ? 'runs' : e.kind === 'analyst' ? 'analyst_jobs' : 'judge_calls';
      db.prepare('DELETE FROM hall_budget_entries WHERE id = ?').run(entryId);
      db.prepare(`UPDATE hall_budget_days SET ${col} = MAX(0, ${col} - 1), minutes = MAX(0, minutes - ?), cents = MAX(0, cents - ?) WHERE night = ? AND vendor = ?`).run(e.minutes, e.cents, e.night, e.vendor);
      if (e.kind === 'run') db.prepare("DELETE FROM hall_budget_entries WHERE night = ? AND kind = 'run' AND ref = ?").run(e.night, partRef(e.ref ?? entryId));
      return true;
    })
    .immediate();
}
