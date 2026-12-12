import { lookup as dnsLookup, promises as dnsPromises, type LookupAddress } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

// Outbound requests to addresses an owner or an app supplied (webhooks, event callbacks): HTTPS only, never a redirect,
// and never to a private, loopback, link-local or otherwise non-public address. The address is checked as the
// connection is made, on what the name resolves to then (a name that resolved to a public address when it was saved and
// to this server's own network later is refused), and the connection goes to the address that was checked. Tailscale's
// range (100.64.0.0/10) counts as private: nothing outside TensorBank's own listeners is reachable that way.
//
// One exception, which the caller asks for (`tailnet`) and the server's configuration names: a webhook trigger the owner
// added (triggers.ts, kind webhook) may call a tailnet machine listed in TB_TAILNET_WEBHOOK_HOSTS (the owner's PC, where
// T3 Code is served by `tailscale serve`). Such a name is looked up only through Tailscale's own resolver (100.100.100.100,
// so the system's DNS needn't be Tailscale's), every address it gives must be a Tailscale address and none this machine's
// own, and its certificate is checked as for any other. Nothing else (an app's event subscription, a page read) may.

export class SafeFetchError extends Error {
  constructor(
    message: string,
    /** Why, in a fixed word (the callback errors of MCP Events use these). */
    readonly reason: 'bad_url' | 'blocked_address' | 'connection_refused' | 'timeout' | 'tls_error' | 'too_large' | 'network',
  ) {
    super(message);
  }
}

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64: names an IPv4 address (checked below)
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const)
  blocked.addSubnet(net, bits, 'ipv6');

/** Whether an IP address is one TensorBank never connects out to. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family !== 6) return true;
  // An IPv4 address written as IPv6 (::ffff:10.0.0.1, ::ffff:a00:1, ::10.0.0.1) is judged as the IPv4 address it is.
  const h = hextets(address);
  if (!h) return true;
  if (h.slice(0, 5).every((x) => x === 0) && (h[5] === 0xffff || h[5] === 0)) {
    if (h[5] === 0 && h[6] === 0 && h[7]! <= 1) return true; // :: and ::1
    return blocked.check([h[6]! >> 8, h[6]! & 255, h[7]! >> 8, h[7]! & 255].join('.'), 'ipv4');
  }
  return blocked.check(address, 'ipv6');
}

/** An IPv6 address as its eight 16-bit groups (a trailing dotted IPv4 part counted as two), or null. */
function hextets(address: string): number[] | null {
  let s = address.toLowerCase().split('%')[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = v4[1]!.split('.').map(Number);
    if (p.some((x) => x > 255)) return null;
    s = s.slice(0, -v4[1]!.length) + `${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

export type Lookup = (hostname: string, cb: (err: Error | null, addresses: LookupAddress[]) => void) => void;

const systemLookup: Lookup = (hostname, cb) => dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => cb(err, addresses ?? []));

// ---------------------------------------------------------------------------------------------------------------
// Tailnet machines an owner's webhook may call (see the top of this file)

let tailnetHosts = new Set<string>();

/** The tailnet names owner webhooks may call (config TB_TAILNET_WEBHOOK_HOSTS); set once at start-up. */
export function allowTailnetHosts(hosts: string[]): void {
  tailnetHosts = new Set(hosts.map((h) => h.toLowerCase()));
}

const tailnetRanges = new BlockList();
tailnetRanges.addSubnet('100.64.0.0', 10, 'ipv4');
tailnetRanges.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

/** Whether an address is a Tailscale one (100.64.0.0/10, fd7a:115c:a1e0::/48). */
export function isTailnetAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? tailnetRanges.check(address, 'ipv4') : family === 6 ? tailnetRanges.check(address, 'ipv6') : false;
}

/** This machine's own addresses: a listed name that comes to point at this server is refused. */
function ownAddresses(): Set<string> {
  return new Set(
    Object.values(networkInterfaces())
      .flat()
      .map((i) => i?.address.toLowerCase())
      .filter((a): a is string => !!a),
  );
}

/** Looks a tailnet name up through Tailscale's resolver only (MagicDNS at 100.100.100.100). */
const quad100Lookup: Lookup = (hostname, cb) => {
  const r = new dnsPromises.Resolver({ timeout: 3000, tries: 2 });
  r.setServers(['100.100.100.100']);
  const none = () => [] as string[];
  void Promise.all([r.resolve4(hostname).catch(none), r.resolve6(hostname).catch(none)]).then(([v4, v6]) =>
    cb(null, [...v4.map((address) => ({ address, family: 4 })), ...v6.map((address) => ({ address, family: 6 }))]),
  );
};

/** Whether this call may go to this host as a listed tailnet machine. */
function tailnetTarget(host: string, tailnet: boolean | undefined): boolean {
  return !!tailnet && !isIP(host) && tailnetHosts.has(host.toLowerCase());
}

/**
 * A URL TensorBank may call out to: https, no credentials in it, a public host name or address (or, when the caller
 * asks for it, a listed tailnet machine). Throws SafeFetchError.
 */
export function checkOutboundUrl(raw: string, opts: { tailnet?: boolean | undefined } = {}): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new SafeFetchError('That is not a URL.', 'bad_url');
  }
  if (u.protocol !== 'https:') throw new SafeFetchError('The address must start with https://.', 'bad_url');
  if (u.username || u.password) throw new SafeFetchError('Put no user name or password in the address.', 'bad_url');
  if (raw.length > 2000) throw new SafeFetchError('That address is too long.', 'bad_url');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (tailnetTarget(host, opts.tailnet)) return u;
  if (isIP(host) && isBlockedAddress(host)) throw new SafeFetchError('That address is on a private or local network.', 'blocked_address');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.ts\.net)$/i.test(host)) throw new SafeFetchError('That address is on a private or local network.', 'blocked_address');
  return u;
}

export interface SafeResponse {
  status: number;
  /** The start of the body (up to maxResponseBytes), as text. */
  body: string;
}

/**
 * A page as safeGet read it (CQ403-2: its own contract, every field required): the bytes as sent, with what says how to
 * read them, where a redirect sends, and whether it was longer than asked for (only its start is here).
 */
export interface PageResponse {
  status: number;
  bytes: Buffer;
  contentType: string | null;
  /** Content-Encoding as sent (gzip, br…), or null: the bytes are as they came, not decoded. */
  contentEncoding: string | null;
  location: string | null;
  truncated: boolean;
}

export interface SafePostOptions {
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Tests only: a stand-in resolver, and a stand-in for https.request (CQ402-1). */
  lookup?: Lookup;
  request?: typeof request;
  /** An owner's webhook trigger: a listed tailnet machine may be called (see the top of this file). */
  tailnet?: boolean | undefined;
  /** Tests only: this machine's addresses, as a listed tailnet name must not resolve to them. */
  ownAddresses?: string[];
}

/** POSTs to a public https address. Throws SafeFetchError for anything but an HTTP answer (whatever its status). */
export function safePost(rawUrl: string, opts: SafePostOptions): Promise<SafeResponse> {
  return safeRequest('POST', rawUrl, opts).then((r) => ({ status: r.status, body: r.bytes.toString('utf8') }));
}

/**
 * GETs a public https address (the guided first workflow reads a page the owner pasted: firstrun.ts), checked as safePost
 * is: https only, the address resolved as the connection is made and only a public one used. A redirect is an answer
 * like any other (its location in headers): the caller follows it, checking each address again.
 */
export function safeGet(rawUrl: string, opts: { headers?: Record<string, string>; timeoutMs?: number; maxResponseBytes?: number; lookup?: Lookup; request?: typeof request } = {}): Promise<PageResponse> {
  return safeRequest('GET', rawUrl, { headers: opts.headers ?? {}, body: '', ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}), ...(opts.maxResponseBytes ? { maxResponseBytes: opts.maxResponseBytes } : {}), ...(opts.lookup ? { lookup: opts.lookup } : {}), ...(opts.request ? { request: opts.request } : {}) });
}

function safeRequest(method: 'GET' | 'POST', rawUrl: string, opts: SafePostOptions): Promise<PageResponse> {
  const u = checkOutboundUrl(rawUrl, { tailnet: opts.tailnet });
  // A listed tailnet machine: looked up through Tailscale only, and only its Tailscale addresses (not this server's own).
  const viaTailnet = tailnetTarget(u.hostname, opts.tailnet);
  const resolve = opts.lookup ?? (viaTailnet ? quad100Lookup : systemLookup);
  const own = viaTailnet ? (opts.ownAddresses ? new Set(opts.ownAddresses.map((a) => a.toLowerCase())) : ownAddresses()) : null;
  const refused = (address: string) => (viaTailnet ? !isTailnetAddress(address) || own!.has(address.toLowerCase()) : isBlockedAddress(address));
  const max = opts.maxResponseBytes ?? 64 * 1024;
  return new Promise<PageResponse>((done, fail) => {
    let settled = false;
    const finish = (err: SafeFetchError | null, res?: PageResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) fail(err);
      else done(res!);
    };
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const options: RequestOptions = {
      protocol: 'https:',
      hostname: host,
      port: u.port || '443',
      path: `${u.pathname}${u.search}`,
      method,
      headers: method === 'POST' ? { ...opts.headers, 'content-length': String(Buffer.byteLength(opts.body)) } : opts.headers,
      agent: false,
      // The name is resolved here, as the connection is made, and only a public address is used (a listed tailnet
      // machine: only a Tailscale one).
      lookup: ((hostname: string, o: { all?: boolean }, cb: (...args: unknown[]) => void) => {
        resolve(hostname, (err, addresses) => {
          if (err) return cb(err);
          if (!addresses.length) return cb(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }));
          if (addresses.some((a) => refused(a.address))) return cb(Object.assign(new Error('blocked address'), { code: 'TB_BLOCKED' }));
          if (o?.all) cb(null, addresses);
          else cb(null, addresses[0]!.address, addresses[0]!.family);
        });
      }) as unknown as RequestOptions['lookup'],
    };
    if (!isIP(host)) options.servername = host;
    const req = (opts.request ?? request)(
      options,
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        // More than max arrived (one byte past it is enough to know): the rest isn't read. A body of exactly max is whole.
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (truncated) return;
          chunks.push(c);
          size += c.length;
          if (size > max) (truncated = true, res.destroy());
        });
        const header = (h: string | string[] | undefined) => (Array.isArray(h) ? (h[0] ?? null) : (h ?? null));
        const answer = () =>
          finish(null, {
            status: res.statusCode ?? 0,
            bytes: Buffer.concat(chunks).subarray(0, max),
            contentType: header(res.headers['content-type']),
            contentEncoding: header(res.headers['content-encoding']),
            location: header(res.headers.location),
            truncated,
          });
        res.on('end', answer);
        // Closed or failed before its end: an answer only if it was cut at the limit on purpose. Otherwise a GET (a page
        // to keep) fails rather than pass a part for the whole (QC402-3); a POST's answer is its status, as before.
        const broken = () => {
          if (truncated || res.complete || method === 'POST') answer();
          else finish(new SafeFetchError('The answer was cut off before its end.', 'network'));
        };
        res.on('close', broken);
        res.on('error', broken);
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish(new SafeFetchError('No answer in time.', 'timeout'));
    }, opts.timeoutMs ?? 10_000);
    req.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? '';
      if (code === 'TB_BLOCKED') finish(new SafeFetchError('That address is on a private or local network.', 'blocked_address'));
      else if (code === 'ECONNREFUSED') finish(new SafeFetchError('The connection was refused.', 'connection_refused'));
      else if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') finish(new SafeFetchError('No answer in time.', 'timeout'));
      else if (/CERT|SSL|TLS|ERR_TLS/i.test(code)) finish(new SafeFetchError('The secure connection failed.', 'tls_error'));
      else finish(new SafeFetchError('The address could not be reached.', 'network'));
    });
    req.end(opts.body);
  });
}

/**
 * The poster outbound calls go through: safePost, or (tests) a fetch stand-in, read the same way (never following a
 * redirect: a 3xx is an answer like any other).
 */
export type Poster = (url: string, init: { headers: Record<string, string>; body: string; timeoutMs?: number; tailnet?: boolean | undefined }) => Promise<SafeResponse>;

export const defaultPoster: Poster = (url, init) => safePost(url, init);

export function posterFromFetch(fetchImpl: typeof fetch): Poster {
  return async (url, init) => {
    checkOutboundUrl(url, { tailnet: init.tailnet });
    const res = await fetchImpl(url, { method: 'POST', headers: init.headers, body: init.body, redirect: 'manual', signal: AbortSignal.timeout(init.timeoutMs ?? 10_000) });
    return { status: res.status, body: (await res.text().catch(() => '')).slice(0, 64 * 1024) };
  };
}
