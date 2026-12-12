import http from 'node:http';
import net from 'node:net';
import express from 'express';
import { NOT_FOUND_BODY, NOT_FOUND_HEADERS, securityHeaders } from '@tensorsquare/contracts';
import { finalHandlers, markArrival, ownerShell, signedOutApis } from '@tensorsquare/square-server/shell';

// tensor-gateway (B10): the host's one way in. A public tunnel reaches it on loopback; it hands each request
// to the Square whose public hostname it names (that Square's own loopback port), and answers any other host exactly as
// a Square answers an address that doesn't exist (Stealth, AC-S08): which Squares this host serves isn't told.
//
// - The client is the connecting address, or, when that is this host (the tunnel's connector runs here), the address
//   Cloudflare names in CF-Connecting-IP. X-Forwarded-For is set to it alone (a client's own is dropped): the Square
//   trusts one hop on loopback.
// - Every client gets a number of requests a minute across all Squares; past it, 429.
// - Bodies are streamed both ways (agents' event streams stay open); upgrades aren't served.
// - Nothing is stored or logged but counts.

export interface Route {
  host: string;
  handle: string;
  port: number;
  /** The Square's passkey domain (TS_PASSKEY_RP_ID), if it has one: the stand-in answers under it too (QC4-5). */
  passkeyRpId?: string;
}

export interface GatewayOptions {
  /** The routes now, by lowercase hostname (re-read by the caller as Squares come and go). */
  routes: () => ReadonlyMap<string, Route>;
  perClientPerMinute?: number;
  maxConnections?: number;
  now?: () => number;
  /** Where Squares listen (tests). */
  upstreamHost?: string;
  /** The owner's web app and the Bank's (built), served for hosts that are no Square, as a Square serves them. */
  webDir?: string | null;
  bankWebDir?: string | null;
  /** How long a read waits for a Square's answer (tests; UPSTREAM_READ_MS). */
  upstreamReadMs?: number;
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
// What a client may not say about itself: the gateway says it.
const FORWARDING = new Set(['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded']);

/** The answer for a host this gateway doesn't serve: a Square's own not-found answer, header for header. */
export function notFoundHeaders(): Record<string, string> {
  return { ...securityHeaders({ publicUrl: 'https://' }), ...NOT_FOUND_HEADERS, 'content-length': String(Buffer.byteLength(NOT_FOUND_BODY)) };
}

function isLoopback(addr: string | undefined): boolean {
  return !!addr && (addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.'));
}

/** The client's address: the peer's, or Cloudflare's word for it when the peer is the connector on this host. */
export function clientOf(req: http.IncomingMessage): string {
  const peer = req.socket.remoteAddress ?? '';
  const cf = req.headers['cf-connecting-ip'];
  if (isLoopback(peer) && typeof cf === 'string' && net.isIP(cf.trim())) return cf.trim();
  return peer.replace(/^::ffff:/, '');
}

function hostOf(req: http.IncomingMessage): string | null {
  const h = req.headers.host;
  if (typeof h !== 'string' || h.length > 255) return null;
  const m = /^([a-z0-9.-]+)(?::\d{1,5})?$/i.exec(h.trim());
  return m ? m[1]!.toLowerCase().replace(/\.$/, '') : null;
}

class Limiter {
  #window = -1;
  readonly #counts = new Map<string, number>();
  constructor(
    readonly limit: number,
    readonly now: () => number,
  ) {}
  /** Seconds to wait, or 0 when this request may go. */
  take(client: string): number {
    const t = this.now();
    const w = Math.floor(t / 60_000);
    if (w !== this.#window) {
      this.#window = w;
      this.#counts.clear();
    }
    const n = (this.#counts.get(client) ?? 0) + 1;
    this.#counts.set(client, n);
    return n > this.limit ? Math.max(1, Math.ceil(((w + 1) * 60_000 - t) / 1000)) : 0;
  }
}

function sendPlain(res: http.ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { ...securityHeaders({ publicUrl: 'https://' }), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(Buffer.byteLength(body)), ...extra });
  res.end(body);
}

/** How long a read waits for a Square's answer before the gateway answers as for no Square (QC46-4). */
export const UPSTREAM_READ_MS = 10_000;

/**
 * The paths a body may take long to arrive on (QC63-3): the owner's export import into the Bank, and (B18, TensorBank
 * 0.7) a TensorBank package. Both up to 8 GB, streamed to disk by the Bank.
 */
const LONG_UPLOADS = /^\/bank\/api\/uploads\/(chatgpt-export|package)$/;

/** Whether a path is one of them, however it is spelled where the Square and the Bank route it the same (QC79-5: any
 * case, encoded letters, doubled or trailing slashes). */
export function longUpload(path: string): boolean {
  let p = path;
  try {
    p = decodeURIComponent(path);
  } catch {
    // not decodable: as sent (the Square refuses it)
  }
  return LONG_UPLOADS.test(p.replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase());
}

/** A gateway's counters, for its own log only (main.ts, SIGUSR1): never in an HTTP answer (QC-a1-34). */
const STATS = new WeakMap<http.Server, () => Record<string, number>>();
export function gatewayStats(server: http.Server): Record<string, number> | null {
  return STATS.get(server)?.() ?? null;
}

export function createGateway(opts: GatewayOptions): http.Server {
  const shell = noSquare(opts.webDir ?? null, opts.bankWebDir ?? null, () => [...new Set([...opts.routes().values()].flatMap((r) => (r.passkeyRpId ? [r.passkeyRpId] : [])))]);
  const now = opts.now ?? Date.now;
  const limiter = new Limiter(opts.perClientPerMinute ?? 600, now);
  const upstreamHost = opts.upstreamHost ?? '127.0.0.1';
  const counts = { requests: 0, not_found: 0, limited: 0, unavailable: 0 };

  const server = http.createServer((req, res) => {
    counts.requests++;
    // Each body within its own deadline (QC63-3): 30 s, but two hours for the owner's export import into the Bank (the
    // Square checks the owner; the Bank streams it to disk). requestTimeout below is only a backstop above both.
    // Any request carrying a body, whatever its method; cleared only when the body is in or the connection is gone, never
    // by an early answer (QC64-3).
    if ((req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0') || req.headers['transfer-encoding'] !== undefined) {
      const long = req.method === 'POST' && longUpload((req.url ?? '').split('?')[0] ?? '');
      const t = setTimeout(() => {
        if (!req.complete) req.socket.destroy();
      }, long ? 2 * 3_600_000 : 30_000);
      t.unref();
      const gone = () => clearTimeout(t);
      req.socket.once('close', gone);
      req.once('end', () => {
        clearTimeout(t);
        req.socket.off('close', gone);
      });
      // Answered before its body is in (QC65-3: a refusal): the rest isn't waited for; the connection closes once the
      // answer has gone. An accepted import is answered only after its body.
      res.once('finish', () => {
        if (!req.complete) req.socket.destroySoon();
      });
    }
    const client = clientOf(req);
    // The gateway's own health, to this host only and never through the tunnel.
    if (req.url === '/__gateway/healthz' && isLoopback(req.socket.remoteAddress) && req.headers['cf-connecting-ip'] === undefined) {
      return sendPlain(res, 200, JSON.stringify({ ok: true }));
    }
    const wait = limiter.take(client);
    if (wait) {
      counts.limited++;
      req.resume();
      return sendPlain(res, 429, JSON.stringify({ error: 'RATE_LIMITED', message: 'Too many requests. Wait a minute.' }), { 'retry-after': String(wait) });
    }
    const host = hostOf(req);
    const route = host ? opts.routes().get(host) : undefined;
    if (!route) {
      counts.not_found++;
      return void shell(req, res);
    }
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k) && !FORWARDING.has(k)) headers[k] = v;
    headers['x-forwarded-for'] = client;
    headers['x-forwarded-host'] = req.headers.host;
    headers['x-forwarded-proto'] = 'https';
    const up = http.request({ host: upstreamHost, port: route.port, method: req.method, path: req.url, headers, timeout: 10 * 60_000 });
    up.on('response', (r) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
      res.writeHead(r.statusCode ?? 502, out);
      r.pipe(res);
      r.on('error', () => res.destroy());
    });
    up.on('timeout', () => up.destroy(new Error('idle')));
    // A read waits for the Square's answer at most UPSTREAM_READ_MS (QC46-4); other requests (an agent's call may wait for
    // its answer) only for the idle timeout.
    const reading = req.method === 'GET' || req.method === 'HEAD';
    const deadline = reading ? setTimeout(() => up.destroy(new Error('slow')), opts.upstreamReadMs ?? UPSTREAM_READ_MS) : null;
    up.on('response', () => {
      if (deadline) clearTimeout(deadline);
    });
    // A Square that isn't answering answers as no Square does (QC46-4): the same shell, the same not-found answer and its
    // timing, so an outage doesn't tell anyone a Square is there. Only the gateway's own health (to this host) counts it.
    up.on('error', () => {
      if (deadline) clearTimeout(deadline);
      counts.unavailable++;
      if (res.headersSent) return void res.destroy();
      shell(req, res);
    });
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  });
  // No upgrades (the Square serves none): the not-found answer, then closed.
  server.on('upgrade', (_req, socket: net.Socket) => {
    const h = notFoundHeaders();
    // Closed for good once the answer is out (QC41-1), whatever the client does with its side; at most a second later.
    socket.on('error', () => socket.destroy());
    const kill = setTimeout(() => socket.destroy(), 1000);
    kill.unref();
    socket.end(`HTTP/1.1 404 Not Found\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nconnection: close\r\n\r\n${NOT_FOUND_BODY}`, () => {
      clearTimeout(kill);
      socket.destroy();
    });
  });
  server.maxConnections = opts.maxConnections ?? 2000;
  server.headersTimeout = 30_000;
  // Each body within its own deadline, set per request above (QC40-1, QC63-3); this is a backstop above both.
  server.requestTimeout = 2 * 3_600_000 + 60_000;
  server.keepAliveTimeout = 65_000;
  STATS.set(server, () => ({ routes: opts.routes().size, ...counts }));
  return server;
}

/**
 * What a host that is no Square answers (QC33-5): exactly what a Square answers someone not signed in, from the same
 * code (square-server shell.ts): its web apps and their pages, /setup and /healthz, the signed-out session, the owner
 * gate's refusal for its APIs, and the one not-found answer for everything else.
 */
function noSquare(webDir: string | null, bankWebDir: string | null, passkeyDomains: () => readonly string[]): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(markArrival);
  const security = securityHeaders({ publicUrl: 'https://' });
  app.use((_req, res, next) => {
    res.set(security);
    next();
  });
  app.use(signedOutApis({ passkeyDomains }));
  app.use(ownerShell({ webDir, bankWebDir }));
  app.use(...finalHandlers());
  return app;
}
