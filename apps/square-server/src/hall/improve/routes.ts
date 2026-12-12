import type { Request, Router } from 'express';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import { requireFresh } from '../../auth/sessions.js';
import type { Square } from '../../square.js';
import { body, h } from '../routes.js';
import { actOnSuggestion, getSuggestion, listSuggestions } from './suggestions.js';

// H6's owner routes (suggestions: apply, undo, snooze, never; and the bench), on the Hall's router: only
// through its gate (the Hall on, the owner's session, an agent's key refused with 403, the CSRF token and this Square's
// page on every change). No agent can apply anything: there is no other way in (H-1). Raising something asks the owner to
// confirm it is them (requireFresh, H-3).

// A page's cursor is the last card's place in the tab's whole order: layer, change time, id (QC-h6-18).
const Query = z
  .object({
    state: z.enum(['new', 'applied', 'snoozed', 'never']).optional(),
    finding: z.string().regex(/^hfd_[0-9a-z]{9}[0-9a-f]{16}$/).optional(),
    limit: z.string().regex(/^\d{1,3}$/).transform(Number).optional(),
    before: z.string().regex(/^[1-8]\.\d{1,15}\.hsg_[0-9a-z]{9}[0-9a-f]{16}$/).optional(),
  })
  .strict();
const Act = z.object({ act: z.enum(['apply', 'undo', 'snooze', 'never', 'bench']) }).strict();
const ID = /^hsg_[0-9a-z]{9}[0-9a-f]{16}$/;
const param = (req: Request) => String(req.params.id ?? '');

export function improveRoutes(r: Router, sq: Square): void {
  r.get(
    '/api/v1/hall/suggestions',
    h((req) => {
      const q = Query.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'That address has something wrong in it.');
      return listSuggestions(sq, q.data);
    }),
  );
  r.get(
    '/api/v1/hall/suggestions/:id',
    h((req) => {
      const s = ID.test(param(req)) ? getSuggestion(sq, param(req)) : null;
      if (!s) throw new SquareError('NOT_FOUND', 'There is no such suggestion.');
      return { suggestion: s };
    }),
  );
  r.post(
    '/api/v1/hall/suggestions/:id',
    h((req) => {
      if (!ID.test(param(req))) throw new SquareError('NOT_FOUND', 'There is no such suggestion.');
      return { suggestion: actOnSuggestion(sq, req.owner!, param(req), body(Act, req).act, { confirm: () => requireFresh(req.session) }) };
    }),
  );
}
