import fs from 'node:fs';
import path from 'node:path';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { CHALLENGE_SEC, isAuthenticationAnswer, NOT_UNDERSTOOD, SIGN_IN_FAILED } from './auth/passkeys.js';
import { uploadGate } from './uploads.js';
import { serveSetupText } from './help/setup-text.js';
import { serveHelperScript } from './helper/script.js';
import express, { type Router } from 'express';
import { NOT_FOUND_BODY, NOT_FOUND_HEADERS } from '@tensorsquare/contracts';

// The owner's app shell: everything a Square serves to someone not signed in that isn't a document or an API answer.
// The owner's web app (its files, and its page at the app's own addresses), the Bank's web app likewise, /setup, and
// /healthz. Shared by the Square (app.ts) and the host's gateway (apps/gateway), which serves it, from the same code,
// for hosts it doesn't serve (QC33-5): a Square's address and an address that is no Square answer alike until someone
// signs in. Nothing here depends on the Square: no handle, no owner, no settings.

/** The Bank's screens, under /bank (bank/proxy.ts serves its API). */
export const BANK_SCREENS = /^\/bank(?:\/(?:capture|overview|ask|library|review|commitments|people|voice|watching|sources|docpress|import|graph|projects|connections|agents|access|operations|evals|settings|setup)(?:\/[A-Za-z0-9_-]+)*)?\/?$/;
/** The owner app's own addresses. */
export const APP_SCREENS = /^\/(?:|conversations|work(?:\/[A-Za-z0-9_-]+)*|agents(?:\/[A-Za-z0-9_-]+)*|connections(?:\/[A-Za-z0-9_-]+)*|invites|roads|presence|activity|schedules|settings|enter-secret|oauth\/google|setup|confirm|publish(?:\/[A-Za-z0-9_-]+)*|cards\/[A-Za-z0-9_-]+|handoffs(?:\/[A-Za-z0-9_-]+)?|changes)\/?$/;

/**
 * TensorHall's screens (H0), part of the owner's app but served by the Square itself (app.ts) only while its Hall is on
 * and the owner is signed in: never here, so an address that is no Square answers them as a Square with the Hall off does.
 */
export const HALL_SCREENS = /^\/hall(?:\/[A-Za-z0-9_-]+)*\/?$/;

/** robots.txt in Stealth (presence.ts robotsTxt). */
export const STEALTH_ROBOTS = 'User-agent: *\nDisallow: /\n';

/** GET /api/v1/session to someone not signed in (api.ts): nothing about the Square (QC33-5). */
export const SIGNED_OUT_SESSION = { authenticated: false, owner_exists: null, username: null, csrf: null, handle: null } as const;

export function ownerShell(opts: { webDir: string | null; bankWebDir: string | null }): Router {
  const r = express.Router();
  r.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  // The Bank's capture page keeps its opener (QC67-5, as TensorBank's own admin app does, QC398-4): the clipper on the page
  // being captured sends it the text by message, and the page takes that one message from its opener only. Every other
  // page stays isolated. Here, for the Square and the gateway's unknown hosts alike (AC-S08).
  r.get(/^\/bank\/capture\/?$/, (_req, res, next) => {
    res.set('cross-origin-opener-policy', 'unsafe-none');
    next();
  });
  // The Bank's web app (built with --base /bank/): its files, and index.html for its screens' addresses. Any other
  // address under /bank is the one not-found answer, as everywhere (QC14-6).
  const bankIndex = opts.bankWebDir ? path.join(opts.bankWebDir, 'index.html') : null;
  if (opts.bankWebDir && bankIndex && fs.existsSync(bankIndex)) {
    r.use('/bank/assets', express.static(path.join(opts.bankWebDir, 'assets'), { immutable: true, maxAge: '365d', index: false, fallthrough: false }));
    r.use('/bank', express.static(opts.bankWebDir, { index: false, maxAge: '1h' }));
    r.get(BANK_SCREENS, (_req, res) => {
      res.set('Cache-Control', 'no-cache').type('html').send(fs.readFileSync(bankIndex));
    });
  }
  // The owner's app: its files, and the page at its own addresses only (QC13-7); /setup always (QC33-5: whether a Square
  // has an owner isn't told; a setup link that can't be used says so on the page). Without a Bank, its screens' addresses
  // get this page too (its placeholder).
  if (opts.webDir && fs.existsSync(path.join(opts.webDir, 'index.html'))) {
    r.use(express.static(opts.webDir, { index: false, maxAge: '1h', setHeaders: (res, file) => (file.endsWith('index.html') || file.endsWith('sw.js') ? res.set('Cache-Control', 'no-cache') : undefined) }));
    const index = fs.readFileSync(path.join(opts.webDir, 'index.html'));
    r.get([APP_SCREENS, BANK_SCREENS], (_req, res) => {
      res.set('Cache-Control', 'no-cache').type('html').send(index);
    });
  }
  return r;
}

/**
 * The last handlers: the one not-found answer (AC-S08: as presence/routes.ts sendRendered sends notFound()) and the
 * answer for a request that failed (a malformed body, a missing asset). The Square's and the gateway's, alike.
 */
export function finalHandlers(): [express.RequestHandler, express.ErrorRequestHandler] {
  const notFoundHeaders = { ...NOT_FOUND_HEADERS, 'content-length': String(Buffer.byteLength(NOT_FOUND_BODY)) };
  return [
    (_req, res) =>
      afterFloor(res, () => {
        if (res.headersSent || res.destroyed) return;
        res.status(404);
        for (const [k, v] of Object.entries(notFoundHeaders)) res.setHeader(k, v);
        res.end(NOT_FOUND_BODY);
      }),
    (err, _req, res, _next) => {
      const e = err as { status?: number; type?: string };
      const status = e.type === 'entity.parse.failed' ? 400 : e.status;
      if (status && status >= 400 && status < 500) {
        if (!res.headersSent) res.status(status).json({ error: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST' });
        return;
      }
      console.error(JSON.stringify({ level: 'error', msg: 'unhandled', error: err instanceof Error ? err.name : 'unknown' }));
      if (!res.headersSent) res.status(500).json({ error: 'INTERNAL' });
    },
  ];
}

/** GET /bank/api/session to someone not signed in (bank/proxy.ts). */
export const BANK_SIGNED_OUT_SESSION = { authenticated: false, owner_exists: true, username: null, expires_at: null, version: null } as const;

/**
 * The owner APIs as they answer someone not signed in: who is signed in (no one), and for anything else the owner gate's
 * refusal (api.ts ownerGate). For the gateway, so an address that is no Square answers as a Square does (QC33-5). What
 * takes credentials (sign-in, setup links, a secret's entry, the agents' and Roads' endpoints) answers as what it is.
 */
/**
 * `passkeyDomains`: the passkey domains (TS_PASSKEY_RP_ID) the host's Squares use, so an unknown address under one is
 * answered with it as a Square under it would be (QC4-5).
 */
/** Every address under /pub (Public Feeds, feeds/routes.ts). */
export const PUB_PATHS = /^\/pub(?:\/.*)?$/;

/** /pub answers only GET and HEAD, on every Square and the gateway's stand-in alike; it changes nothing. */
export const pubMethods: express.RequestHandler = (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const body = '{"error":"METHOD_NOT_ALLOWED","message":"Only GET and HEAD."}';
  res.status(405);
  res.setHeader('allow', 'GET, HEAD');
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.end(body);
};

/** A feed's settings are the owner's, in the Square: an agent's key there is refused outright (403). */
export const refuseFeedAgents: express.RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.get('authorization') !== undefined) return void res.status(403).json({ error: 'FORBIDDEN', message: 'Feeds are changed only by the owner, in the Square.' });
  next();
};

export function signedOutApis(opts: { passkeyDomains?: () => readonly string[] } = {}): Router {
  const r = express.Router();
  const refuse: express.RequestHandler = (_req, res) => void res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Sign in again.' });
  r.use('/bank/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.get('/bank/api/session', (_req, res) => void res.json(BANK_SIGNED_OUT_SESSION));
  r.use('/bank/api', refuse);
  r.use('/api/v1', (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  r.get('/api/v1/session', (_req, res) => void res.json(SIGNED_OUT_SESSION));
  // Passkey sign-in (N1) as a Square answers an anonymous caller (QC1-4, AC-S08): options for this address under the
  // same limits, and any answer refused with the one answer a Square gives a failed sign-in (QC2-1).
  // Counted per address asked (QC4-4), as each Square counts only its own visitors: one unknown address used up
  // doesn't show in another's answers. Each host's limiter is keyed by the visitor's address alone, as a Square's is,
  // so the RateLimit headers (whose partition key is a hash of it) match a Square's too. Behind the host's tunnel the
  // visitor is Cloudflare's client address.
  const limiters = new Map<string, express.RequestHandler>();
  const passkeyLimiter: express.RequestHandler = (req, res, next) => {
    const host = req.hostname.toLowerCase();
    let l = limiters.get(host);
    if (!l) {
      if (limiters.size >= 10_000) limiters.delete(limiters.keys().next().value!);
      l = rateLimit({
        windowMs: 15 * 60 * 1000,
        limit: 60,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        keyGenerator: (r) => ipKeyGenerator(String(r.get('cf-connecting-ip') ?? r.ip ?? '')),
        // Made on a host's first request on purpose (one per host): the library's warning about that is for mistakes.
        validate: { creationStack: false },
        message: { error: 'RATE_LIMITED', message: 'Too many passkey attempts. Wait a few minutes.' },
      });
      limiters.set(host, l);
    }
    l(req, res, next);
  };
  const ownPage = (req: express.Request) => {
    const origin = req.get('origin');
    if (origin) return origin === `https://${req.hostname}`;
    const site = req.get('sec-fetch-site');
    return site === undefined || site === 'same-origin';
  };
  // Bodies under the same limits a Square's public routes have (QC6-2: uploads at once per caller, deadlines), counted per
  // host as each Square counts its own, with the visitor's address as a Square sees it.
  const gates = new Map<string, express.RequestHandler>();
  const uploads: express.RequestHandler = (req, res, next) => {
    const host = req.hostname.toLowerCase();
    let g = gates.get(host);
    if (!g) {
      if (gates.size >= 10_000) gates.delete(gates.keys().next().value!);
      g = uploadGate((r) => `ip:${String(r.get('cf-connecting-ip') ?? r.ip ?? '')}`) as express.RequestHandler;
      gates.set(host, g);
    }
    g(req, res, next);
  };
  const passkeyJson = express.json({ limit: '16kb', inflate: false });
  r.post('/api/v1/passkeys/sign-in/options', passkeyLimiter, uploads, passkeyJson, (req, res, next) => {
    if (!ownPage(req)) return void res.status(403).json({ error: 'FORBIDDEN', message: 'Sign in from this Square’s own page.' });
    const host = req.hostname.toLowerCase();
    if (host.includes(':') || /^[0-9.]+$/.test(host)) return void res.status(409).json({ error: 'CONFLICT', message: 'Passkeys can’t be used at this address: open your Square at its https address.' });
    const parent = (opts.passkeyDomains?.() ?? []).find((d) => host === d || host.endsWith(`.${d}`));
    generateAuthenticationOptions({ rpID: parent ?? host, userVerification: 'required', timeout: CHALLENGE_SEC * 1000 }).then((options) => res.json({ options }), next);
  });
  r.post('/api/v1/passkeys/sign-in', passkeyLimiter, uploads, passkeyJson, (req, res) => {
    if (!ownPage(req)) return void res.status(403).json({ error: 'FORBIDDEN', message: 'Sign in from this Square’s own page.' });
    if (!isAuthenticationAnswer((req.body as { response?: unknown } | undefined)?.response)) return void res.status(400).json({ error: 'INVALID_REQUEST', message: NOT_UNDERSTOOD });
    res.status(401).json({ error: 'UNAUTHENTICATED', message: SIGN_IN_FAILED });
  });
  // Public Feeds (S0) as every Square answers them: an agent's key on the feed settings is refused, and anything but GET
  // or HEAD on /pub is 405; a GET of a feed that isn't there is the one not-found answer (final handlers).
  r.use(['/api/v1/feeds', '/api/v1/cards', '/api/v1/assistant-changes', /^\/api\/v1\/agents\/[^/]+\/help\/?$/i], refuseFeedAgents);
  r.all(PUB_PATHS, pubMethods);
  // The setup page for AI apps, as every Square serves it (S2).
  r.get('/setup.txt', serveSetupText);
  r.get('/helper.ps1', serveHelperScript);
  // The helper's routes as a Square answers an unknown key, and the owner's helper routes refusing an agent's key.
  r.use('/api/helper/v1', (_req, res) => void res.status(401).set('Cache-Control', 'no-store').json({ error: 'UNAUTHENTICATED', message: 'That helper key isn’t valid here (revoked, or for another Square).' }));
  r.use('/api/v1/helpers', refuseFeedAgents);
  r.use('/api/v1', refuse);
  // robots.txt as a Square in Stealth gives it (presence.ts robotsTxt; AC-S08).
  r.get('/robots.txt', (_req, res) => {
    const body = STEALTH_ROBOTS;
    res.status(200);
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', String(Buffer.byteLength(body)));
    res.end(body);
  });
  return r;
}

/**
 * Stealth timing (AC-S08; B14): every not-found answer leaves no sooner than FLOOR_MS after its request
 * arrived (res.locals.t0, set first thing), plus up to JITTER_MS, whatever work was done to reach it. So a Stealth
 * document (settings read, audiences decided) and an address that is nothing at all take the same time.
 */
export const NOT_FOUND_TIMING = { floorMs: 25, jitterMs: 5 };

export function markArrival(_req: express.Request, res: express.Response, next: express.NextFunction): void {
  res.locals.t0 = performance.now();
  next();
}

export function afterFloor(res: express.Response, send: () => void): void {
  const t0 = typeof res.locals.t0 === 'number' ? (res.locals.t0 as number) : performance.now();
  const wait = Math.max(0, NOT_FOUND_TIMING.floorMs - (performance.now() - t0)) + Math.random() * NOT_FOUND_TIMING.jitterMs;
  setTimeout(send, wait);
}
