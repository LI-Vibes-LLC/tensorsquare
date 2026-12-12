import { createHash } from 'node:crypto';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting } from '../db.js';
import type { Square } from '../square.js';

// The owner's navigation (B24, GET/PUT /api/v1/ui/nav): how the owner arranged the sidebar, kept on the Square so every
// browser shows the same. Explicit, as TensorBank's handover asks of a fresh implementation (its CQ421-1): the screens
// in Daily, in order; every screen in the owner's order; and the sections folded away. Only the owner's app reads it,
// and it decides nothing: no history event, no effect on any agent.

/** The owner app's screens (apps/web destinations.ts SCREENS), by address. Today is always in Daily. */
export const NAV_SCREENS = ['/', '/conversations', '/work', '/agents', '/connections', '/schedules', '/invites', '/roads', '/presence', '/publish', '/activity', '/setup', '/settings'] as const;
/** The sections a screen can be folded under (Daily never folds). */
export const NAV_FOLDABLE = ['agents', 'reach', 'admin'] as const;

export interface NavPrefs {
  daily: string[];
  order: string[];
  folded: string[];
}

const KEY = 'ui_nav';
const List = z.array(z.string().max(64)).max(64);
export const NavBody = z.object({ nav: z.object({ daily: List, order: List, folded: List }).nullable() });

/** Only what it knows, once each, in the order given; Today stays in Daily. */
function clean(p: NavPrefs): NavPrefs {
  const known = (all: readonly string[]) => (xs: string[]) => [...new Set(xs.filter((x) => all.includes(x)))];
  const daily = known(NAV_SCREENS)(p.daily);
  return { daily: daily.includes('/') ? daily : ['/', ...daily], order: known(NAV_SCREENS)(p.order), folded: known(NAV_FOLDABLE)(p.folded) };
}

/** The saved arrangement, or null (as shipped). One that can't be read is as shipped. */
export function navPrefs(sq: Square): NavPrefs | null {
  const raw = getSetting(sq.db, KEY);
  if (raw === null) return null;
  try {
    const v = NavBody.shape.nav.safeParse(JSON.parse(raw));
    return v.success && v.data ? clean(v.data) : null;
  } catch {
    return null;
  }
}

/** The arrangement's revision, as a browser loaded it: a hash of what is stored (QC80-4). */
export function navRev(sq: Square): string {
  return createHash('sha256').update(getSetting(sq.db, KEY) ?? '').digest('hex').slice(0, 32);
}

/**
 * Keeps an arrangement (null: back to as shipped), cleaned as it is read. One made from an arrangement that has changed
 * since (expected_rev, the revision it was made from: another tab or browser saved meanwhile) is refused (QC80-4), so it
 * never overwrites the newer one; the app reloads it and, for a fold, applies the fold to it.
 */
export function setNavPrefs(sq: Square, body: unknown): NavPrefs | null {
  const b = NavBody.safeParse(body ?? {});
  if (!b.success) {
    const i = b.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  const expected = (body as { expected_rev?: unknown }).expected_rev;
  if (expected !== undefined && typeof expected !== 'string') throw new SquareError('INVALID_REQUEST', 'expected_rev is the revision the arrangement was loaded at.');
  if (expected !== undefined && expected !== navRev(sq)) throw new SquareError('CONFLICT', 'Your navigation was changed in another tab or browser. It has been reloaded here: look again, then save.');
  if (b.data.nav === null) {
    sq.db.prepare('DELETE FROM settings WHERE k = ?').run(KEY);
    return null;
  }
  const next = clean(b.data.nav);
  setSetting(sq.db, KEY, JSON.stringify(next));
  return next;
}
