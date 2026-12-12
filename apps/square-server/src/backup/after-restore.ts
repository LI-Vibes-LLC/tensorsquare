import { SquareError } from '@tensorsquare/contracts';
import { OWNER_SIGNIN_HELD } from '../auth/owner.js';
import { setSetting } from '../db.js';
import { flushIntakeRestoreAudit } from '../intake/intake.js';
import type { Square } from '../square.js';
import { SETTING_RULES, TABLE_RULES, type RuleContext } from './restore-rules.js';

// A restore brings back a copy older than the moment it is restored. Whatever the owner withdrew in between the copy
// still holds as live, so before anything listens every restore path runs this: the recovery bundle's restore (the
// container's and deploy/recovery.sh's) and an export's restore (backup/restore.ts, inside its own transaction).
// What it does to each table and settings key is one table (restore-rules.ts: keep, void, hold, or a module's own
// entry), every table and key covered, run here in one immediate transaction: a failure commits nothing (the restore
// then reports it and opens nothing). Every rule is safe to repeat, so nothing records whether it ran (a3-qc2, class
// R3): a marker inside the copy would itself be restored, and could not be trusted to say so.

/** When a restore last voided this database (a record only: never compared, a3-qc2). */
export const RESTORE_VOIDED_AT = 'restore_voided_at';
void OWNER_SIGNIN_HELD; // set by the owner rule (restore-rules.ts), read by auth/owner.ts

export interface AfterRestoreOptions {
  /** When this restore began (ISO 8601), as shown and stored. */
  restoreStartedAt: string;
  /** When the Bank's half of a paired point was taken: summaries the Square delivered after it are queued again. */
  bankSnapshotAt?: string | null;
}

export interface AfterRestoreReport {
  /** What each rule changed (rows, or 1 for a setting): tables by name, settings as `setting:<key>`. */
  counts: Record<string, number>;
}

function restoreTime(raw: string): string {
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new SquareError('INVALID_REQUEST', 'The restore time is not a time.');
  return new Date(ms).toISOString();
}

/** Every restore path's last step before anything listens, then one history event. */
export function afterRestore(sq: Square, opts: AfterRestoreOptions): AfterRestoreReport {
  const r = voidRestoredAuthority(sq, opts);
  // Committed: B's intake receipt into history (Track B's rc-13; the worker's retention pass writes it if this can't).
  flushIntakeRestoreAudit(sq);
  sq.logAfterRestrictive({ type: 'restore.voided', actor: 'system', chain: ['system'], subject: null, payload: { restore_started_at: restoreTime(opts.restoreStartedAt), counts: r.counts } });
  return r;
}

/** The rules, in one transaction (inside a caller's, if it has one). Writes no history event of its own. */
export function voidRestoredAuthority(sq: Square, opts: AfterRestoreOptions): AfterRestoreReport {
  const at = restoreTime(opts.restoreStartedAt);
  if (opts.bankSnapshotAt != null && Number.isNaN(Date.parse(opts.bankSnapshotAt))) throw new SquareError('INVALID_REQUEST', 'The Bank snapshot time is not a time.');
  const counts: Record<string, number> = {};
  sq.db
    .transaction(() => {
      const c: RuleContext = { sq, db: sq.db, at, now: new Date(sq.now()).toISOString(), nowMs: sq.now(), bankSnapshotAt: opts.bankSnapshotAt ?? null };
      for (const [table, rule] of TABLE_RULES) if (rule.kind !== 'keep') counts[table] = rule.run(c);
      for (const [key, rule] of SETTING_RULES) if (rule.kind !== 'keep') counts[`setting:${key}`] = rule.run(c);
      setSetting(sq.db, RESTORE_VOIDED_AT, at);
    })
    .immediate();
  return { counts };
}
