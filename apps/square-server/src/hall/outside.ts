import { SquareError, type MediationMode } from '@tensorsquare/contracts';
import type { DB } from '../db.js';
import { getPrincipal } from '../principals.js';
import { roadMediation } from '../roads/roads.js';
import type { Square } from '../square.js';

// The Hall never loosens a Square rule (H-4; QC-b1-1): a pair with a guest, a Road or another Square's agent stays held
// (or held for the owner to edit) whatever the Hall does. The Square itself lets the owner override that default on a
// pair, so the Hall enforces it on every path where it writes a pair's mode: a suggestion's Apply and Undo
// (improve/appliers.ts, improve/suggestions.ts), a plan's Apply and Undo (shape/apply.ts), the cards it makes
// (improve/kinds.ts, joins.ts). Plans themselves cap such edges at stop 2 (shape/plan.ts).

export const OUTSIDE_PRINCIPALS = ['guest', 'road', 'road_agent'] as const;
export const OUTSIDE_HELD_WORDS = 'Messages with a guest or another Square’s agent always wait for you: TensorHall never lets them through on its own.';

const outside = (db: DB, id: string) => {
  const p = getPrincipal(db, id);
  return !!p && (OUTSIDE_PRINCIPALS as readonly string[]).includes(p.kind);
};

/** Whether either side of a pair is a guest, a Road or another Square's agent. */
export function isOutsidePair(db: DB, from: string, to: string): boolean {
  return outside(db, from) || outside(db, to);
}

const HELD: readonly (MediationMode | null)[] = ['hold', 'owner_edits'];

/**
 * Whether the Hall may write this mode on this pair: never a looser one than "held" where the pair is outside. null takes
 * the pair's own row away, and then what the pair falls back to applies (QC-b6-1): a Road's own mode for its agents
 * (Square.relationshipMode → roadMediation), which may be "straight through", or else the Square's default, held for a
 * guest. Removing the row is allowed only where that fallback is held too.
 */
export function hallModeAllowed(sq: Square, from: string, to: string, mode: MediationMode | null): boolean {
  if (mode !== null && HELD.includes(mode)) return true;
  if (!isOutsidePair(sq.db, from, to)) return true;
  if (mode !== null) return false;
  const fallback = roadMediation(sq, from, to);
  return fallback === null || HELD.includes(fallback);
}

/** Throws (nothing written) where the Hall would loosen an outside pair. */
export function assertHallMode(sq: Square, from: string, to: string, mode: MediationMode | null): void {
  if (!hallModeAllowed(sq, from, to, mode)) throw new SquareError('FORBIDDEN', OUTSIDE_HELD_WORDS);
}
