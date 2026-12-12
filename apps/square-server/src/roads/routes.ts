import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import type { Square } from '../square.js';
import { uploadGate } from '../uploads.js';
import { SIGNATURE_WINDOW_SEC, SignatureError, signResponse, verifyRequest } from './httpsig.js';
import { render } from '../presence/presence.js';
import { getRoad, receiveAccept, receiveIntroduction, receiveMessage, receivePropose, receiveState, rosterForPeer, type RoadRow } from './roads.js';

// The Road protocol's endpoints (/road/v1/…): what another Square calls. Every request is signed (RFC 9421) by that
// Square's key: the one pinned for the Road it names, or, to propose a Road, the one it presents (pinned from then on).
// The signature covers the body as received and this Square's own URL for the endpoint; each nonce is good once. Nothing
// here trusts where a request comes from (another Square on this host is just another Square).

const ID = /^[a-z]{3}_[0-9a-z]{26}$/;

export function roadRouter(sq: Square): Router {
  const r = express.Router();
  // Room for a 64 KB message however its text escapes in JSON (up to six bytes a character); the text itself is
  // checked against the message limit (QC10-14).
  const rawBody = express.raw({ type: () => true, limit: '512kb', inflate: false });
  r.use('/road/v1', rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'RATE_LIMITED', message: 'Too many requests.' } }));

  const useNonce = (nonce: string, keyid: string): boolean => {
    const now = sq.now();
    if (Math.random() < 0.02) sq.db.prepare('DELETE FROM road_nonces WHERE expires_ms <= ?').run(now);
    return sq.db.prepare('INSERT OR IGNORE INTO road_nonces (keyid, nonce, expires_ms) VALUES (?, ?, ?)').run(keyid, nonce, now + 2 * SIGNATURE_WINDOW_SEC * 1000).changes === 1;
  };

  /** Verifies the request and parses its body; the Road is the one the body names, by its id here. */
  const signed = (req: Request, opts: { firstContact?: boolean } = {}): { body: Record<string, unknown>; road: RoadRow | null; signer: string } => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new SignatureError('body');
    }
    if (!body || typeof body !== 'object') throw new SignatureError('body');
    const road = !opts.firstContact && typeof body.road_id === 'string' && ID.test(body.road_id) ? (getRoad(sq, body.road_id) ?? null) : null;
    if (!opts.firstContact && !road) throw new SignatureError('road');
    const by = verifyRequest(
      { method: req.method, targetUri: `${sq.config.publicUrl}${req.originalUrl}`, body: buf, headers: { signatureInput: req.get('signature-input'), signature: req.get('signature'), contentDigest: req.get('content-digest') } },
      Math.floor(Date.now() / 1000),
      (keyid) => (opts.firstContact ? keyid.slice('ed25519:'.length) : road!.peer_key),
      useNonce,
    );
    return { body, road, signer: by.keyid.slice('ed25519:'.length) };
  };

  // Every answer is signed by this Square, bound to the request it answers (its nonce and URL), so the caller can tell it
  // from a stand-in at the same address (QC10-7).
  const reply = (req: Request, res: Response, status: number, payload: unknown) => {
    const body = JSON.stringify(payload);
    const nonce = /nonce="([^"]+)"/.exec(req.get('signature-input') ?? '')?.[1] ?? '';
    res.status(status).set({ 'Cache-Control': 'no-store', 'content-type': 'application/json', ...signResponse(sq.identity, status, body, nonce, `${sq.config.publicUrl}${req.originalUrl}`) }).send(body);
  };
  // Before any body is read (QC39-4): the request must carry a signature, by a Square this one has a Road with (or, to
  // propose one, any key), and bodies being read are bounded (uploads.ts) per key and in all, each within a deadline.
  // The signature itself is checked once the body is in (signed(), below).
  const KEYID = /keyid="ed25519:([A-Za-z0-9_-]{43})"/;
  const knownPeer = sq.db.prepare('SELECT 1 FROM roads WHERE peer_key = ? LIMIT 1');
  const signedBy = (firstContact: boolean) => (req: Request, res: Response, next: NextFunction) => {
    const k = KEYID.exec(req.get('signature-input') ?? '')?.[1];
    if (!k || !req.get('signature') || !req.get('content-digest') || (!firstContact && !knownPeer.get(k))) {
      return reply(req, res, 401, { error: 'UNAUTHENTICATED', message: 'The request isn’t signed by a Square this one knows.' });
    }
    res.locals.roadKey = k;
    next();
  };
  const roadUploads = uploadGate((_req, res) => (res.locals.roadKey as string | undefined) ?? null);
  const raw = [signedBy(false), roadUploads, rawBody];
  const rawFirst = [signedBy(true), roadUploads, rawBody];
  const h = (fn: (req: Request) => unknown) => async (req: Request, res: Response) => {
    try {
      reply(req, res, 200, await fn(req));
    } catch (e) {
      // A bad signature, an unknown Road or a key that isn't the pinned one look the same.
      if (e instanceof SignatureError) return reply(req, res, 401, { error: 'UNAUTHENTICATED', message: 'The request isn’t signed by a Square this one knows.' });
      if (isSquareError(e)) {
        if (e.retryAfterSec !== undefined) res.set('Retry-After', String(e.retryAfterSec));
        return reply(req, res, httpStatusFor(e.code), { error: e.code, message: e.message });
      }
      console.error(JSON.stringify({ level: 'error', msg: 'road', error: e instanceof Error ? e.name : 'unknown' }));
      reply(req, res, 500, { error: 'INTERNAL', message: 'Something went wrong on the Square.' });
    }
  };

  r.post(
    '/road/v1/propose',
    rawFirst,
    h((req) => {
      const { body, signer } = signed(req, { firstContact: true });
      return receivePropose(sq, body, signer);
    }),
  );
  // Everything else is over a Road that exists here (and isn't closed), signed by its pinned key.
  const over = (fn: (road: RoadRow, body: Record<string, unknown>) => unknown) =>
    h((req) => {
      const { body, road } = signed(req);
      // (Only a Square holding the pinned key learns that the Road is closed.)
      if (road!.state === 'closed') throw new SquareError('ROAD_CLOSED', 'This Road is closed.');
      // A Road brought back by a restore admits nothing, of any kind, until it is paired again (class R1).
      if (road!.state === 'held') throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
      return fn(road!, body);
    });
  r.post('/road/v1/accept', raw, over((road, body) => receiveAccept(sq, road, body)));
  r.post('/road/v1/state', raw, over((road, body) => receiveState(sq, road, body)));
  // Proves this Square holds the pinned key before the other sends it anything it shouldn't give a stand-in (QC10-7).
  r.post('/road/v1/ping', raw, over(() => ({ ok: true })));
  r.post('/road/v1/roster', raw, over((road) => rosterForPeer(sq, road)));
  r.post('/road/v1/messages', raw, over((road, body) => receiveMessage(sq, road, body)));
  r.post('/road/v1/introduce', raw, over((road, body) => receiveIntroduction(sq, road, body)));
  // This Square's profile as a Road peer sees it (Public and Roads fields), from the same render as Preview as.
  r.post(
    '/road/v1/profile',
    raw,
    over((road) => {
      if (road.state !== 'open') throw new SquareError('ROAD_CLOSED', 'This Road is not open.');
      const a = { kind: 'road' as const, road_id: road.id };
      return { card: render(sq, 'card', a).body, jsonld: render(sq, 'jsonld', a).body, llms: render(sq, 'llms', a).body };
    }),
  );
  return r;
}
