import express, { type Request, type Response, type Router } from 'express';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import { BankUnavailable } from '../bank/link.js';
import { sendRendered } from '../presence/routes.js';
import { notFound } from '../presence/presence.js';
import { PUB_PATHS, pubMethods, refuseFeedAgents } from '../shell.js';
import type { Square } from '../square.js';
import { answerRoom, inAnswer, reserveAnswer, sendBounded } from '../uploads.js';
import { dispatchView, nudgeFeedDispatch, removeDispatchToken, setDispatchConfig, storeDispatchToken } from './dispatch.js';
import { createFeed, deleteFeed, FeedPageBusy, feedDetail, holdRecord, listFeeds, previewRecord, publicPage, publishRecord, syncFeed, updateFeed, type PublicPage } from './feeds.js';

// Public Feeds (S0): the public route, GET /pub/<slug>.json, beside Presence; and the owner's settings,
// /api/v1/feeds, behind the same gate as the rest of /api/v1 (an agent's key there is refused with 403, shell.ts).

function h(fn: (req: OwnerReq, res: Response) => unknown | Promise<unknown>) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        if (e instanceof BankUnavailable) return void res.status(503).json({ error: 'UNAVAILABLE', message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'feeds api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

const PUBLIC_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'public, max-age=300, stale-while-revalidate=3600',
  'x-robots-tag': 'noindex',
  // Public data on a route that takes no credentials: any site may read it.
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'ETag',
  'cross-origin-resource-policy': 'cross-origin',
} as const;

const SLUG_FILE = /^\/pub\/([a-z0-9-]{3,40})\.json$/;

function one(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** A page of a live feed; anything else under /pub is the Square's one not-found answer (unknown, paused, deleted alike). */
export function feedPublicRouter(sq: Square): Router {
  const r = express.Router();
  r.all(PUB_PATHS, pubMethods, (req: Request, res: Response) => {
    const m = SLUG_FILE.exec(req.path);
    const sinceRaw = one(req.query.since) ?? '0';
    const limitRaw = one(req.query.limit) ?? '100';
    const page = m ? publicPage(sq, m[1]!, 0, 0) : null;
    if (!m || !page) return sendRendered(res, notFound());
    if (!/^\d{1,15}$/.test(sinceRaw) || !/^\d{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 100) {
      res.set('cache-control', 'no-store');
      return void res.status(400).json({ error: 'INVALID_REQUEST', message: 'since is a whole number from 0; limit is 1 to 100.' });
    }
    // Within the Square's bound on answers being sent (broad QC4-2, uploads.ts ANSWERS, shared with /mcp and /a2a): the
    // page's room is reserved before its entries are read (publicPage knows its size first; FEED_PAGE caps it), held
    // until the response has ended, and a reader that doesn't take it within ANSWERS.deadlineMs is cut off.
    const room = answerRoom(res);
    let found: PublicPage | null;
    try {
      found = publicPage(sq, m[1]!, Number(sinceRaw), Number(limitRaw), { reserve: (n) => inAnswer(room, () => reserveAnswer(n)) });
    } catch (e) {
      if (!(e instanceof FeedPageBusy)) throw e;
      res.set('cache-control', 'no-store').set('retry-after', '2');
      return void res.status(503).json({ error: 'BUSY', message: 'Too many answers being sent: try again in a moment.' });
    }
    if (!found) return sendRendered(res, notFound());
    const out = found;
    for (const [k, v] of Object.entries(PUBLIC_HEADERS)) res.setHeader(k, v);
    res.setHeader('etag', out.etag);
    const asked = req.get('if-none-match');
    if (asked && asked.split(',').some((t) => t.trim() === out.etag || t.trim() === '*')) return void res.status(304).end();
    res.status(200);
    inAnswer(room, () => sendBounded(res, out.body, () => ({ error: 'PAYLOAD_TOO_LARGE', message: 'That page is too large.' })));
  });
  return r;
}

export function feedRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner, sessionLive } = ownerGate(sq);
  // A schema of up to 64 KB, as a JSON string, fits.
  r.use('/api/v1/feeds', refuseFeedAgents, requireOwner, express.json({ limit: '200kb', inflate: false }), stillOwner);
  const id = (req: OwnerReq) => String(req.params.id ?? '');
  const rid = (req: OwnerReq) => String(req.params.rid ?? '');
  const confirm = (req: OwnerReq) => () => requireFresh(req.session);
  r.get('/api/v1/feeds', h(() => listFeeds(sq)));
  r.post('/api/v1/feeds', h((req) => ({ feed: createFeed(sq, req.owner!, req.body, { confirm: confirm(req) }) })));
  r.get('/api/v1/feeds/:id', h((req) => feedDetail(sq, id(req))));
  r.patch(
    '/api/v1/feeds/:id',
    h(async (req) => {
      const feed = await updateFeed(sq, req.owner!, id(req), req.body, { confirm: confirm(req), stillOwner: sessionLive(req) });
      // What the new settings publish or take back, now rather than at the worker's next pass (QC1-5).
      syncFeed(sq, feed.id).catch(() => undefined);
      // Made live: what was published while it was paused is public now (dispatch.ts, the website update).
      nudgeFeedDispatch(sq);
      return { feed };
    }),
  );
  r.delete('/api/v1/feeds/:id', h((req) => deleteFeed(sq, req.owner!, id(req))));
  // Looks at the Bank now (the screen asks when it opens), then answers as GET does.
  r.post(
    '/api/v1/feeds/:id/refresh',
    h(async (req) => {
      feedDetail(sq, id(req));
      await syncFeed(sq, id(req));
      return feedDetail(sq, id(req));
    }),
  );
  // Exactly what the public receives (the first page), also while the feed is paused.
  r.get('/api/v1/feeds/:id/public', h((req) => publicPage(sq, feedDetail(sq, id(req)).feed.slug, 0, 100, { anyState: true })!.body));
  r.get('/api/v1/feeds/:id/records/:rid', h((req) => previewRecord(sq, id(req), rid(req))));
  r.post(
    '/api/v1/feeds/:id/records/:rid/publish',
    h(async (req) => {
      const record = await publishRecord(sq, req.owner!, id(req), rid(req), req.body, { stillOwner: sessionLive(req) });
      // The website update (dispatch.ts) looks now, after the publish has returned: it never holds the publish up.
      nudgeFeedDispatch(sq);
      return { record };
    }),
  );
  r.post('/api/v1/feeds/:id/records/:rid/hold', h((req) => ({ record: holdRecord(sq, req.owner!, id(req), rid(req)) })));
  // The website update (dispatch.ts): what it starts, its GitHub token (stored, replaced or removed, never read back) and
  // the last result. Storing the token, and a new repository, workflow or branch, need a fresh proof.
  r.get('/api/v1/feeds/:id/dispatch', h((req) => dispatchView(sq, id(req))));
  r.patch('/api/v1/feeds/:id/dispatch', h((req) => setDispatchConfig(sq, req.owner!, id(req), req.body, { confirm: confirm(req), stillOwner: sessionLive(req) })));
  r.put('/api/v1/feeds/:id/dispatch/token', h((req) => storeDispatchToken(sq, req.owner!, id(req), req.body, { confirm: confirm(req), stillOwner: sessionLive(req) })));
  r.delete('/api/v1/feeds/:id/dispatch/token', h((req) => removeDispatchToken(sq, req.owner!, id(req))));
  return r;
}
