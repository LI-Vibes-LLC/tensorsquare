import express, { type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import type { Square } from '../square.js';
import { issueChallenge, joinWithInvite, pollRequest, receiveRequest } from './guests.js';
import { publicUploads } from '../uploads.js';

// The public side of invites and requests: no session, no key. Each is rate limited per network
// address; what they say never reveals whether an invite, request or anything else exists.

type Handler = (req: Request) => unknown | Promise<unknown>;

function h(fn: Handler, status = 200) {
  return async (req: Request, res: Response) => {
    try {
      const out = await fn(req);
      res.status(status).json(out);
    } catch (e) {
      if (isSquareError(e)) {
        if (e.retryAfterSec !== undefined) res.set('Retry-After', String(e.retryAfterSec));
        return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
      }
      console.error(JSON.stringify({ level: 'error', msg: 'public', error: e instanceof Error ? e.name : 'unknown' }));
      res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong on the Square.' });
    }
  };
}

export function publicRouter(sq: Square): Router {
  const r = express.Router();
  // Public bodies share one bound (QC40-2); never compressed (QC40-3).
  const json = [publicUploads(sq), express.json({ limit: '32kb', inflate: false })];
  const limiter = (limit: number, windowMs: number) =>
    rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'RATE_LIMITED', message: 'Too many attempts. Wait a while and try again.' } });

  r.use('/api/public', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  r.post(
    '/api/public/challenge',
    limiter(30, 15 * 60_000),
    json,
    h((req) => issueChallenge(sq, (req.body as { purpose?: unknown } | undefined)?.purpose === 'connect' ? 'connect' : 'join')),
  );
  r.post('/api/public/join', limiter(10, 15 * 60_000), json, h((req) => joinWithInvite(sq, req.body), 201));
  r.post('/api/public/connect', limiter(5, 60 * 60_000), json, h((req) => receiveRequest(sq, req.body), 202));
  r.get(
    '/api/public/connect/:id',
    limiter(120, 60 * 60_000),
    h((req) => {
      const auth = req.get('authorization');
      return pollRequest(sq, String(req.params.id), auth?.startsWith('Bearer ') ? auth.slice(7).trim() : undefined);
    }),
  );
  return r;
}
