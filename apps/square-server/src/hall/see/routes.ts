import type { Request, Router } from 'express';
import * as z from 'zod';
import { SquareError } from '@tensorsquare/contracts';
import type { Square } from '../../square.js';
import { body, h } from '../routes.js';
import { agentSheet, edgeSheet, hallMap, LAYOUT_PER_REQUEST, parseWindow, replay, resetLayout, saveLayout } from './map.js';
import { recordSeen, SEEN_KINDS, SEEN_MAX_ITEMS } from './seen.js';

// H1's owner routes (map, replay, seen), on the Hall's router: they are reached only through its gate (the Hall
// on, an agent's key refused with 403, the owner's session, the CSRF token and this Square's page on every change), and
// every input is checked here with zod. Layout changes are owner actions, in history; the seen beacon measures only.

const Id = z.string().regex(/^[A-Za-z0-9_:.-]{1,120}$/);
const Query = z.object({ window: z.string().max(4).optional(), from: Id.optional(), to: Id.optional(), id: Id.optional() }).passthrough();
const Layout = z
  .object({
    positions: z
      .array(z.object({ node: Id, x: z.number().finite().min(-10_000).max(10_000), y: z.number().finite().min(-10_000).max(10_000) }).strict())
      .min(1)
      // A request carries what moved (the Hall's 8 kB body limit holds about 80).
      .max(LAYOUT_PER_REQUEST),
  })
  .strict();
const Seen = z.object({ items: z.array(z.object({ kind: z.enum(SEEN_KINDS), id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/) }).strict()).min(1).max(SEEN_MAX_ITEMS) }).strict();

function query(req: Request) {
  const r = Query.safeParse(req.query);
  if (!r.success) throw new SquareError('INVALID_REQUEST', 'That address has something wrong in it.');
  return { window: parseWindow(r.data.window), from: r.data.from, to: r.data.to, id: r.data.id };
}

export function seeRoutes(r: Router, sq: Square): void {
  r.get('/api/v1/hall/map', h((req) => hallMap(sq, query(req).window)));
  r.get(
    '/api/v1/hall/map/edge',
    h((req) => {
      const q = query(req);
      if (!q.from || !q.to) throw new SquareError('INVALID_REQUEST', 'from and to are needed.');
      return edgeSheet(sq, q.from, q.to, q.window);
    }),
  );
  r.get(
    '/api/v1/hall/map/agent',
    h((req) => {
      const q = query(req);
      if (!q.id) throw new SquareError('INVALID_REQUEST', 'id is needed.');
      return agentSheet(sq, q.id, q.window);
    }),
  );
  r.get('/api/v1/hall/replay', h((req) => replay(sq, query(req).window)));
  r.put('/api/v1/hall/layout', h((req) => saveLayout(sq, req.owner!, body(Layout, req).positions)));
  r.delete('/api/v1/hall/layout', h((req) => resetLayout(sq, req.owner!)));
  // The same answer whatever was recorded (QC-h1-16): a beacon never tells whether an id is waiting.
  r.post(
    '/api/v1/hall/seen',
    h((req) => {
      recordSeen(sq.db, sq.now(), body(Seen, req).items);
      return { ok: true };
    }),
  );
}
