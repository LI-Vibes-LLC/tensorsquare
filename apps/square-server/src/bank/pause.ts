import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';

// The Square's pause reaches its Bank (B18). TensorBank 0.7 runs AI work on its own timetable (repeatable jobs, lessons
// from corrections, the Librarian, briefings) through the owner's AI worker; while the Square is paused none of it may
// run. Each pass of the worker's Bank loop, and at once after the owner pauses, resumes or stops everything
// (kickBankPause), the Bank is told whether the Square is paused, unless it already holds that from the Square's latest
// command. Commands are numbered: the number and the state it carries are read in one transaction, so a higher number
// always carries a later state, and the Bank applies only a newer one (bank/apps/server/src/square/pause.ts). The Bank
// is up to date only once it holds the latest number sent, with the state wanted now (QC68-2: a resume still on its way
// when the owner pauses again is overtaken by a newer pause, never left to land last). A Bank restored ahead of the
// Square's number is passed (its number taken) and sent again.

const REV = 'bank_pause_rev';
const SENT = 'bank_pause_sent';
const SENT_AT = 'bank_pause_sent_ms';
/**
 * M1-9: the Bank takes "not paused" as a lease (15 minutes, bank/apps/server/src/square/pause.ts): the latest command is
 * sent again, numbered anew, once it is this old, changed or not. A pause that never reached the Bank stops its AI work
 * anyway once the lease lapses.
 */
export const RENEW_MS = 5 * 60_000;

async function bankHolds(sq: Square): Promise<{ paused: boolean; rev: number; leased: boolean }> {
  const r = await sq.bank!.admin('GET', '/square/paused');
  if (r.status !== 200) throw new Error(`TensorBank didn’t say whether it is paused (${r.status})`);
  const b = r.body as { paused?: unknown; rev?: unknown; leased?: unknown } | null;
  // QC-ab4-6: a Bank process that holds no lease from the latest command (restarted since) is sent one at once.
  return { paused: b?.paused === true, rev: Number.isSafeInteger(b?.rev) ? (b!.rev as number) : 0, leased: b?.leased !== false };
}

export async function syncBankPause(sq: Square): Promise<'sent' | 'unchanged'> {
  if (!sq.bank) return 'unchanged';
  const holds = await bankHolds(sq);
  const cmd = sq.db
    .transaction(() => {
      const latest = Number(getSetting(sq.db, REV) ?? '0');
      const sent = getSetting(sq.db, SENT);
      // Up to date: it holds the latest command (or a later one, restored), that command says what is wanted now, and
      // what it holds is that.
      // And renewed before the Bank's lease on it lapses (M1-9).
      const fresh = sq.now() - Number(getSetting(sq.db, SENT_AT) ?? '0') < RENEW_MS;
      if (fresh && holds.leased && holds.rev >= latest && holds.paused === sq.paused() && (sent === null || holds.rev > latest || sent === String(sq.paused()))) return null;
      const rev = Math.max(latest, holds.rev) + 1;
      setSetting(sq.db, REV, String(rev));
      setSetting(sq.db, SENT, String(sq.paused()));
      setSetting(sq.db, SENT_AT, String(sq.now()));
      return { rev, paused: sq.paused() };
    })
    .immediate();
  if (!cmd) return 'unchanged';
  const r = await sq.bank.admin('PUT', '/square/paused', cmd);
  if (r.status !== 200) throw new Error(`TensorBank refused the pause command (${r.status})`);
  return 'sent';
}

let kicked: Promise<unknown> = Promise.resolve();

/** At once, after the owner pauses, resumes or stops everything: one at a time; the worker's passes put right a failure. */
export function kickBankPause(sq: Square): void {
  if (!sq.bank) return;
  kicked = kicked.then(() => syncBankPause(sq)).catch(() => undefined);
}
