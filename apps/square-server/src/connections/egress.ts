import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isPrivateAddress } from '../a2a/client.js';
import { credentialLive } from '../mcp/credential.js';
import { Bytes } from '../bytes.js';

// Every call a connection makes leaves through here: https only, public addresses only (unless the
// Square allows private ones: tests and runners on the owner's own network), the address pinned at lookup, the host
// checked against the connection's own list, no redirects followed, a size cap and one deadline for the whole call.
// Errors say what went wrong in the Square's words; a remote server's own words are never passed on as an error.

export class EgressError extends Error {
  constructor(
    message: string,
    /** True once the request may have reached the other side (its outcome is unknown, never retried blindly). */
    readonly maybeSent = false,
  ) {
    super(message);
  }
}

export interface EgressRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  allowPrivate: boolean;
  /** Hosts this connection may reach (lowercase). The URL's host must be one of them. */
  hosts: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  /**
   * Asked once connected, right before anything (headers included) is written: false (the agent disabled, the
   * connection disconnected, a capability off, the Square paused meanwhile) abandons the call unsent (QC16-1).
   */
  beforeSend?: () => boolean;
}

export interface EgressResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

const DEFAULT_MAX = 1024 * 1024;
const DEFAULT_TIMEOUT = 20_000;

export function checkUrl(raw: string, allowPrivate: boolean): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new EgressError('That is not a web address.');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && allowPrivate)) throw new EgressError('Connections use https.');
  if (u.username || u.password) throw new EgressError('Put credentials in the vault, not in the address.');
  const literal = u.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && net.isIP(literal) !== 0 && isPrivateAddress(literal)) throw new EgressError('That address is private.');
  return u;
}

export function egress(rawUrl: string, req: EgressRequest): Promise<EgressResponse> {
  let url: URL;
  try {
    url = checkUrl(rawUrl, req.allowPrivate);
  } catch (e) {
    return Promise.reject(e);
  }
  if (!req.hosts.includes(url.host.toLowerCase())) return Promise.reject(new EgressError(`This connection may not reach ${url.host}.`));
  const isHttps = url.protocol === 'https:';
  const max = req.maxBytes ?? DEFAULT_MAX;
  const timeout = req.timeoutMs ?? DEFAULT_TIMEOUT;
  const body = req.body === undefined ? undefined : Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body, 'utf8');
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addrs) => {
      if (err) return cb(err, '', 0);
      const ok = addrs.filter((a) => req.allowPrivate || !isPrivateAddress(a.address));
      if (ok.length === 0) return cb(new EgressError('That address resolved to a private network.') as unknown as NodeJS.ErrnoException, '', 0);
      if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, ok);
      cb(null, ok[0]!.address, ok[0]!.family);
    });
  };
  return new Promise((resolve, reject) => {
    let sent = false;
    const r = (isHttps ? https : http).request(
      url,
      {
        method: req.method ?? 'GET',
        lookup,
        headers: { 'user-agent': 'TensorSquare/0.1', ...(body ? { 'content-length': String(body.length) } : {}), ...req.headers },
        timeout,
      },
      (res) => {
        let size = 0;
        const received = new Bytes();
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > max) return void r.destroy(new EgressError('The answer was too large.', true));
          received.push(c);
        });
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') headers[k] = v;
          resolve({ status: res.statusCode ?? 0, headers, body: received.toBuffer() });
        });
        res.on('error', () => reject(new EgressError('The connection broke while answering.', true)));
      },
    );
    const deadline = setTimeout(() => r.destroy(new EgressError('It took too long.', sent)), timeout);
    r.on('close', () => clearTimeout(deadline));
    r.on('timeout', () => r.destroy(new EgressError('It took too long.', sent)));
    r.on('error', (e) => reject(e instanceof EgressError ? new EgressError(e.message, e.maybeSent || sent) : new EgressError(`Couldn't reach it (${(e as NodeJS.ErrnoException).code ?? 'error'}).`, sent)));
    r.on('socket', (sock) => {
      const go = () => {
        // Anything the guard throws ends this call, never the process (QC24-11).
        let allowed = true;
        try {
          // And the credential of the call that asked (QC25-4): an app signed out meanwhile sends nothing.
          allowed = credentialLive() && (!req.beforeSend || req.beforeSend());
        } catch {
          allowed = false;
        }
        if (!allowed) return void r.destroy(new EgressError('Stopped before sending: no longer allowed.'));
        sent = true;
        r.end(body);
      };
      if (sock.connecting || (isHttps && !(sock as unknown as { authorized?: boolean }).authorized)) sock.once(isHttps ? 'secureConnect' : 'connect', go);
      else go();
    });
  });
}

/** Replaces every credential used for a call wherever it appears in what is kept or shown (AC-29). */
export function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of credentialParts(secrets)) out = out.split(s).join('[REDACTED: connection credential]');
  return out;
}

/**
 * A credential's values read as cookies ("a=1; b=\"2\""): each value, unquoted (QC63-1, QC64-5). The one parser for
 * entering a cookie credential, switching a connection to cookies, and scrubbing.
 */
export function cookieValues(s: string): string[] {
  const out: string[] = [];
  for (const pair of s.split(/[;\s]+/)) {
    const eq = pair.indexOf('=');
    if (eq > 0) out.push(pair.slice(eq + 1).replace(/^"(.*)"$/, '$1'));
  }
  return out;
}

/**
 * The strings to scrub for a set of credentials (QC16-8): each whole value, and the parts an auth scheme carries
 * separately ("Bearer <token>" gives the token; Basic gives the decoded user:password and the password), longest first.
 */
export function credentialParts(secrets: readonly string[]): string[] {
  const out = new Set<string>();
  for (const s of secrets) {
    if (s.length >= 4) out.add(s);
    for (const part of s.split(/\s+/)) if (part.length >= 8) out.add(part);
    // Cookies (QC62-2: an API connection may authenticate with "Cookie: session=…; other=…"): each value on its own, as
    // an answer may echo one without its name.
    for (const value of cookieValues(s)) if (value.length >= 8) out.add(value);
    const basic = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(s.trim());
    if (basic) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      if (decoded.length >= 4) out.add(decoded);
      const pass = decoded.slice(decoded.indexOf(':') + 1);
      if (decoded.includes(':') && pass.length >= 8) out.add(pass);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * A text someone else cut short (a Gmail snippet, QC48-2) may end with the start of a credential: its last 8 or more
 * characters, if they begin a credential, are redacted too.
 */
function cutTail(s: string, parts: readonly string[]): string {
  for (const p of parts) {
    for (let n = Math.min(p.length - 1, s.length); n >= 8; n--) {
      if (s.endsWith(p.slice(0, n))) return `${s.slice(0, s.length - n)}[REDACTED: connection credential]`;
    }
  }
  return s;
}

/** Scrubs every string inside a value (decoded, so escaping can't hide a credential), keys included. */
export function scrubDeep<T>(value: T, secrets: readonly string[]): T {
  const parts = credentialParts(secrets);
  const clean = (s: string) => {
    let out = s;
    for (const p of parts) out = out.split(p).join('[REDACTED: connection credential]');
    return cutTail(out, parts);
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return clean(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && !Buffer.isBuffer(v)) return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [clean(k), walk(x)]));
    return v;
  };
  return walk(value) as T;
}
