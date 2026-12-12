import express, { type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { CONSENT_COOKIE, CONSENT_SIGNED_IN_MS, type ConsentStage, type OAuthService, type PendingAuthorization } from './oauth.js';
import type { Principal } from '../principals.js';
import { consentPage, errorPage } from './pages.js';

function pageHeaders(res: Response, approval = false): void {
  // The approval form posts only to this page, and its answer redirects to the app's callback, the
  // registered, allowlisted one (oauth.ts). Browsers apply form-action to every redirect that
  // follows, and apps' callbacks redirect on, even to their own URL schemes (Grok Bots: Cursor's
  // callback hands off to the Grok Bot app), so on the approval page form-action is not set: it
  // would block that hand-off and leave the sign-in stuck. The page renders no app-supplied markup
  // (everything is escaped), so there is no injected form for form-action to stop.
  const formAction = approval ? '' : " form-action 'self';";
  res.set({
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline';${formAction} frame-ancestors 'none'; base-uri 'none'`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
}

function sendConsent(res: Response, status: number, stage: ConsentStage, pending: PendingAuthorization, principals: Principal[], error?: string): void {
  pageHeaders(res, true);
  res.status(status).type('html').send(
    consentPage({
      stage,
      requestId: pending.id,
      clientName: pending.clientName,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      scopes: pending.scopes,
      principals,
      ...(error ? { error } : {}),
    }),
  );
}

/** One cookie's value from the request (no cookie parser is installed). */
function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function sendError(res: Response, status: number, message: string): void {
  pageHeaders(res);
  res.status(status).type('html').send(errorPage(message));
}

const limiter = (windowMs: number, limit: number) =>
  rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'rate_limited' } });

export function oauthRouter(svc: OAuthService): Router {
  const r = express.Router();
  const form = express.urlencoded({ extended: false, limit: '16kb' });
  const json = express.json({ limit: '32kb' });

  r.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json(svc.authorizationServerMetadata());
  });
  r.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (_req, res) => {
    res.json(svc.protectedResourceMetadata());
  });

  r.post('/oauth/register', limiter(60 * 60 * 1000, 20), json, (req: Request, res: Response) => {
    const out = svc.register(req.body, req.ip);
    res.status(out.status).set('Cache-Control', 'no-store').json(out.body);
  });

  r.get('/oauth/authorize', limiter(15 * 60 * 1000, 60), async (req: Request, res: Response) => {
    const out = await svc.beginAuthorization(req.query as Record<string, unknown>);
    if (out.kind === 'redirect') return res.redirect(302, out.location);
    if (out.kind === 'error') return sendError(res, out.status, out.message);
    sendConsent(res, 200, out.stage, out.pending, out.principals);
  });

  r.post('/oauth/authorize', limiter(15 * 60 * 1000, 20), form, async (req: Request, res: Response) => {
    // The approval page posts only to itself. A form submitted from another site (to drive the
    // owner's browser through someone else's request) is refused. Sec-Fetch-Site is checked rather
    // than Origin, which the page's no-referrer policy turns into "null".
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    if ((site && site !== 'same-origin' && site !== 'none') || (origin && origin !== 'null' && origin !== new URL(svc.issuer).origin)) {
      return sendError(res, 403, 'This approval form must be submitted from the TensorBank page itself.');
    }
    const out = await svc.completeAuthorization(req.body ?? {}, req.ip, readCookie(req, CONSENT_COOKIE));
    if (out.kind === 'redirect') {
      res.clearCookie(CONSENT_COOKIE, { path: '/oauth/authorize' });
      return res.redirect(302, out.location);
    }
    if (out.kind === 'error') return sendError(res, out.status, out.message);
    if (out.setBrowser) {
      res.cookie(CONSENT_COOKIE, out.setBrowser, {
        httpOnly: true,
        secure: svc.issuer.startsWith('https://'),
        sameSite: 'strict',
        path: '/oauth/authorize',
        maxAge: CONSENT_SIGNED_IN_MS,
      });
    }
    sendConsent(res, out.status, out.stage, out.pending, out.principals, out.error || undefined);
  });

  r.post('/oauth/token', limiter(60 * 1000, 120), form, async (req: Request, res: Response) => {
    const out = await svc.token(req.body ?? {}, req.headers.authorization, req.ip);
    res.status(out.status).set(out.headers ?? {}).json(out.body);
  });

  r.post('/oauth/revoke', limiter(60 * 1000, 60), form, async (req: Request, res: Response) => {
    const out = await svc.revoke(req.body ?? {}, req.headers.authorization);
    res.status(out.status).json(out.body);
  });

  return r;
}
