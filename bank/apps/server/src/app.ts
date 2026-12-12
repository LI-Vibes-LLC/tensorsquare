import { hostHeaderValidation, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { oauthRouter } from './auth/routes.js';
import type { AppDeps } from './deps.js';
import { createMcpFactory } from './mcp/server.js';
import { advertiseEvents, eventsRequest, handleEvents } from './mcp/events.js';
import { registerEventRoute } from './events.js';
import { findSecrets, safeErrorText, safeHeaderText } from './secrets.js';
import { nulFreeJson } from './util.js';
import { noteToolsListed, noteWhenListed } from './toolsrev.js';
import { squareBodies, squareMcpBodyGate } from './square/gate.js'; // TensorSquare fork (docs/fork-ledger.md)

/** Paths shaped like this listener's routes and the discovery probes clients make. */
const LOGGABLE_PATH = /^\/(?:mcp|healthz|oauth\/[a-z]{1,20}|\.well-known\/[a-z-]{1,40}(?:\/mcp)?)$/;

function logPath(p: string): string {
  return LOGGABLE_PATH.test(p) && findSecrets(p).length === 0 ? p : '(other)';
}

/**
 * The public listener. Only OAuth, MCP and health routes exist here; it is what the
 * owner's public address (behind a tunnel or reverse proxy) exposes. Admin UI lives elsewhere.
 */
export function createPublicApp(deps: AppDeps): Express {
  registerEventRoute();
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback'); // cloudflared connects from 127.0.0.1 and sets X-Forwarded-For
  app.use(squareBodies('public')); // TensorSquare fork (docs/fork-ledger.md): every body's deadline first; only /mcp takes one in Square mode (QC67-2)

  // Access log: path only (OAuth query strings carry codes and state), never headers or bodies.
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (req.path === '/healthz') return;
      console.log(
        JSON.stringify({
          level: 'info',
          msg: 'http',
          method: req.method,
          // Only route-shaped paths are logged; anything else (where a token could hide, even
          // percent-encoded) is logged as "(other)". The User-Agent is checked raw and decoded.
          path: logPath(req.path),
          status: res.statusCode,
          ms: Date.now() - start,
          ua: safeHeaderText(req.get('user-agent') ?? '', 80),
        }),
      );
    });
    next();
  });

  const publicHost = new URL(deps.config.publicUrl).hostname;
  app.use(hostHeaderValidation([...new Set([publicHost, 'localhost', '127.0.0.1'])]));
  app.use((_req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(oauthRouter(deps.oauth));

  const onerror = (err: Error) => console.error(JSON.stringify({ level: 'error', msg: 'mcp', error: safeErrorText(err) }));
  const mcp = toNodeHandler(createMcpHandler(createMcpFactory(deps), { onerror }));
  // Listing the tools needs no sign-in (OpenAI Apps SDK: a client such as ChatGPT's "Refresh tools"
  // reads the list anonymously, and each tool's securitySchemes says what calling it needs).
  // Only these methods are answered without a token; every tool call still requires one.
  const anonymousMcp = toNodeHandler(createMcpHandler(createMcpFactory(deps, { anonymous: true }), { onerror }));
  const ANONYMOUS_METHODS = new Set(['initialize', 'server/discover', 'notifications/initialized', 'ping', 'tools/list']);
  const isAnonymousDiscovery = (body: unknown): boolean => {
    const msgs = Array.isArray(body) ? body : [body];
    return (
      msgs.length > 0 &&
      msgs.every((m) => !!m && typeof m === 'object' && typeof (m as { method?: unknown }).method === 'string' && ANONYMOUS_METHODS.has((m as { method: string }).method))
    );
  };
  const mcpJson = express.json({ limit: '4mb', type: ['application/json'], reviver: nulFreeJson });
  const auth = requireBearerAuth({
    verifier: { verifyAccessToken: (token) => deps.oauth.verifyAccessToken(token) },
    requiredScopes: [],
    resourceMetadataUrl: deps.oauth.protectedResourceMetadataUrl,
    expectedResource: new URL(deps.config.mcpResource),
  });
  const mcpLimiter = rateLimit({ windowMs: 60 * 1000, limit: 300, standardHeaders: 'draft-8', legacyHeaders: false });
  app.all(
    '/mcp',
    mcpLimiter,
    squareMcpBodyGate(deps.db, deps.config.mcpResource), // TensorSquare fork (docs/fork-ledger.md)
    mcpJson,
    (req: Request, res: Response, next: NextFunction) => {
      if (req.method === 'POST' && !req.headers.authorization && isAnonymousDiscovery(req.body)) {
        // A Refresh of the tool list (ChatGPT's reads it without signing in): noted once sent, for the connections screen (toolsrev.ts).
        noteWhenListed(req.body, res, () => noteToolsListed(deps.db, null));
        advertiseEvents(req.body, res);
        return void anonymousMcp(req, res, req.body);
      }
      next();
    },
    auth,
    (req: Request, res: Response) => {
      const authInfo = (req as Request & { auth?: { token?: string; scopes?: string[]; extra?: { principalId?: unknown } } }).auth;
      const principalId = authInfo?.extra?.principalId;
      // MCP Events (mcp/events.ts): answered here, the SDK doesn't know these methods.
      const ev = req.method === 'POST' ? eventsRequest(req.body) : false;
      if (ev === 'mixed') {
        res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send events/* requests on their own, not batched with others.' } });
        return;
      }
      if (ev && typeof principalId === 'string') return void handleEvents(deps, req, res, principalId, authInfo?.scopes ?? [], authInfo?.token);
      if (req.method === 'POST' && typeof principalId === 'string') noteWhenListed(req.body, res, () => noteToolsListed(deps.db, principalId));
      if (req.method === 'POST') advertiseEvents(req.body, res);
      void mcp(req, res, req.body);
    },
  );

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // A malformed request body is the client's error; its parser message quotes the body, so it is
    // never logged.
    const status = (err as { status?: number; type?: string }).type === 'entity.parse.failed' ? 400 : (err as { status?: number }).status;
    if (status && status >= 400 && status < 500) {
      if (!res.headersSent) res.status(status).json({ error: 'invalid_request' });
      return;
    }
    console.error(JSON.stringify({ level: 'error', msg: 'unhandled', error: safeErrorText(err) }));
    if (!res.headersSent) res.status(500).json({ error: 'server_error' });
  });
  return app;
}
