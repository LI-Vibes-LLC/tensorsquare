import { createPublicKey, verify } from 'node:crypto';
import http from 'node:http';
import Database from 'better-sqlite3';
import { canonicalJson } from '@tensorsquare/contracts';

// tensor-commons (B13): the TensorSquare directory, the handle registry and Road rendezvous. It holds only
// what owners chose to publish (Presence: Discoverable, with the directory audience on), and nothing of a Square in
// Stealth or Unlisted, which never sends anything here.
//
// - A listing is signed by its Square's identity key (Ed25519, roads/identity.ts) over its canonical JSON. A handle is
//   the first key's that lists it, for good: a later listing or unlisting under that handle must be signed by the same
//   key (the registry). Each statement carries its time; one older than the last taken, or more than 10 minutes off
//   this host's clock, is refused (no replay).
// - Listings are what the Square shows the public: its name, its public fields, tags and the agents it shows. A
//   listing not refreshed for three days is no longer shown (a Square that stopped without unlisting).
// - Reads are public (through the gateway): the directory, with search, and a handle's address (rendezvous). A handle
//   not listed now answers as one never seen.
// - Writes come only from Squares on this host: a request the gateway forwarded (it sets X-Forwarded-For) may read and
//   never write.
// - Impressions (B15): each time a listing is in the directory's results, or its handle is looked up, counted a day at a
//   time (no one's address, nothing about who asked), kept 90 days; only its Square reads them, signed, from this host.

export const LISTING_TTL_MS = 3 * 86_400_000;
const CLOCK_SKEW_MS = 10 * 60_000;
// The largest listing Presence allows (QC42-7: five public fields of 1,000 characters, thirty agents with 300-character
// descriptions, in any script: up to 4 bytes a character, escaped in JSON), with room for its signature.
const BODY_LIMIT = 192 * 1024;
// Bodies being read at once, and how long each may take (QC42-5): past either, refused or cut off.
export const UPLOADS = { max: 8, deadlineMs: 10_000 };
const HANDLE = /^[a-z][a-z0-9-]{1,30}$/;

export interface Listing {
  v: 1;
  handle: string;
  url: string;
  did: string;
  key: string;
  name: string;
  fields: Record<string, unknown>;
  tags: string[];
  agents: { name: string; vendor: string | null; good_at: string }[];
  issued_at: string;
}

export interface Unlisting {
  v: 1;
  handle: string;
  key: string;
  action: 'unlist';
  issued_at: string;
}

const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');

/** A signature by the raw Ed25519 key `key` (base64url) over the statement's canonical JSON. */
export function verifySigned(statement: { key: string }, signature: string): boolean {
  try {
    // The one canonical form (QC44-3): 43 base64url characters that decode to 32 bytes and back to themselves, so a
    // key can't be written several ways (to hold several handles, or to be stored huge).
    if (typeof statement.key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(statement.key)) return false;
    const raw = Buffer.from(statement.key, 'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== statement.key) return false;
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(canonicalJson(statement)), pub, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

export function openStore(file: string): Database.Database {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS handles (handle TEXT PRIMARY KEY, key TEXT NOT NULL, created_at TEXT NOT NULL, last_issued_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS listings (handle TEXT PRIMARY KEY REFERENCES handles(handle), body TEXT NOT NULL, search TEXT NOT NULL, refreshed_ms INTEGER NOT NULL);
  `);
  // Directory impressions (B15): how often each listing was shown in the directory's results or looked up by its handle,
  // a count a day (nothing about who asked). Read only by the Square that holds the handle (readImpressions).
  db.exec('CREATE TABLE IF NOT EXISTS impressions (handle TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (handle, day, kind))');
  // The last read statement taken for a handle: a read is never replayed, and never uses up a listing's time.
  if (!(db.prepare("SELECT 1 FROM pragma_table_info('handles') WHERE name = 'last_read_at'").get())) db.exec("ALTER TABLE handles ADD COLUMN last_read_at TEXT NOT NULL DEFAULT ''");
  // Tags apart, to filter on in SQL (QC43-3); added to a store from before.
  if (!(db.prepare("SELECT 1 FROM pragma_table_info('listings') WHERE name = 'tags'").get())) db.exec("ALTER TABLE listings ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  // Tags as searched (QC44-5, QC44-6): lowercased by the same JavaScript as a query, filled in for listings from before.
  if ((db.pragma('user_version', { simple: true }) as number) < 1) {
    const set = db.prepare('UPDATE listings SET tags = ? WHERE handle = ?');
    db.transaction(() => {
      for (const r of db.prepare('SELECT handle, body FROM listings').all() as { handle: string; body: string }[]) {
        const tags = (JSON.parse(r.body) as { tags?: unknown }).tags;
        set.run(JSON.stringify(Array.isArray(tags) ? tags.filter((t): t is string => typeof t === 'string').map(tagKey) : []), r.handle);
      }
      db.pragma('user_version = 1');
    })();
  }
  return db;
}

type Answer = { status: number; body: unknown };
const refuse = (status: number, error: string, message: string): Answer => ({ status, body: { error, message } });

function checkStatement(db: Database.Database, s: { handle?: unknown; key?: unknown; issued_at?: unknown }, now: number): Answer | null {
  if (typeof s.handle !== 'string' || !HANDLE.test(s.handle) || typeof s.key !== 'string' || typeof s.issued_at !== 'string') return refuse(400, 'INVALID_REQUEST', 'A handle, a key and a time.');
  const at = Date.parse(s.issued_at);
  if (!Number.isFinite(at) || Math.abs(at - now) > CLOCK_SKEW_MS) return refuse(400, 'STALE', 'That statement is too old or from the future.');
  const have = db.prepare('SELECT key, last_issued_at FROM handles WHERE handle = ?').get(s.handle) as { key: string; last_issued_at: string } | undefined;
  if (have && have.key !== s.key) return refuse(409, 'HANDLE_TAKEN', 'That handle belongs to another Square.');
  if (have && Date.parse(have.last_issued_at) >= at) return refuse(409, 'STALE', 'A newer statement for this handle was already taken.');
  return null;
}

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

/** A listing: checked, its handle registered (first key) or matched, and kept. */
export function putListing(db: Database.Database, raw: { listing?: unknown; signature?: unknown }, now = Date.now()): Answer {
  const l = raw.listing as Listing | undefined;
  if (!l || typeof l !== 'object' || l.v !== 1 || typeof raw.signature !== 'string') return refuse(400, 'INVALID_REQUEST', 'A listing and its signature.');
  let url: URL;
  try {
    url = new URL(l.url);
  } catch {
    return refuse(400, 'INVALID_REQUEST', 'The listing needs its Square’s address.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && process.env.TC_ALLOW_LOOPBACK_URLS === '1' && url.hostname === '127.0.0.1')) return refuse(400, 'INVALID_REQUEST', 'A public https address.');
  // The identity named is the address's own (did:web, roads/identity.ts didFor).
  if (l.did !== `did:web:${url.hostname}${url.port ? `%3A${url.port}` : ''}`) return refuse(400, 'INVALID_REQUEST', 'The listing’s identity must be its address’s.');
  if (!Array.isArray(l.tags) || !Array.isArray(l.agents) || typeof l.fields !== 'object' || l.fields === null) return refuse(400, 'INVALID_REQUEST', 'Tags, agents and fields.');
  if (!verifySigned(l, raw.signature)) return refuse(401, 'BAD_SIGNATURE', 'The signature doesn’t match the listing’s key.');
  return db
    .transaction((): Answer => {
      const bad = checkStatement(db, l, now);
      if (bad) return bad;
      // One handle per key (QC43-3): a Square has one; a key can't fill the directory with handles.
      const other = db.prepare('SELECT handle FROM handles WHERE key = ? AND handle != ?').get(l.key, l.handle);
      if (other) return refuse(409, 'HANDLE_TAKEN', 'This Square already holds another handle.');
      // And the registry as a whole is bounded: a new handle past it is refused (an operator raises it, TC_MAX_HANDLES).
      if (!db.prepare('SELECT 1 FROM handles WHERE handle = ?').get(l.handle) && (db.prepare('SELECT COUNT(*) AS n FROM handles').get() as { n: number }).n >= Number(process.env.TC_MAX_HANDLES ?? 10_000)) return refuse(503, 'FULL', 'The directory is full.');
      const iso = new Date(now).toISOString();
      db.prepare('INSERT INTO handles (handle, key, created_at, last_issued_at) VALUES (?, ?, ?, ?) ON CONFLICT(handle) DO UPDATE SET last_issued_at = excluded.last_issued_at').run(l.handle, l.key, iso, l.issued_at);
      const shown = {
        handle: l.handle,
        url: url.origin,
        did: str(l.did, 300),
        key: l.key,
        name: str(l.name, 80),
        fields: publicFields(l.fields),
        tags: l.tags.filter((t): t is string => typeof t === 'string').slice(0, 20).map((t) => t.slice(0, 40)),
        agents: l.agents.slice(0, 30).map((a) => ({ name: str(a?.name, 80), vendor: typeof a?.vendor === 'string' ? a.vendor.slice(0, 40) : null, good_at: str(a?.good_at, 300) })),
        updated_at: l.issued_at,
      };
      const search = [shown.handle, shown.name, ...shown.tags, JSON.stringify(shown.fields), ...shown.agents.map((a) => `${a.name} ${a.good_at}`)].join(' ').toLowerCase();
      db.prepare('INSERT INTO listings (handle, body, search, tags, refreshed_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(handle) DO UPDATE SET body = excluded.body, search = excluded.search, tags = excluded.tags, refreshed_ms = excluded.refreshed_ms').run(l.handle, JSON.stringify(shown), search, JSON.stringify(shown.tags.map(tagKey)), now);
      return { status: 200, body: { listed: true, handle: l.handle } };
    })
    .immediate();
}

/** An unlisting: the listing goes; the handle stays its key's. */
export function unlist(db: Database.Database, raw: { statement?: unknown; signature?: unknown }, now = Date.now()): Answer {
  const s = raw.statement as Unlisting | undefined;
  if (!s || typeof s !== 'object' || s.v !== 1 || s.action !== 'unlist' || typeof raw.signature !== 'string') return refuse(400, 'INVALID_REQUEST', 'An unlisting and its signature.');
  if (!verifySigned(s, raw.signature)) return refuse(401, 'BAD_SIGNATURE', 'The signature doesn’t match the statement’s key.');
  return db
    .transaction((): Answer => {
      const bad = checkStatement(db, s, now);
      if (bad) return bad;
      // An unlisting never makes a handle (QC44-1): one never listed has nothing to withdraw (and takes no place).
      const updated = db.prepare('UPDATE handles SET last_issued_at = ? WHERE handle = ?').run(s.issued_at, s.handle).changes;
      if (updated === 1) db.prepare('DELETE FROM listings WHERE handle = ?').run(s.handle);
      return { status: 200, body: { listed: false, handle: s.handle } };
    })
    .immediate();
}

/** The directory: current listings, matching every word of `q` and the tag, if given; newest first. */
export function directory(db: Database.Database, opts: { q?: string; tag?: string; limit?: number }, now = Date.now()): unknown[] {
  // Filtered and limited in SQL (QC43-3): only the page asked for is ever read out and parsed.
  const words = (opts.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const tag = opts.tag ? tagKey(opts.tag.slice(0, 40)) : undefined;
  // Whole numbers only reach SQL (M2-20): a fractional or missing limit is the default.
  const limit = Math.min(Math.max(Number.isInteger(opts.limit) ? (opts.limit as number) : 50, 1), 100);
  const where = ['refreshed_ms > ?', ...words.map(() => 'instr(search, ?) > 0'), ...(tag ? ["EXISTS (SELECT 1 FROM json_each(listings.tags) WHERE json_each.value = ?)"] : [])];
  const rows = db.prepare(`SELECT body FROM listings WHERE ${where.join(' AND ')} ORDER BY refreshed_ms DESC LIMIT ?`).all(now - LISTING_TTL_MS, ...words, ...(tag ? [tag] : []), limit) as { body: string }[];
  return rows.map((r) => JSON.parse(r.body) as unknown);
}

/** Rendezvous: a listed handle's address, identity and key; any other answers as never seen. */
export function lookup(db: Database.Database, handle: string, now = Date.now()): { handle: string; url: string; did: string; key: string; name: string } | null {
  if (!HANDLE.test(handle)) return null;
  const r = db.prepare('SELECT body FROM listings WHERE handle = ? AND refreshed_ms > ?').get(handle, now - LISTING_TTL_MS) as { body: string } | undefined;
  if (!r) return null;
  const b = JSON.parse(r.body) as { handle: string; url: string; did: string; key: string; name: string };
  return { handle: b.handle, url: b.url, did: b.did, key: b.key, name: b.name };
}

export type ImpressionKind = 'directory' | 'lookup';
/** Days of impressions kept, and days a Square reads back. */
export const IMPRESSIONS = { keepDays: 90, readDays: 30, maxPending: 50_000 };

/**
 * Impressions counted in memory and written a minute at a time (a public read never waits on the disk, and reading
 * the directory over and over costs it nothing more than a count). At most IMPRESSIONS.maxPending kinds of count wait
 * at once; past that, more are dropped until the next write.
 */
export class ImpressionCounter {
  #pending = new Map<string, number>();
  constructor(private readonly db: Database.Database) {}

  count(handles: string[], kind: ImpressionKind, now: number): void {
    const day = new Date(now).toISOString().slice(0, 10);
    for (const h of handles) {
      const k = `${day}|${kind}|${h}`;
      const n = this.#pending.get(k);
      if (n !== undefined) this.#pending.set(k, n + 1);
      else if (this.#pending.size < IMPRESSIONS.maxPending) this.#pending.set(k, 1);
    }
  }

  flush(now: number): void {
    const pending = this.#pending;
    this.#pending = new Map();
    const cutoff = new Date(now - IMPRESSIONS.keepDays * 86_400_000).toISOString().slice(0, 10);
    try {
      const add = this.db.prepare('INSERT INTO impressions (handle, day, kind, n) VALUES (?, ?, ?, ?) ON CONFLICT(handle, day, kind) DO UPDATE SET n = n + excluded.n');
      this.db.transaction(() => {
        for (const [k, n] of pending) {
          const [day, kind, handle] = k.split('|') as [string, string, string];
          add.run(handle, day, kind, n);
        }
        this.db.prepare('DELETE FROM impressions WHERE day < ?').run(cutoff);
      })();
    } catch (e) {
      // Not written (QC48-4): the batch waits for the next write, merged with what came in since, within the same bound.
      for (const [k, n] of pending) {
        const have = this.#pending.get(k);
        if (have !== undefined) this.#pending.set(k, have + n);
        else if (this.#pending.size < IMPRESSIONS.maxPending) this.#pending.set(k, n);
      }
      throw e;
    }
  }
}

export interface ImpressionsRead {
  v: 1;
  handle: string;
  key: string;
  action: 'impressions';
  issued_at: string;
}

/**
 * A Square reads its own impressions: a statement signed by its handle's key, newer than the last read it made (no
 * replay), from this host. A handle never listed has none, and reading takes no place in the registry.
 */
export function readImpressions(db: Database.Database, raw: { statement?: unknown; signature?: unknown }, now = Date.now()): Answer {
  const s = raw.statement as ImpressionsRead | undefined;
  if (!s || typeof s !== 'object' || s.v !== 1 || s.action !== 'impressions' || typeof raw.signature !== 'string') return refuse(400, 'INVALID_REQUEST', 'A read statement and its signature.');
  if (typeof s.handle !== 'string' || !HANDLE.test(s.handle) || typeof s.issued_at !== 'string') return refuse(400, 'INVALID_REQUEST', 'A handle, a key and a time.');
  if (!verifySigned(s, raw.signature)) return refuse(401, 'BAD_SIGNATURE', 'The signature doesn’t match the statement’s key.');
  const at = Date.parse(s.issued_at);
  if (!Number.isFinite(at) || Math.abs(at - now) > CLOCK_SKEW_MS) return refuse(400, 'STALE', 'That statement is too old or from the future.');
  return db
    .transaction((): Answer => {
      const have = db.prepare('SELECT key, last_read_at FROM handles WHERE handle = ?').get(s.handle) as { key: string; last_read_at: string } | undefined;
      if (!have) return { status: 200, body: { handle: s.handle, days: [] } };
      if (have.key !== s.key) return refuse(409, 'HANDLE_TAKEN', 'That handle belongs to another Square.');
      if (have.last_read_at && Date.parse(have.last_read_at) >= at) return refuse(409, 'STALE', 'A newer read for this handle was already taken.');
      db.prepare('UPDATE handles SET last_read_at = ? WHERE handle = ?').run(s.issued_at, s.handle);
      const since = new Date(now - IMPRESSIONS.readDays * 86_400_000).toISOString().slice(0, 10);
      const days = db.prepare('SELECT day, kind, n FROM impressions WHERE handle = ? AND day >= ? ORDER BY day DESC, kind').all(s.handle, since);
      return { status: 200, body: { handle: s.handle, days } };
    })
    .immediate();
}

/**
 * Public reads being answered at once (QC49-1): at most maxAnswers, holding at most maxBytes together (past either,
 * 503 at once); a directory page at most pageBytes (fewer Squares, and `more: true`); each answer sent within deadlineMs
 * (a reader that stops reading is cut off). An answer's bytes count until it has ended. Sized well inside the service's
 * 150 MB.
 */
export const READS = { maxAnswers: 64, maxBytes: 32 * 1024 * 1024, pageBytes: 1024 * 1024, deadlineMs: 30_000 };

function send(res: http.ServerResponse, a: Answer): void {
  if (res.headersSent) return;
  const text = JSON.stringify(a.body);
  res.writeHead(a.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(Buffer.byteLength(text)), 'x-content-type-options': 'nosniff' });
  res.end(text);
}

export function createCommons(db: Database.Database, now: () => number = Date.now, flushMs = 60_000): http.Server {
  let uploading = 0;
  let answering = 0;
  let answeringBytes = 0;
  // Whether the answer was taken to be sent (QC50-4: only what is shown is counted as shown).
  const sendRead = (res: http.ServerResponse, a: Answer): boolean => {
    const text = JSON.stringify(a.body);
    const n = Buffer.byteLength(text);
    if (res.headersSent) return false;
    if (answering >= READS.maxAnswers || answeringBytes + n > READS.maxBytes) {
      send(res, refuse(503, 'BUSY', 'Busy: try again in a moment.'));
      return false;
    }
    answering++;
    answeringBytes += n;
    let freed = false;
    const free = () => {
      if (freed) return;
      freed = true;
      answering--;
      answeringBytes -= n;
      clearTimeout(deadline);
    };
    const deadline = setTimeout(() => {
      free();
      res.destroy();
    }, READS.deadlineMs);
    deadline.unref();
    res.once('close', free);
    res.writeHead(a.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(n), 'x-content-type-options': 'nosniff' });
    res.end(text);
    return true;
  };
  const impressions = new ImpressionCounter(db);
  const flushing = setInterval(() => {
    try {
      impressions.flush(now());
    } catch {
      // The next minute tries again with what has come in since; these counts are lost.
    }
  }, flushMs);
  flushing.unref();
  const server = http.createServer((req, res) => {
    // Forwarded by the gateway (the public): reads only.
    const fromHost = req.headers['x-forwarded-for'] === undefined && (req.socket.remoteAddress ?? '').match(/^(127\.|::1$|::ffff:127\.)/) !== null;
    try {
      // Inside the error boundary (QC42-2): a target that isn't a URL is a 400, never the process.
      let u: URL;
      try {
        u = new URL(req.url ?? '/', 'http://commons');
      } catch {
        return send(res, refuse(400, 'INVALID_REQUEST', 'That address can’t be read.'));
      }
      if (req.method === 'GET' && u.pathname === '/directory') {
        // A page size is a whole number (M2-20): anything else is the client's mistake, a 400, never a 500 from SQLite.
        const asked = u.searchParams.get('limit');
        if (asked !== null && !/^[0-9]{1,6}$/.test(asked)) return send(res, refuse(400, 'INVALID_REQUEST', 'limit is a whole number of Squares (1 to 100).'));
        const found = directory(db, { q: u.searchParams.get('q') ?? undefined, tag: u.searchParams.get('tag') ?? undefined, limit: asked === null ? 50 : Number(asked) }, now()) as { handle: string }[];
        // A page within READS.pageBytes (QC49-1): the Squares that fit, and whether more matched.
        const squares: { handle: string }[] = [];
        let bytes = 0;
        for (const s of found) {
          bytes += Buffer.byteLength(JSON.stringify(s)) + 1;
          if (bytes > READS.pageBytes && squares.length > 0) break;
          squares.push(s);
        }
        if (sendRead(res, { status: 200, body: { squares, ...(squares.length < found.length ? { more: true } : {}) } })) impressions.count(squares.map((s) => s.handle), 'directory', now());
        return;
      }
      const h = /^\/handles\/([a-z0-9-]{1,31})$/.exec(u.pathname);
      if (req.method === 'GET' && h) {
        const found = lookup(db, h[1]!, now());
        if (sendRead(res, found ? { status: 200, body: found } : refuse(404, 'NOT_FOUND', 'No Square listed under that handle.')) && found) impressions.count([found.handle], 'lookup', now());
        return;
      }
      if (req.method === 'GET' && u.pathname === '/healthz') return send(res, { status: 200, body: { ok: true } });
      if (req.method === 'POST' && (u.pathname === '/listings' || u.pathname === '/unlist' || u.pathname === '/impressions')) {
        if (!fromHost) return send(res, refuse(403, 'FORBIDDEN', 'Squares list themselves from their own host.'));
        if (uploading >= UPLOADS.max) return send(res, refuse(503, 'BUSY', 'Busy: try again in a moment.'));
        uploading++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          uploading--;
          clearTimeout(deadline);
        };
        const deadline = setTimeout(() => {
          release();
          req.destroy();
        }, UPLOADS.deadlineMs);
        req.on('close', release);
        req.on('error', release);
        // Into one buffer, never kept as the pieces it came in (as QC41-3 found for the embedder).
        const buf = Buffer.allocUnsafe(BODY_LIMIT);
        let size = 0;
        req.on('data', (c: Buffer) => {
          if (size + c.length > BODY_LIMIT) {
            send(res, refuse(413, 'PAYLOAD_TOO_LARGE', 'A listing is at most 192 KB.'));
            release();
            return void req.destroy();
          }
          c.copy(buf, size);
          size += c.length;
        });
        req.on('end', () => {
          release();
          if (res.headersSent) return;
          let body: unknown;
          try {
            body = JSON.parse(buf.subarray(0, size).toString('utf8'));
          } catch {
            return send(res, refuse(400, 'INVALID_REQUEST', 'JSON, please.'));
          }
          if (typeof body !== 'object' || body === null) return send(res, refuse(400, 'INVALID_REQUEST', 'A JSON object, please.'));
          try {
            send(res, u.pathname === '/listings' ? putListing(db, body as never, now()) : u.pathname === '/unlist' ? unlist(db, body as never, now()) : readImpressions(db, body as never, now()));
          } catch {
            send(res, refuse(500, 'INTERNAL', 'Something went wrong.'));
          }
        });
        return;
      }
      send(res, refuse(404, 'NOT_FOUND', 'Not found.'));
    } catch {
      send(res, refuse(500, 'INTERNAL', 'Something went wrong.'));
    }
  });
  server.on('close', () => {
    clearInterval(flushing);
    try {
      impressions.flush(now());
    } catch {
      // Closing anyway.
    }
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  return server;
}

/** A listing's fields, as Presence has them and no larger (QC43-3): the known text fields and links, each within its limit. */
function publicFields(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['who', 'why', 'not_interested', 'how_to_reach', 'limitations', 'looking_for'] as const) {
    if (typeof raw[k] === 'string' && raw[k]) out[k] = (raw[k] as string).slice(0, 1000);
  }
  if (Array.isArray(raw.links)) {
    out.links = raw.links
      .slice(0, 10)
      .filter((l): l is { label: string; url: string } => !!l && typeof l === 'object' && typeof (l as { label?: unknown }).label === 'string' && typeof (l as { url?: unknown }).url === 'string')
      .map((l) => ({ label: l.label.slice(0, 60), url: l.url.slice(0, 300) }));
  }
  return out;
}

/** A tag as it is searched: one JavaScript lowercasing for stored tags and queries alike (QC44-6: SQLite's is ASCII only). */
function tagKey(t: string): string {
  return t.normalize('NFC').toLowerCase();
}
