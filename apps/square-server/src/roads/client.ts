import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isPrivateAddress } from '../a2a/client.js';
import { nonceOf, responseSignedBy, signRequest } from './httpsig.js';
import type { Identity } from './identity.js';
import { ERROR_CODES as CODES } from '@tensorsquare/contracts';
import { Bytes } from '../bytes.js';

const ERROR_CODES: ReadonlySet<string> = new Set(CODES);

// Signed calls to another Square over its Road endpoints (/road/v1/…). The same rules as calls to agents' endpoints:
// https only, public addresses only (unless the Square allows private ones: tests and local runners), the address
// pinned at lookup, no redirects, a size cap and one deadline for the whole call.

export class RoadCallError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;
const MAX_RESPONSE = 256 * 1024;

/** A peer's origin as stored: https (or http only when private addresses are allowed), no path, query or user info. */
export function checkPeerOrigin(raw: string, allowPrivate: boolean): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new RoadCallError('That is not a Square address.');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && allowPrivate)) throw new RoadCallError('A Square is reached over https.');
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw new RoadCallError('Give the Square’s address only (no path).');
  const literal = u.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate && net.isIP(literal) !== 0 && isPrivateAddress(literal)) throw new RoadCallError('That Square is at a private address.');
  return u.origin;
}

/**
 * A signed call to another Square. Its answer is taken only when signed by the key pinned for it (`peerKey`) and bound
 * to this request; anything else (an error page, a stand-in server at the same address) is an unverified failure,
 * never a reason to give up on what was being sent. The body is written only once the connection is up, after a last
 * `beforeSend` check: a Road paused or narrowed while connecting stops it (QC10-4).
 */
export function roadCall(
  origin: string,
  apiPath: string,
  payload: unknown,
  identity: Identity,
  opts: { allowPrivate: boolean; nowSec: number; peerKey: string; beforeSend?: () => boolean },
): Promise<unknown> {
  const url = new URL(apiPath, origin);
  const isHttps = url.protocol === 'https:';
  const body = JSON.stringify(payload);
  const headers = signRequest(identity, 'POST', url.href, body, opts.nowSec);
  const nonce = nonceOf(headers);
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addrs) => {
      if (err) return cb(err, '', 0);
      const ok = addrs.filter((a) => opts.allowPrivate || !isPrivateAddress(a.address));
      if (ok.length === 0) return cb(new RoadCallError('The Square resolved to a private address.') as unknown as NodeJS.ErrnoException, '', 0);
      if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, ok);
      cb(null, ok[0]!.address, ok[0]!.family);
    });
  };
  return new Promise((resolve, reject) => {
    const req = (isHttps ? https : http).request(
      url,
      {
        method: 'POST',
        lookup,
        headers: { 'content-type': 'application/json', accept: 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'TensorSquare/0.1', ...headers },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        let size = 0;
        const received = new Bytes();
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE) return void req.destroy(new RoadCallError('The Square sent too much.'));
          received.push(c);
        });
        res.on('end', () => {
          const raw = received.toBuffer();
          const status = res.statusCode ?? 0;
          const h = (n: string) => (typeof res.headers[n] === 'string' ? (res.headers[n] as string) : undefined);
          if (!responseSignedBy(opts.peerKey, { status, body: raw, signatureInput: h('signature-input'), signature: h('signature'), contentDigest: h('content-digest') }, nonce, url.href)) {
            return reject(new RoadCallError(`The answer (${status}) wasn't signed by that Square's key.`, status, null));
          }
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(raw.toString('utf8'));
          } catch {
            /* not JSON */
          }
          if (status < 200 || status >= 300) {
            // Only the status and a known error code are kept: the other Square's own words never reach the owner (QC11-12).
            const code = (parsed as { error?: unknown } | null)?.error;
            return reject(new RoadCallError(`The other Square refused it (${status}).`, status, typeof code === 'string' && ERROR_CODES.has(code) ? code : null));
          }
          resolve(parsed);
        });
        res.on('error', reject);
      },
    );
    const deadline = setTimeout(() => req.destroy(new RoadCallError('The Square took too long.')), TIMEOUT_MS);
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new RoadCallError('The Square took too long.')));
    req.on('error', (e) => reject(e instanceof RoadCallError ? e : new RoadCallError(`Couldn't reach the Square (${(e as NodeJS.ErrnoException).code ?? 'error'}).`)));
    // The body only once connected (and, for https, the handshake done), after a last check.
    req.on('socket', (sock) => {
      const send = () => {
        // A check that throws (a busy database, say) stops this call, never the process (QC42-8: this runs in a socket
        // event, outside any caller's try).
        let allowed: boolean;
        try {
          allowed = !opts.beforeSend || opts.beforeSend();
        } catch {
          return void req.destroy(new RoadCallError('Stopped before sending: the last check failed.', 0, 'STOPPED'));
        }
        if (!allowed) return void req.destroy(new RoadCallError('Stopped before sending: no longer allowed.', 0, 'STOPPED'));
        req.end(body);
      };
      if (sock.connecting || (isHttps && !(sock as unknown as { authorized?: boolean }).authorized)) sock.once(isHttps ? 'secureConnect' : 'connect', send);
      else send();
    });
  });
}
