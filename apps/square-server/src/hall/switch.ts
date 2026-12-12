import { stopAllTx } from './bench/teardown.js';
import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting, type DB } from '../db.js';
import type { Principal } from '../principals.js';
import type { Square } from '../square.js';

// The Hall's switch. The operator's ceiling, TS_HALL (config.ts hallCeiling), and the owner's own setting,
// `hall` in settings: the Hall is on only when both are. Under the ceiling the owner's setting is on until they turn it
// off (Q1: an operator turns the ceiling on per install; without TS_HALL=on it is off). Off, the Hall exposes nothing: no tab, the uniform
// not-found for /hall and /api/v1/hall/*, no tool (H-9). Its numbers-only traffic record is kept either way (Q5).

export const HALL_SETTING = 'hall';

/** The owner's own choice, under the ceiling: 'on' unless they turned it off. */
export function hallChoice(db: DB): 'on' | 'off' {
  return getSetting(db, HALL_SETTING) === 'off' ? 'off' : 'on';
}

/** Whether the Hall is on for this Square now: the ceiling allows it and the owner hasn't turned it off. */
export function hallOn(sq: Pick<Square, 'config' | 'db'>): boolean {
  return sq.config.hallCeiling && hallChoice(sq.db) === 'on';
}

/** What switching the Hall off does and doesn't do: the dialog says it before the owner confirms. */
export const SWITCH_OFF_WORDS =
  'The Hall’s screens go. What the Hall changed for you (how a pair’s messages are mediated, from a plan or a suggestion; deny rules from anti-jobs; a routine a suggestion paused or slowed) is an ordinary Square setting and stays as it is. Caps, fan-out limits and test runs stop. The Hall keeps recording numbers only (no message text), so it has its history if you turn it on again.';

/**
 * The owner turns the Hall on or off (owner session, CSRF; on is a widening, so it needs a fresh confirmation: later
 * rounds list Hall tools to agents and admit test runs once it is on). On is in history before it takes effect; off takes
 * effect first and is logged after (a restrictive control, v0.2.1 AC-28).
 */
export function setHall(sq: Square, owner: Principal, on: boolean, opts: { confirm: () => void }): { on: boolean; changed: boolean } {
  if (!sq.config.hallCeiling) throw new SquareError('NOT_FOUND', 'Not found.');
  const was = hallChoice(sq.db) === 'on';
  if (was === on) return { on, changed: false };
  if (on) {
    opts.confirm();
    sq.db
      .transaction(() => {
        // A widening waits while history is too far behind custody, as every widening does (QC-h0-3).
        sq.assertMayExpand();
        sq.log({ type: 'hall.settings_changed', actor: owner.id, chain: [owner.id], subject: null, payload: { hall: 'on' } });
        setSetting(sq.db, HALL_SETTING, 'on');
      })
      .immediate();
  } else {
    // Off, and every bench thread withdrawn (its questions cancelled, its waiting copies withdrawn), in one commit (QC-h5-3).
    sq.db
      .transaction(() => {
        setSetting(sq.db, HALL_SETTING, 'off');
        stopAllTx(sq, owner, 'hall_off'); // the one teardown, T.all (stop matrix)
      })
      .immediate();
    sq.logAfterRestrictive({ type: 'hall.settings_changed', actor: owner.id, chain: [owner.id], subject: null, payload: { hall: 'off' } });
  }
  return { on, changed: true };
}
