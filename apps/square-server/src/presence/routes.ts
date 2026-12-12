import express, { type Request, type Response, type Router } from 'express';
import { SquareError } from '@tensorsquare/contracts';
import { authenticateAgentKey, getPrincipal } from '../principals.js';
import { securityHeaders } from '../headers.js';
import type { Square } from '../square.js';
import { countHit, engineOf, flushHits, notFound, render, robotsTxt, type Audience, type Doc, type Engine, type Rendered } from './presence.js';
import { afterFloor } from '../shell.js';

// The presence documents as served: the profile page, its JSON-LD, llms.txt, the signed Agent Card, the
// DID document and robots.txt. Each answers through presence.ts render(), the function the owner's "Preview as" calls,
// so what is previewed is what is served. In Stealth (or to an audience not let in) each is the Square's one not-found
// answer, the same as any address that doesn't exist (AC-S08).

/** A rendered document's own headers as sent: with its length (and nothing Express would add, such as an ETag). */
function ownHeaders(r: Rendered): Record<string, string> {
  return { ...r.headers, 'content-length': String(Buffer.byteLength(r.body)) };
}

/**
 * Every header a rendered document is served with: the Square's own (app.ts sets them on every answer), then the
 * document's. Preview as shows exactly these (QC14-8).
 */
export function finalHeaders(sq: Square, r: Rendered): Record<string, string> {
  return { ...securityHeaders(sq.config), ...ownHeaders(r) };
}

/** Sends a rendered document exactly as rendered (the 404 handler sends the not-found one the same way). */
export function sendRendered(res: Response, r: Rendered): void {
  const send = () => {
    if (res.headersSent || res.destroyed) return;
    res.status(r.status);
    for (const [k, v] of Object.entries(ownHeaders(r))) res.setHeader(k, v);
    res.end(r.body);
  };
  // A not-found answer at the same time as every other (shell.ts afterFloor, Stealth timing).
  if (r.status === 404) afterFloor(res, send);
  else send();
}

/** Who is asking, as the served routes can tell: a guest by its key, a crawler by its user agent, anyone else. */
export type Requester = { kind: 'visitor' } | { kind: 'engine'; engine: Engine | 'other' } | { kind: 'guest'; guest_id: string };

/**
 * The audience a requester is for a document: the one function both serving and Preview as use (QC13-9). A guest that
 * is no longer active is a visitor, as its key no longer authenticates; anyone else asking for the card is an agent.
 */
export function resolveAudience(sq: Square, doc: Doc, who: Requester): Audience {
  if (who.kind === 'guest') {
    const p = getPrincipal(sq.db, who.guest_id);
    if (p && p.kind === 'guest' && p.status === 'active') return { kind: 'guest', guest_id: p.id };
    return resolveAudience(sq, doc, { kind: 'visitor' });
  }
  if (who.kind === 'engine') return { kind: 'engine', engine: who.engine };
  return doc === 'card' ? { kind: 'agent' } : { kind: 'anonymous' };
}

function requesterOf(sq: Square, req: Request): Requester {
  const auth = req.get('authorization');
  if (auth?.startsWith('Bearer ')) {
    const p = authenticateAgentKey(sq.db, auth.slice(7).trim());
    if (p?.kind === 'guest') return { kind: 'guest', guest_id: p.id };
  }
  const engine = engineOf(req.get('user-agent'));
  return engine ? { kind: 'engine', engine } : { kind: 'visitor' };
}

export function audienceOf(sq: Square, req: Request, doc: Doc): Audience {
  return resolveAudience(sq, doc, requesterOf(sq, req));
}

/** The documents a Road peer is given (roads/routes.ts, /road/v1/profile). */
export const ROAD_DOCS: readonly Doc[] = ['card', 'jsonld', 'llms'];

/** Preview as a Road: what an open Road's signed profile request gets; refused for one that isn't open (QC13-9). */
export function previewForRoad(sq: Square, doc: Doc, roadId: string): Rendered {
  if (!ROAD_DOCS.includes(doc)) throw new SquareError('INVALID_REQUEST', 'A Road is given the card, the JSON-LD and llms.txt.');
  const road = sq.db.prepare('SELECT state FROM roads WHERE id = ?').get(roadId) as { state: string } | undefined;
  if (!road) throw new SquareError('NOT_FOUND', 'No such Road.');
  if (road.state !== 'open') throw new SquareError('ROAD_CLOSED', 'This Road is not open: it is given nothing.');
  return render(sq, doc, { kind: 'road', road_id: roadId });
}

const PATHS: Record<string, Doc> = {
  '/profile': 'html',
  '/profile.jsonld': 'jsonld',
  '/llms.txt': 'llms',
  '/.well-known/agent-card.json': 'card',
  '/.well-known/did.json': 'did',
};

export function presenceRouter(sq: Square): Router {
  const r = express.Router();
  // Hits are written in the background, never on a request's path (QC13-6).
  const timer = setInterval(() => flushHits(sq), 5_000);
  timer.unref();
  for (const [path, doc] of Object.entries(PATHS)) {
    // Every method, so Express never answers OPTIONS (or a 405) for these paths itself: only GET and HEAD are served,
    // everything else is the one not-found answer, as for an address that doesn't exist (QC14-3).
    r.all(path, (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return void sendRendered(res, notFound());
      const audience = audienceOf(sq, req, doc);
      const out = render(sq, doc, audience);
      sendRendered(res, out);
      countHit(sq, doc, audience, out.status === 200);
    });
  }
  r.get('/robots.txt', (_req, res) => sendRendered(res, robotsTxt(sq)));
  return r;
}
