import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { A2A_PROTOCOL_VERSION } from '@tensorsquare/contracts';
import { Bytes } from '../bytes.js';

// Calls an agent's own A2A endpoint (a2a_push reachability). Only public addresses are reached unless the Square
// allows private agent URLs (dev, fixtures): the check is made on the address actually connected to (a custom DNS
// lookup), so a name can't resolve to a private one between check and use. Redirects are not followed, responses
// are capped at 256 KB, and a call gives up after 15 s.

// A 64 KB message can take six times that as JSON (\u escapes), plus its envelope (QC13-14).
const MAX_RESPONSE = 1024 * 1024;
const TIMEOUT_MS = 15_000;

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(addr, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return true;
  return blocked.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export class A2ACallError extends Error {}

export interface A2ACallOptions {
  allowPrivate: boolean;
  timeoutMs?: number;
  /**
   * Asked once the connection is up, right before the body is written: false (the recipient was revoked, the
   * Square paused while connecting) abandons the call without sending anything.
   */
  beforeSend?: () => boolean;
}

/** One JSON-RPC call. Resolves with `result`, rejects with A2ACallError (never echoing the response body). */
export function a2aCall(url: string, token: string, method: string, params: unknown, opts: A2ACallOptions): Promise<unknown> {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  if (!isHttps && !(u.protocol === 'http:' && opts.allowPrivate)) return Promise.reject(new A2ACallError('The agent must be reached over https.'));
  // A literal address never goes through the lookup below, so it is checked here against the same ranges.
  const literal = u.hostname.replace(/^\[|\]$/g, '');
  if (!opts.allowPrivate && net.isIP(literal) !== 0 && isPrivateAddress(literal)) return Promise.reject(new A2ACallError('The agent is at a private address.'));
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addrs) => {
      if (err) return cb(err, '', 0);
      const ok = addrs.filter((a) => opts.allowPrivate || !isPrivateAddress(a.address));
      if (ok.length === 0) return cb(new A2ACallError('The agent resolved to a private address.') as NodeJS.ErrnoException, '', 0);
      if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, ok);
      cb(null, ok[0]!.address, ok[0]!.family);
    });
  };
  return new Promise((resolve, reject) => {
    const req = (isHttps ? https : http).request(
      u,
      {
        method: 'POST',
        lookup,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'a2a-version': A2A_PROTOCOL_VERSION,
          'content-length': Buffer.byteLength(body),
          'user-agent': 'TensorSquare/0.1',
        },
        timeout: opts.timeoutMs ?? TIMEOUT_MS,
      },
      (res) => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume();
          return reject(new A2ACallError(`The agent answered HTTP ${res.statusCode}.`));
        }
        let size = 0;
        const received = new Bytes();
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE) {
            req.destroy(new A2ACallError('The agent sent too much.'));
            return;
          }
          received.push(c);
        });
        res.on('end', () => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(received.toBuffer().toString('utf8'));
          } catch {
            return reject(new A2ACallError("The agent's answer wasn't JSON."));
          }
          const o = parsed as { jsonrpc?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
          if (!o || typeof o !== 'object' || o.jsonrpc !== '2.0') return reject(new A2ACallError("The agent's answer wasn't JSON-RPC."));
          if (o.error) return reject(new A2ACallError(`The agent returned error ${typeof o.error.code === 'number' ? o.error.code : '?'}.`));
          resolve(o.result);
        });
        res.on('error', reject);
      },
    );
    // One deadline for the whole call (lookup, connect, response), not only for silence on the socket: an endpoint
    // trickling bytes can't hold the worker.
    const deadline = setTimeout(() => req.destroy(new A2ACallError('The agent took too long.')), opts.timeoutMs ?? TIMEOUT_MS);
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new A2ACallError('The agent took too long.')));
    req.on('error', (e) => reject(e instanceof A2ACallError ? e : new A2ACallError(`Couldn't connect (${(e as NodeJS.ErrnoException).code ?? 'error'}).`)));
    // The body is written only once connected (and, for https, the handshake done), after a last check.
    req.on('socket', (sock) => {
      // In a socket callback: anything it throws (the guard's own database work, a full disk) ends this call, never
      // the worker (QC24-11).
      const send = () => {
        try {
          if (opts.beforeSend && !opts.beforeSend()) return void req.destroy(new A2ACallError('Stopped before sending: no longer allowed.'));
          req.end(body);
        } catch {
          req.destroy(new A2ACallError('Stopped before sending: the last check failed.'));
        }
      };
      if (sock.connecting || (isHttps && !(sock as unknown as { encrypted?: boolean; authorized?: boolean }).authorized)) sock.once(isHttps ? 'secureConnect' : 'connect', send);
      else send();
    });
  });
}
