// One question to another computer and its answer, over Node's plain web module. `fetch` would do the same, and the library behind it takes 20 MB for as long as the app runs.
// What comes back has the names of a `Response`, so a test can answer with a real one.
import type Http from 'node:http';
import { pipeline, type Readable } from 'node:stream';
import zlib from 'node:zlib';
import { http } from './http.ts';

export interface Ask {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Followed by itself unless this says `manual`, a few times, and never from https to http. A key stays with the address it was meant for. */
  redirect?: 'follow' | 'manual';
  /** Every question needs an end: it also lets go of an answer that nobody read. */
  signal: AbortSignal;
  lookup?: import('node:net').LookupFunction;
}
export interface Reply {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null; has(name: string): boolean };
  body: (AsyncIterable<Uint8Array> & { cancel(): Promise<void> }) | null;
  text(): Promise<string>;
  json(): Promise<any>;
}
export type Web = (url: string, o: Ask) => Promise<Reply>;

// Several questions in a row go over one connection. It is let go after three quiet seconds, before the other side would hang up.
const agents = new Map<string, Http.Agent>();
const HOPS = 5;

export const web: Web = (url, o) => ask(new URL(url), o, HOPS);

function ask(url: URL, o: Ask, hops: number): Promise<Reply> {
  const safe = url.protocol === 'https:', lib = safe ? process.getBuiltinModule('node:https') : http, by = `${url.protocol}${o.lookup ? ' by hand' : ''}`;
  if (!agents.has(by)) agents.set(by, new lib.Agent({ keepAlive: true, timeout: 3000, maxFreeSockets: 2 }));
  return new Promise((ok, no) => {
    const req = lib.request(url, {
      method: o.method ?? 'GET', agent: agents.get(by), signal: o.signal, ...(o.lookup ? { lookup: o.lookup } : {}),
      headers: { accept: '*/*', 'accept-encoding': 'gzip, br', ...o.headers, ...(o.body === undefined ? {} : { 'content-length': Buffer.byteLength(o.body) }) },
    }, (res) => {
      const to = res.headers.location;
      if (o.redirect === 'manual' || to === undefined || ![301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) return ok(reply(res));
      res.resume();
      const next = URL.canParse(to, url.href) ? new URL(to, url) : null;
      if (!next || !hops || o.body !== undefined || !(next.protocol === 'https:' || (next.protocol === 'http:' && !safe))) return no(new Error('That address leads somewhere it cannot follow.'));
      const { authorization, ...rest } = o.headers ?? {};
      ok(ask(next, { ...o, headers: next.origin === url.origin && authorization !== undefined ? { ...rest, authorization } : rest }, hops - 1));
    });
    req.on('error', (e) => no(o.signal.aborted ? o.signal.reason : e));
    req.end(o.body);
  });
}

function reply(res: Http.IncomingMessage): Reply {
  const status = res.statusCode ?? 0, how = [204, 205, 304].includes(status) || res.headers['content-length'] === '0' ? null : res.headers['content-encoding']; // some say how they pack an answer that has nothing in it
  let from: Readable | null = null;
  // Unpacked only when somebody reads it. An answer that is cut off ends the reading with an error, packed or not.
  const read = (): Readable => (from ??= how === 'br' ? pipeline(res, zlib.createBrotliDecompress(), () => undefined) : how === 'gzip' ? pipeline(res, zlib.createGunzip(), () => undefined) : res);
  const text = async () => {
    const parts: Uint8Array[] = [];
    for await (const c of read()) parts.push(c);
    return new TextDecoder().decode(Buffer.concat(parts));
  };
  const get = (name: string) => { const v = res.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(', ') : v; };
  return {
    status, ok: status >= 200 && status < 300, headers: { get, has: (n) => get(n) !== null }, text, json: async () => JSON.parse(await text()),
    body: { [Symbol.asyncIterator]: () => read()[Symbol.asyncIterator](), cancel: async () => { res.destroy(); } },
  };
}
