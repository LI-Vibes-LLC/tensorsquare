import express, { type Request, type Response, type Router } from 'express';
import { httpStatusFor, isSquareError } from '@tensorsquare/contracts';
import { ownerGate, type OwnerReq } from '../api.js';
import { requireFresh } from '../auth/sessions.js';
import { refuseFeedAgents } from '../shell.js';
import type { Square } from '../square.js';
import { createHelper, helperFor, helperRuns, helperStillLive, listHelpers, reportRun, revokeHelper, waiting } from './helper.js';
import { getSetting } from '../db.js';
import { acceptUpload } from '../plan/routes.js';
import { PLAN, planGen } from '../plan/status.js';

// The desktop helper (S8): the owner's routes (/api/v1/helpers: make a helper key, revoke it, see its runs), and the
// helper's own (/api/helper/v1: what is waiting, as counts; a run started or ended), with its tshp_ key as a bearer.

function h<R extends Request>(fn: (req: R, res: Response) => unknown) {
  return (req: R, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'helper api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

export function helperRouter(sq: Square): Router {
  const r = express.Router();
  const { requireOwner, stillOwner } = ownerGate(sq);
  r.use('/api/v1/helpers', refuseFeedAgents, requireOwner, express.json({ limit: '8kb', inflate: false }), stillOwner);
  r.get('/api/v1/helpers', h<OwnerReq>(() => ({ helpers: listHelpers(sq), runs: helperRuns(sq), public_url: sq.config.publicUrl })));
  r.post('/api/v1/helpers', h<OwnerReq>((req) => createHelper(sq, req.owner!, req.body, { confirm: () => requireFresh(req.session) })));
  r.delete('/api/v1/helpers/:id', h<OwnerReq>((req) => revokeHelper(sq, req.owner!, String(req.params.id ?? ''))));

  // The helper's side: its key, nothing else (no cookie, no owner session).
  r.use('/api/helper/v1', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const auth = req.get('authorization') ?? '';
    const helper = helperFor(sq, auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined);
    if (!helper) return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'That helper key isn’t valid here (revoked, or for another Square).' });
    res.locals.helper = helper;
    next();
  });
  // The ChatGPT plan (B2): what the helper's plan-signin needs to sign in on the owner's computer (OpenAI's sign-in
  // address and the issued client id, never a token), and the sign-in attempt the owner started on the card for it: a
  // helper key alone never hands the Square an account (QC-b2-5). The first helper to ask is bound to the attempt.
  r.get(
    '/api/helper/v1/plan',
    h((_req, res) => {
      const me = (res.locals.helper as { id: string }).id;
      const a = sq.db.prepare("SELECT id FROM plan_attempts WHERE route = 'import' AND state = 'awaiting_upload' AND gen = ? AND expires_ms > ? AND (helper_id IS NULL OR helper_id = ?) ORDER BY created_ms DESC LIMIT 1").get(planGen(sq), sq.now(), me) as { id: string } | undefined;
      if (a) sq.db.prepare('UPDATE plan_attempts SET helper_id = ? WHERE id = ? AND helper_id IS NULL').run(me, a.id);
      return { auth_url: sq.config.plan.authUrl, client_id: getSetting(sq.db, PLAN.clientId), attempt: a?.id ?? null };
    }),
  );
  // Tokens are larger than the helper's other bodies, so this one route has its own limit; the key is checked again
  // once the body is in. Taken once, for the attempt bound to this helper; the worker refreshes it at once.
  r.post(
    '/api/helper/v1/plan/credentials',
    express.json({ limit: '48kb', inflate: false }),
    (_req, res, next) => (helperStillLive(sq, res.locals.helper) ? next() : void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'That helper key isn’t valid here (revoked, or for another Square).' })),
    h((req, res) => acceptUpload(sq, req.body, { helper: (res.locals.helper as { id: string }).id, actor: sq.ownerId() })),
  );
  r.use('/api/helper/v1', express.json({ limit: '2kb', inflate: false }), (_req, res, next) => {
    // The key again, now that the body is in (QC1-4): one revoked while its body was still arriving gets nothing.
    if (!helperStillLive(sq, res.locals.helper)) return void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'That helper key isn’t valid here (revoked, or for another Square).' });
    next();
  });
  r.get('/api/helper/v1/waiting', h((_req, res) => waiting(sq, res.locals.helper)));
  r.post('/api/helper/v1/runs', h((req, res) => reportRun(sq, res.locals.helper, req.body)));
  return r;
}
