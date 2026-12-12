import { hostHeaderValidation } from '@modelcontextprotocol/express';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AppDeps } from '../deps.js';
import { safeErrorText } from '../secrets.js';
import { adminApi } from './api.js';
import { googleCallback } from './google.js';
import { squareBodies } from '../square/gate.js'; // TensorSquare fork (docs/fork-ledger.md)

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** An address in Tailscale's ranges: 100.64.0.0/10, fd7a:115c:a1e0::/48. */
export function tailscaleAddress(a: string): boolean {
  if (net.isIPv4(a)) {
    const [first, second] = a.split('.').map(Number) as [number, number];
    return first === 100 && second >= 64 && second <= 127;
  }
  return net.isIPv6(a) && /^fd7a:115c:a1e0:/i.test(a);
}

/**
 * The client's address for requests `tailscale serve` forwards (to loopback, with the tailnet name as Host): the last
 * X-Forwarded-For entry, which serve appends, when it is a Tailscale address. Per-device sign-in limits and audit
 * addresses then work over the tailnet. Nothing else trusts the header, and it is dropped from every request.
 */
function tailnetClient(host: string | null) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const fwd = req.headers['x-forwarded-for'];
    delete req.headers['x-forwarded-for'];
    const peer = req.socket.remoteAddress ?? '';
    const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
    if (host && loopback && req.hostname === host && typeof fwd === 'string') {
      const last = fwd.split(',').at(-1)!.trim();
      if (tailscaleAddress(last)) Object.defineProperty(req, 'ip', { value: last, configurable: true });
    }
    next();
  };
}

/**
 * The private admin GUI and its JSON API. Listens on loopback only and is never routed through
 * the Cloudflare tunnel; the Host check also rejects DNS-rebinding attempts. `tailscale serve`
 * may proxy the tailnet name to it (config.adminTailnetHost), which is then an accepted Host.
 */
export function createAdminApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(squareBodies('admin')); // TensorSquare fork (docs/fork-ledger.md): every body's deadline first (QC67-2)
  app.use(hostHeaderValidation(['127.0.0.1', 'localhost', ...(deps.config.adminTailnetHost ? [deps.config.adminTailnetHost] : [])]));
  app.use(tailnetClient(deps.config.adminTailnetHost));
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      // The capture page keeps its opener (QC398-4): the clipper on the page you captured sends it the page's text by
      // message. It accepts that one message from its opener only (Capture.tsx); every other page is isolated.
      'Cross-Origin-Opener-Policy': req.path === '/capture' ? 'unsafe-none' : 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    });
    next();
  });

  app.use('/api', adminApi(deps));
  googleCallback(app, deps);

  const webDir = deps.config.webDir;
  const index = path.join(webDir, 'index.html');
  app.use(
    '/assets',
    express.static(path.join(webDir, 'assets'), { immutable: true, maxAge: '365d', index: false, fallthrough: false }),
  );
  app.use(express.static(webDir, { index: false, maxAge: '1h' }));
  app.get('/{*path}', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (fs.existsSync(index)) return res.sendFile(index);
    res
      .status(503)
      .type('text')
      .send('The TensorBank GUI has not been built. Run "pnpm --filter @tensorbank/web build" on the server.');
  });
  // Errors from the static and page routes (a missing asset, a malformed path) would otherwise
  // reach Express's default handler, which logs the raw error, request path included.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number; statusCode?: number }).status ?? (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      if (!res.headersSent) res.status(status).type('text').send(status === 404 ? 'Not found' : 'Bad request');
      return;
    }
    console.error(JSON.stringify({ level: 'error', msg: 'admin', error: safeErrorText(err) }));
    if (!res.headersSent) res.status(500).type('text').send('Server error');
  });
  return app;
}
