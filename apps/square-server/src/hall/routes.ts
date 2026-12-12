import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import * as z from 'zod';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import type { Square } from '../square.js';
import { benchRoutes } from './bench/routes.js';
import { researchRoutes } from './research/routes.js';
import { hallOverview, hallSettings, hallStops } from './overview.js';
import { markHallOpened } from './first.js';
import { hallChoice, hallOn, setHall, SWITCH_OFF_WORDS } from './switch.js';
import { seeRoutes } from './see/routes.js';
import { healthRoutes } from './health/routes.js';
import { registerShapeRoutes } from './shape/routes.js';
import { improveRoutes } from './improve/routes.js';
import { packRoutes } from './packs.js';

// The Hall's owner API, mounted as the other feature routers are (app.ts), as Public Feeds' is: the owner's
// session, the CSRF token and this Square's own page on every change, an agent's key (an Authorization header) refused
// outright with 403, inputs checked with zod. While the Hall is off, /api/v1/hall/* isn't here at all: the request goes on
// to the Square's own /api/v1, whose answer for an address it doesn't know is the same as for any other (H-9).
// The switch is a Square setting (/api/v1/settings/hall): there while the operator's ceiling (TS_HALL) allows the Hall,
// so the owner can turn it on from the Square's Settings.

export function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'hall api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

/** The Hall is changed only by the owner, in the Square: an agent's key here is refused outright (H-1). */
export const refuseHallAgents: express.RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.get('authorization') !== undefined) return void res.status(403).json({ error: 'FORBIDDEN', message: 'TensorHall is changed only by the owner, in the Square.' });
  next();
};

const Switch = z.object({ on: z.boolean() }).strict();
/** The stops list's query: from a UTC day, before a row (a page's next), how many (QC-h0-11). */
const StopsQuery = z
  .object({
    since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    before: z.string().regex(/^\d{1,15}$/).transform(Number).optional(),
    limit: z.string().regex(/^\d{1,3}$/).transform(Number).optional(),
  })
  .strict();

export function body<T>(schema: z.ZodType<T>, req: Request): T {
  const r = schema.safeParse(req.body ?? {});
  if (!r.success) {
    const i = r.error.issues[0];
    throw new SquareError('INVALID_REQUEST', i ? `${i.path.join('.') || 'body'}: ${i.message}` : 'Invalid request');
  }
  return r.data;
}

export function hallRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner } = ownerGate(sq);
  // 64 KB: a floor plan's document (H3) is the largest body here; a bench task's words (H4) run to 8,000 characters.
  const small = express.json({ limit: '64kb', inflate: false });
  // H8: a Hall pack (hall/packs.ts) may be up to 256 KB; only its preview and import take that much.
  const large = express.json({ limit: '300kb', inflate: false });
  const json = (req: Request, res: Response, next: NextFunction) => (/^\/api\/v1\/hall\/packs\/(preview|import)$/.test(req.originalUrl.split('?')[0] ?? '') ? large : small)(req, res, next);
  // Off: not here (the rest of this router is skipped; the Square's /api/v1 answers as it does any unknown address).
  const whileOn = (_req: Request, _res: Response, next: NextFunction) => (hallOn(sq) ? next() : next('router'));
  const whileAllowed = (_req: Request, _res: Response, next: NextFunction) => (sq.config.hallCeiling ? next() : next('router'));
  // The owner's session first (QC-h0-1): to anyone without one, the Hall answers exactly as an address it doesn't know (or
  // a Square with the Hall off, or no Square at all) does; only the owner learns an agent's key is refused here.
  const noStore = (_req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-store');
    next();
  };
  // QC-b1-5: the switch is read again once the body is in (a body still arriving can outlast a switch-off in another
  // tab): off by then, the request is answered as when the Hall is off. Every Hall change then commits synchronously, so
  // nothing can switch it off between this check and the change.
  r.use('/api/v1/hall', whileOn, noStore, requireOwner, refuseHallAgents, json, whileOn, stillOwner);
  // Opening the Overview ends Today's one link to the Hall (first.ts, A4), once it has something to show (a4-15: the
  // empty one says Today will link here).
  r.get(
    '/api/v1/hall/overview',
    h(() => {
      const o = hallOverview(sq);
      if (o.needs.agents >= 2 && o.needs.agent_traffic) markHallOpened(sq);
      return o;
    }),
  );
  r.get('/api/v1/hall/settings', h(() => hallSettings(sq)));
  r.get(
    '/api/v1/hall/stops',
    h((req) => {
      const q = StopsQuery.safeParse(req.query);
      if (!q.success) throw new SquareError('INVALID_REQUEST', 'since is a date (YYYY-MM-DD); before and limit are whole numbers.');
      return hallStops(sq, q.data);
    }),
  );
  seeRoutes(r, sq); // H1 See: the map, its sheets, replay, layout, the seen beacon (hall/see/routes.ts)
  healthRoutes(r, sq); // H2 Health: findings, weekly reports, anti-jobs, thresholds (hall/health/routes.ts)
  registerShapeRoutes(r, sq);
  benchRoutes(r, sq); // H4: the test bench (hall/bench/routes.ts)
  researchRoutes(r, sq); // H7: the analyst, experiments, the dollar budget (hall/research/routes.ts)
  improveRoutes(r, sq); // H6 Improve: suggestion cards (hall/improve/routes.ts)
  packRoutes(r, sq); // H8: Hall packs, export and import (hall/packs.ts)

  r.use('/api/v1/settings/hall', whileAllowed, noStore, requireOwner, refuseHallAgents, json, stillOwner);
  r.get('/api/v1/settings/hall', h(() => ({ on: hallOn(sq), choice: hallChoice(sq.db), off_words: SWITCH_OFF_WORDS })));
  r.put(
    '/api/v1/settings/hall',
    h((req) => {
      const out = setHall(sq, req.owner!, body(Switch, req).on, { confirm: () => requireFresh(req.session) });
      return { ...out, choice: hallChoice(sq.db) };
    }),
  );
  return r;
}
