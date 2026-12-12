import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting } from '../../db.js';
import type { Principal } from '../../principals.js';
import type { Square } from '../../square.js';
import { DOLLAR_BUDGET } from '../budget.js';

// The owner's dollar budget (H-13): unset, nothing that costs dollars runs (admit() refuses it).
// Setting one, or raising either figure, needs a fresh confirmation; lowering it or clearing it doesn't (restrictive:
// applied first, logged after). Fixed ceilings [P]: $100 a night and $1,000 a month. Nothing in the Hall spends dollars yet
// (no server model calls; model calls are refused inside test runs): the budget is the gate they will pass through.

export const DOLLAR_CEILINGS = { night_cents: 10_000, month_cents: 100_000 } as const;
const Body = z
  .object({ night_cents: z.number().int().min(0).max(DOLLAR_CEILINGS.night_cents), month_cents: z.number().int().min(0).max(DOLLAR_CEILINGS.month_cents) })
  .strict()
  .refine((b) => b.night_cents <= b.month_cents, 'A night can’t allow more than the month.');
const SetBody = z.object({ budget: Body.nullable() }).strict();

export function dollarBudgetOf(sq: Square): { night_cents: number; month_cents: number } | null {
  const raw = getSetting(sq.db, DOLLAR_BUDGET);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { night_cents: number; month_cents: number };
    return Number.isInteger(v.night_cents) && Number.isInteger(v.month_cents) ? v : null;
  } catch {
    return null;
  }
}

export function setDollarBudget(sq: Square, owner: Principal, raw: unknown, opts: { confirm: () => void }): { budget: { night_cents: number; month_cents: number } | null } {
  const r = SetBody.safeParse(raw ?? {});
  if (!r.success) throw new SquareError('INVALID_REQUEST', r.error.issues[0]?.message ?? `A dollar budget is cents a night (at most ${DOLLAR_CEILINGS.night_cents}) and a month (at most ${DOLLAR_CEILINGS.month_cents}), or none.`);
  const was = dollarBudgetOf(sq);
  const next = r.data.budget;
  const raises = next !== null && (was === null || next.night_cents > was.night_cents || next.month_cents > was.month_cents);
  if (raises) {
    opts.confirm();
    sq.db
      .transaction(() => {
        // A widening: not while history is behind (QC-h7-3).
        sq.assertMayExpand();
        sq.log({ type: 'hall.dollar_budget_set', actor: owner.id, chain: [owner.id], subject: null, payload: { budget: next } });
        setSetting(sq.db, DOLLAR_BUDGET, JSON.stringify(next));
      })
      .immediate();
  } else {
    setSetting(sq.db, DOLLAR_BUDGET, next ? JSON.stringify(next) : '');
    sq.logAfterRestrictive({ type: 'hall.dollar_budget_set', actor: owner.id, chain: [owner.id], subject: null, payload: { budget: next } });
  }
  return { budget: next };
}
