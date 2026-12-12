import { hostHeaderValidation, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { sha256hex } from '@tensorsquare/contracts';
import fs from 'node:fs';
import path from 'node:path';
import { a2aRouter, WIRE_LIMIT } from './a2a/server.js';
import { apiRouter } from './api.js';
import { httpStats, isHealthPath } from './ops/metrics.js';
import { bankCallbacks, kickBankGoogle } from './bank/google.js';
import { kickBankPause } from './bank/pause.js';
import { answerRoom, bodyDeadline, boundStream, callSlots, freeWhenAnswered, inAnswer, jsonNodeBound, uploadGate } from './uploads.js';
import { workRouter } from './work/routes.js';
import { backupRouter } from './backup/routes.js';
import { scheduleRouter } from './schedule/routes.js';
import { feedPublicRouter, feedRouter } from './feeds/routes.js';
import { fullHealth } from './ops/health.js';
import { clientAddress } from './ops/client-address.js';
import { intakePublicRouter, intakeRouter } from './intake/routes.js';
import { planCallbackRouter, planRouter } from './plan/routes.js';
import { serveSetupText } from './help/setup-text.js';
import { helpRouter } from './help/routes.js';
import { helperRouter } from './helper/routes.js';
import { hallRouter } from './hall/routes.js';
import { hallOn } from './hall/switch.js';
import { readCookie, SESSION_COOKIE, sessionFor } from './auth/sessions.js';
import { serveHelperScript } from './helper/script.js';
import { authenticateAccessToken, grantLiveCheck, oauthEnabled } from './oauth/oauth.js';
import { withCredential } from './mcp/credential.js';
import { oauthRouter } from './oauth/routes.js';
import { bankRouter } from './bank/proxy.js';
import { finalHandlers, HALL_SCREENS, markArrival, ownerShell } from './shell.js';
import { publicRouter } from './guests/routes.js';
import { roadRouter } from './roads/routes.js';
import { securityHeaders } from './headers.js';
import { presenceRouter } from './presence/routes.js';
import { createMcpFactory } from './mcp/server.js';
import { advertiseEvents, eventsRequest, handleEvents } from './mcp/events.js';
import { authenticateAgentKey } from './principals.js';
import type { Square } from './square.js';

// One listener per Square: the owner's app (/ and /api/v1), agents (/mcp and /a2a). The gateway (B10) puts it on the
// internet; until then it is on loopback, reached through an SSH tunnel.

const LOGGABLE_PATH = /^\/(?:api\/v1\/[a-z-]+|bank\/api\/[a-z-]+|bank|mcp|a2a\/agents|healthz)/;

/** The tools an agent may call while a cutover is closed: reading only (the gateway's read-only Bank tools). */
export const CUTOVER_READS = new Set(['search', 'fetch', 'tensorbank_context', 'tensorbank_list_projects', 'tensorbank_connection_status', 'tensorbank_index']);
/** And the MCP methods besides tools/call that a closed Square answers: the handshake and the listing. */
const CUTOVER_MCP_METHODS = new Set(['initialize', 'notifications/initialized', 'notifications/cancelled', 'ping', 'tools/list']);

export function createApp(sq: Square): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', sq.config.trustProxy); // loopback unless TS_TRUST_PROXY says how many proxies are in front (A2)
  // Or the one header a host's own proxy sets (A4: Fly, Railway; ops/client-address.ts), first of all.
  if (sq.config.clientIpHeader) app.use(clientAddress(sq.config.clientIpHeader));

  // When each request arrived (shell.ts: not-found answers leave at the same time).
  app.use(markArrival);
  app.use(bodyDeadline);
  app.use(httpStats(sq).middleware());
  // Access log: method, route-shaped path (only the first segments: ids and tokens never), status, time.
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (isHealthPath(req.path)) return;
      const m = LOGGABLE_PATH.exec(req.path);
      console.log(JSON.stringify({ level: 'info', msg: 'http', method: req.method, path: m ? m[0] : '(other)', status: res.statusCode, ms: Date.now() - start }));
    });
    next();
  });

  // Every answer carries the security headers, the health check's too (a4-31).
  const security = securityHeaders(sq.config);
  app.use((_req, res, next) => {
    res.set(security);
    next();
  });
  // The image's health (A2, OS-6), before the Host check (A4, H1): a host's own check arrives under its own name
  // (Railway's as healthcheck.railway.app; Fly's over its private network). It changes nothing and answers {ok} only.
  // Before every router that reads the database (QC-a2-rc2-8). Unset, the shell's below, behind the Host check as before.
  if (sq.config.healthFull) app.get('/healthz', fullHealth(sq));
  // The public host, loopback, and the host of each extra origin the owner signs in from (TS_EXTRA_ORIGINS, e.g. the
  // server's tailnet name served by `tailscale serve`).
  const publicHost = new URL(sq.config.publicUrl).hostname;
  const extraHosts = sq.config.extraOrigins.map((o) => new URL(o).hostname);
  app.use(hostHeaderValidation([...new Set([publicHost, 'localhost', '127.0.0.1', ...extraHosts])]));
  // While a cutover is closed (QC3-4): before every router, any change that isn't the owner's (their screens, the Bank
  // they reach through it, setup) or the Bank's own signed callback is refused. /mcp is narrowed further below.
  if (sq.config.cutoverClosed) {
    app.use((req, res, next) => {
      // Starting an app's authorization writes a pending request even on GET/HEAD (QC4-11): refused while closed.
      // Case-insensitive, as Express routes are (QC5-2).
      const lower = req.path.toLowerCase();
      const authorize = lower === '/oauth/authorize' || lower.startsWith('/oauth/authorize/');
      if (!authorize && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')) return next();
      if (/^\/(api\/v1|bank|setup|bank-callback)(\/|$)/.test(lower) || lower === '/mcp') return next();
      res.status(503).json({ error: 'CUTOVER_CLOSED', message: 'This Square is closed for its cutover: try again once it opens.' });
    });
  }

  // The Bank's screens and admin API (bank/proxy.ts), behind the owner's sign-in; before /api/v1, which parses bodies.
  // After the owner changes a connection, signs in to Google, pauses or stops everything, the Bank's Google link follows
  // at once (bank/google.ts kickBankGoogle, QC51-3), not at the worker's next pass; and after a pause, a resume or stopping
  // everything, the Bank's own AI work pauses or resumes with the Square (bank/pause.ts, B18).
  app.use(/^\/api\/v1\/(connections|oauth|pause|emergency)/, (req, res, next) => {
    if (req.method !== 'GET') {
      res.once('finish', () => {
        if (res.statusCode >= 400) return;
        kickBankGoogle(sq);
        if (/^\/api\/v1\/(pause|emergency)/.test(req.originalUrl)) kickBankPause(sq);
      });
    }
    next();
  });
  app.use(bankRouter(sq));
  // Invites and requests to connect: their public side (guests/routes.ts).
  app.use(publicRouter(sq));
  // Roads: other Squares, signed requests only (roads/routes.ts).
  app.use(roadRouter(sq));
  // Presence: the public profile and documents, or the not-found answer (presence/routes.ts).
  // Sign-in for apps (oauth/routes.ts): its discovery documents and /oauth/*, while the owner has it on.
  app.use(oauthRouter(sq));
  // Public Feeds (feeds/routes.ts, S0): /pub/<slug>.json for anyone, while the owner has the feed live.
  app.use(feedPublicRouter(sq));
  // The site intake (intake/routes.ts, B3): the one public endpoint websites post to, with a write-only key.
  app.use(intakePublicRouter(sq));
  // The ChatGPT plan's sign-in callback (plan/routes.ts, B2): loopback only, a live attempt's single-use state.
  app.use(planCallbackRouter(sq));
  // The setup page for AI apps (help/setup-text.ts, S2): the same on every Square.
  app.get('/setup.txt', serveSetupText);
  // The desktop helper's script (helper/script.ts, S8): the same on every Square.
  app.get('/helper.ps1', serveHelperScript);
  app.use(presenceRouter(sq));
  // The work layer's owner API (work/routes.ts), before the rest of /api/v1 (whose last route is its 404).
  app.use(workRouter(sq));
  app.use(backupRouter(sq));
  app.use(scheduleRouter(sq));
  app.use(feedRouter(sq));
  app.use(helpRouter(sq));
  app.use(helperRouter(sq));
  // TensorHall (hall/routes.ts, H0): its owner API while the Hall is on, and its switch while the operator allows it.
  app.use(hallRouter(sq));
  app.use(intakeRouter(sq));
  app.use(planRouter(sq));
  app.use(apiRouter(sq));

  // Agents: one key per agent, as a Bearer token, on /mcp and /a2a.
  // Per credential, not per address (B10, found by the benchmark): every agent behind one address (all of an owner's
  // local agents over an SSH tunnel arrive from 127.0.0.1; an app's servers) gets its own 300 a minute. Under it, one
  // ceiling per address, so made-up keys can't open buckets without end.
  // Keyed on the token as authentication reads it (QC33-6): spacing around it can't open another bucket.
  const credentialKey = (req: Request) => {
    const a = req.get('authorization') ?? '';
    const token = /^bearer /i.test(a) ? a.slice(7).trim() : '';
    return token ? `k:${sha256hex(token)}` : `ip:${ipKeyGenerator(req.ip ?? '')}`;
  };
  const addressLimiter = rateLimit({ windowMs: 60 * 1000, limit: 3000, standardHeaders: false, legacyHeaders: false });
  const credentialLimiter = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: credentialKey });
  const agentLimiter = [addressLimiter, credentialLimiter];
  app.use('/a2a', agentLimiter);
  // While a cutover is closed (TS_CUTOVER_CLOSED: a migrated Bank installed, not yet accepted by the owner), agents
  // write nothing: no A2A at all, and on /mcp only the read-only tools in CUTOVER_READS (so access can be checked).
  if (sq.config.cutoverClosed) {
    app.use('/a2a', (_req: Request, res: Response) => void res.status(503).json({ error: 'CUTOVER_CLOSED', message: 'This Square is closed for its cutover: try again once it opens.' }));
  }
  app.use(a2aRouter(sq));

  const onerror = (err: Error) => console.error(JSON.stringify({ level: 'error', msg: 'mcp', error: err.name }));
  const mcp = toNodeHandler(createMcpHandler(createMcpFactory(sq), { onerror }));
  const verifier = {
    verifyAccessToken: async (token: string) => {
      // An app signed in (B9): its access token, while sign-in for apps is on.
      if (token.startsWith('tsat_')) {
        const a = authenticateAccessToken(sq, token);
        if (!a) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown, expired or revoked token');
        return { token, clientId: a.grantId, scopes: ['square'], expiresAt: a.expiresAt, extra: { principalId: a.principal.id, revision: a.principal.updated_at, grantId: a.grantId, expiresAt: a.expiresAt } };
      }
      const p = authenticateAgentKey(sq.db, token);
      if (!p) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown or revoked key');
      // Keys don't expire; the SDK wants an expiry, so each verified call is good for the next minute.
      // The key's own record, for the call's fence (QC26-1): rotated or revoked meanwhile, what the call waits on stops.
      const key = sq.db.prepare('SELECT id FROM agent_keys WHERE key_hash = ? AND revoked_at IS NULL').get(sha256hex(token)) as { id: string } | undefined;
      return { token, clientId: p.id, scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 60, extra: { principalId: p.id, revision: p.updated_at, keyId: key?.id } };
    },
  };
  // The challenge names the discovery document only while sign-in for apps is on (it doesn't exist otherwise).
  const keyAuth = requireBearerAuth({ verifier, requiredScopes: [] });
  const oauthAuth = requireBearerAuth({ verifier, requiredScopes: [], resourceMetadataUrl: `${sq.config.publicUrl}/.well-known/oauth-protected-resource/mcp` });
  const auth = (req: Request, res: Response, next: NextFunction) => (oauthEnabled(sq) ? oauthAuth : keyAuth)(req, res, next);
  // The credential first, then the body (QC38-1): an upload without a valid key is never read, and bodies being read are
  // bounded (uploads.ts).
  const mcpUploads = uploadGate((req) => (req as Request & { auth?: { extra?: { principalId?: string } } }).auth?.extra?.principalId ?? null);
  // Calls running at once (QC45-2), as for A2A: held until the MCP handler settles (a tool may wait on the Bank).
  const mcpSlot = callSlots((req) => (req as Request & { auth?: { extra?: { principalId?: string } } }).auth?.extra?.principalId ?? null);
  app.all('/mcp', agentLimiter, auth, mcpSlot, mcpUploads, express.json({ limit: WIRE_LIMIT, inflate: false }), jsonNodeBound(), (req: Request, res: Response, next: NextFunction) => {
    if (!sq.config.cutoverClosed) return next();
    // Only the protocol's own handshake and listing, and the read-only tools (QC3-4: events/* and the rest are refused).
    const calls = (Array.isArray(req.body) ? req.body : [req.body]) as { method?: unknown; params?: { name?: unknown } }[];
    const refused = req.method === 'POST' && calls.find((c) => {
      const m = String(c?.method ?? '');
      if (m === 'tools/call') return !CUTOVER_READS.has(String(c.params?.name ?? ''));
      return !CUTOVER_MCP_METHODS.has(m);
    });
    if (!refused) return next();
    res.status(503).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'This Square is closed for its cutover: only reading is allowed until it opens.' } });
  }, (req: Request, res: Response) => {
    // An app's sign-in is checked again wherever the call goes (QC25-4): mcp/credential.ts.
    const extra = (req as Request & { auth?: { extra?: { principalId?: string; revision?: string; grantId?: string; expiresAt?: number; keyId?: string } } }).auth?.extra;
    const keyId = extra?.keyId;
    const credential = extra?.grantId
      ? grantLiveCheck(sq, extra.grantId, extra.expiresAt ?? 0)
      : keyId
        ? () => !!sq.db.prepare('SELECT 1 FROM agent_keys WHERE id = ? AND revoked_at IS NULL').get(keyId)
        : () => true;
    // The agent as it was when its credential was checked (QC28-1): disabled (and maybe enabled again) while the call
    // waited (on the Bank's tools, say), the call belongs to the old revision and stops wherever it is.
    const principal = sq.db.prepare("SELECT 1 FROM principals WHERE id = ? AND status = 'active' AND updated_at = ?");
    const live = () => credential() && !!principal.get(extra?.principalId ?? '', extra?.revision ?? '');
    // The slot is held until both the handler has settled and its answer has ended (a stream may outlast the handler).
    res.locals.inHandler = true;
    const done = freeWhenAnswered(res);
    // Its answer, however the SDK writes it, within the bounds on answers being sent (QC50-1), in a room a tool that reads
    // what it changes reserves first (QC56-2: uploads.ts reserveAnswer).
    const room = answerRoom(res);
    boundStream(res, room);
    // MCP Events (B20, mcp/events.ts): answered here, the SDK doesn't know these methods; the capability is added to the
    // answers to initialize and server/discover.
    const ev = req.method === 'POST' ? eventsRequest(req.body) : false;
    if (ev === 'mixed') {
      done();
      return void res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send events/* requests on their own, not batched with others.' } });
    }
    if (ev) {
      void withCredential(live, () => handleEvents(sq, req, res, extra?.principalId ?? '', { grantId: extra?.grantId, keyId, live }))
        .catch((e: unknown) => {
          onerror(e instanceof Error ? e : new Error('events'));
          if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
        })
        .finally(done);
      return;
    }
    if (req.method === 'POST') advertiseEvents(req.body, res);
    void Promise.resolve()
      .then(() => inAnswer(room, () => withCredential(live, () => mcp(req, res, req.body))))
      .catch((e: unknown) => {
        onerror(e instanceof Error ? e : new Error('mcp'));
        if (!res.headersSent) res.status(500).json({ error: 'INTERNAL' });
      })
      .finally(done);
  });

  // The owner's app shell (shell.ts): the web apps' files and pages, /setup and /healthz, from the same code the host's
  // gateway serves for hosts it doesn't serve (QC33-5).
  // The Bank's calls to this Square (bank/google.ts, B16): signed with the key they share, from this host; anything else
  // falls through to the one not-found answer.
  app.use(bankCallbacks(sq));
  app.use(ownerShell({ webDir: sq.config.webDir, bankWebDir: sq.config.bankWebDir }));
  // The sign-in consent page exists only while sign-in for apps is on (QC25-17), like the rest of /oauth.
  const webIndex = sq.config.webDir ? path.join(sq.config.webDir, 'index.html') : null;
  if (webIndex && fs.existsSync(webIndex)) {
    const index = fs.readFileSync(webIndex);
    app.get('/oauth/consent', (_req, res, next) => {
      if (!oauthEnabled(sq)) return next();
      res.set('Cache-Control', 'no-cache').type('html').send(index);
    });
    // TensorHall's screens (H0): the app's page only while the Hall is on, and only to the owner signed in. Otherwise the
    // one not-found answer, as for any address: a Square with the Hall off, a visitor not signed in and an address that is
    // no Square (the gateway, shell.ts) answer /hall alike (H-9, AC-S08).
    app.get(HALL_SCREENS, (req, res, next) => {
      if (!hallOn(sq) || !sessionFor(sq.db, readCookie(req.headers.cookie, SESSION_COOKIE))) return next();
      res.set('Cache-Control', 'no-cache').type('html').send(index);
    });
  }

  // Everything else, including /.well-known while the Square is in Stealth (B5 adds what Presence allows): the one
  // not-found answer for every path (AC-S08), and the errors' answers, as the gateway gives them (shell.ts).
  app.use(...finalHandlers());
  return app;
}
