import net from 'node:net';
import type { RequestHandler } from 'express';
import type { ClientIpHeader } from '../config.js';

// The visitor's address behind a host's own proxy (A4, H2; TS_CLIENT_IP_HEADER). Fly and Railway each put the visitor's
// address in one header of their own, which their edge sets and overwrites: Fly-Client-IP (fly.io/docs/networking/
// request-headers) and X-Real-IP (Railway's public networking reference). Counting X-Forwarded-For hops fits neither:
// on Fly its last entry is the app's own address, so every visitor would share one rate-limit bucket; on Railway the
// hop count isn't fixed. So, on every request, before anything reads them:
// - the address is that header when it holds exactly one valid IP; anything else (missing, a list, a name) gives the
//   connection's own address, the proxy's: one shared bucket, stricter, never a visitor's choice;
// - the protocol is X-Forwarded-Proto's (both hosts set it; Fly's force_https and Railway's edge send only https on);
// - X-Forwarded-For and Forwarded are removed, so no later code (or a library's check) reads a list a visitor wrote.
// Express's own forwarded-header trust stays at loopback (config.ts refuses TS_TRUST_PROXY beside this).

export function clientAddress(header: ClientIpHeader): RequestHandler {
  return (req, _res, next) => {
    const raw = req.headers[header];
    const one = typeof raw === 'string' ? raw.trim() : '';
    const ip = one && net.isIP(one) ? one : (req.socket.remoteAddress ?? '');
    const protocol = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    delete req.headers['x-forwarded-for'];
    delete req.headers.forwarded;
    Object.defineProperty(req, 'ip', { value: ip, enumerable: true, configurable: true });
    Object.defineProperty(req, 'protocol', { value: protocol, enumerable: true, configurable: true });
    next();
  };
}
