import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { httpStatusFor, isSquareError, SquareError } from '@tensorsquare/contracts';
import { z } from 'zod';
import { ownerGate, type OwnerReq } from '../api.js';
import type { Square } from '../square.js';
import { listIntegrations } from './integrations.js';
import { publicUploads } from '../uploads.js';
import { requireFresh } from '../auth/sessions.js';
import { freshProof } from '../principals.js';
import {
  authorizationServerMetadata,
  beginAuthorization,
  decideRequest,
  describeRequest,
  dismissNewViaSignIn,
  newViaSignIn,
  exchangeToken,
  listClients,
  listGrants,
  OAuthTokenError,
  oauthEnabled,
  protectedResourceMetadata,
  registerClient,
  removeClient,
  revokeGrant,
  revokeToken,
  setOAuthEnabled,
} from './oauth.js';

// Sign-in for apps (oauth/oauth.ts): the discovery documents and /oauth/* while it's on (else the one not-found
// answer, below), and the owner's side under /api/v1/apps.

const limiter = (windowMs: number, limit: number) => rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'temporarily_unavailable' } });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function errorPage(res: Response, message: string): void {
  res
    .status(400)
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(`<!doctype html><meta charset="utf-8"><title>Sign-in not possible</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto"><h1>Sign-in not possible</h1><p>${escapeHtml(message)}</p><p>Nothing was shared. Close this page and start again from the app.</p></body>`);
}

function owner(fn: (req: OwnerReq, res: Response) => unknown) {
  return (req: OwnerReq, res: Response) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then((out) => {
        if (!res.headersSent && out !== undefined) res.json(out);
      })
      .catch((e: unknown) => {
        if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: e.code, message: e.message });
        console.error(JSON.stringify({ level: 'error', msg: 'oauth api', error: e instanceof Error ? e.name : 'unknown' }));
        res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong.' });
      });
  };
}

export function oauthRouter(sq: Square): Router {
  const r = express.Router();
  // Off: these addresses don't exist (the catch-all not-found answer, AC-S08).
  const on = (_req: Request, res: Response, next: NextFunction) => {
    if (!oauthEnabled(sq)) return void next('router');
    res.set('Cache-Control', 'no-store');
    next();
  };
  const publicSide = express.Router();
  publicSide.use(on);
  publicSide.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => void res.json(protectedResourceMetadata(sq)));
  publicSide.get('/.well-known/oauth-authorization-server', (_req, res) => void res.json(authorizationServerMetadata(sq)));
  publicSide.post('/oauth/register', limiter(60 * 60 * 1000, 20), publicUploads(sq), express.json({ limit: '16kb', inflate: false }), (req, res) => {
    try {
      res.status(201).json(registerClient(sq, req.body));
    } catch (e) {
      const msg = isSquareError(e) ? e.message : 'invalid_client_metadata';
      res.status(isSquareError(e) && e.code === 'RATE_LIMITED' ? 429 : 400).json({ error: msg.startsWith('invalid_') ? msg : 'invalid_client_metadata', error_description: msg });
    }
  });
  publicSide.get('/oauth/authorize', limiter(60 * 1000, 30), (req, res) => {
    void beginAuthorization(sq, req.query as Record<string, unknown>)
      .then((out) => {
        if (out.kind === 'error') return errorPage(res, out.message);
        if (out.kind === 'redirect') return void res.redirect(302, out.to);
        // The owner answers on this Square's own page (apps/web OAuthConsent), signed in as usual.
        res.redirect(302, `/oauth/consent?request=${encodeURIComponent(out.requestId)}`);
      })
      .catch(() => errorPage(res, 'Something went wrong.'));
  });
  const gate = publicUploads(sq);
  const form = express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 20, inflate: false });
  publicSide.post('/oauth/token', limiter(60 * 1000, 60), gate, form, (req, res) => {
    try {
      res.set('Pragma', 'no-cache').json(exchangeToken(sq, (req.body ?? {}) as Record<string, unknown>));
    } catch (e) {
      if (e instanceof OAuthTokenError) return void res.status(e.status).json({ error: e.error });
      if (isSquareError(e)) return void res.status(httpStatusFor(e.code)).json({ error: 'temporarily_unavailable' });
      console.error(JSON.stringify({ level: 'error', msg: 'oauth token', error: e instanceof Error ? e.name : 'unknown' }));
      res.status(500).json({ error: 'server_error' });
    }
  });
  publicSide.post('/oauth/revoke', limiter(60 * 1000, 60), gate, form, (req, res) => {
    revokeToken(sq, (req.body ?? {}) as Record<string, unknown>);
    res.status(200).end();
  });
  r.use(publicSide);

  // The owner's side.
  const { requireOwner, stillOwner } = ownerGate(sq);
  r.use('/api/v1/apps', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  }, requireOwner, express.json({ limit: '8kb', inflate: false }), stillOwner);
  r.get('/api/v1/apps', owner(() => ({ enabled: oauthEnabled(sq), grants: listGrants(sq), clients: listClients(sq), new: newViaSignIn(sq) })));
  r.delete('/api/v1/apps/clients/:id', owner((req) => removeClient(sq, req.owner!, String(req.params.id ?? ''))));
  r.get('/api/v1/apps/integrations', owner(() => listIntegrations(sq)));
  r.put(
    '/api/v1/apps',
    owner((req) => {
      const p = z.object({ enabled: z.boolean() }).safeParse(req.body);
      if (!p.success) throw new SquareError('INVALID_REQUEST', 'enabled: true or false.');
      return setOAuthEnabled(sq, req.owner!, p.data.enabled);
    }),
  );
  r.get('/api/v1/apps/requests/:id', owner((req) => describeRequest(sq, String(req.params.id ?? ''))));
  // Today's note of agents made on the sign-in page (S2), dismissed.
  r.post('/api/v1/apps/new/dismiss', owner((req) => dismissNewViaSignIn(sq, req.body)));
  r.post(
    '/api/v1/apps/requests/:id',
    owner(async (req) => {
      const out = decideRequest(sq, req.owner!, String(req.params.id ?? ''), req.body, { proof: freshProof(() => requireFresh(req.session)) });
      // An agent made here is known to TensorBank before the app first asks for its tools (QC1-4 of S2).
      if (req.body && typeof req.body === 'object' && 'new' in req.body) await sq.bank?.syncPrincipals(sq.db).catch(() => undefined);
      return out;
    }),
  );
  r.delete(
    '/api/v1/apps/grants/:id',
    owner((req) => {
      if (!revokeGrant(sq, String(req.params.id ?? ''), 'revoked by the owner', req.owner!.id)) throw new SquareError('NOT_FOUND', 'No such sign-in.');
      return { revoked: true };
    }),
  );
  r.use('/api/v1/apps', () => {
    throw new SquareError('NOT_FOUND', 'Not found.');
  });
  return r;
}
