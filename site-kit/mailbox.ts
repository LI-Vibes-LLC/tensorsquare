// The mailbox on the site's server side: votes, the form, and what only the Square may fetch.
// Plain functions of a request, the settings and the checked files of the build. No imports but the shape, so it runs on Cloudflare and in Node.
import { EPISODE_CHOICES, liveProblem, stamp, TEST_CHOICES, type Episode, type Live, type Mail, type Names, type NoLive, type Reveals, type Test, type Votes } from './shape.ts';

/** The part of Cloudflare's database (D1) this file uses. */
export interface Statement {
  bind(...values: unknown[]): Statement;
  run(): Promise<unknown>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}
export interface Db {
  prepare(sql: string): Statement;
  /** All or nothing, in order. */
  batch(statements: Statement[]): Promise<{ results?: unknown[] }[]>;
}
export interface Env {
  /** A database of its own. Never the news list's. */
  MAIL_DB?: Db;
  /** Made by the Square. Without it everything under /api/square/ answers 503. */
  SQUARE_KEY?: string;
}
/** The checked files of the build: path under src/data/square, and what stands in it. */
export type Files = Record<string, unknown>;

const TABLES = [
  // AUTOINCREMENT: a number is never given twice, also after everything was deleted.
  'CREATE TABLE IF NOT EXISTS square_mail (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL)',
  // The random names of messages that were fetched and deleted, so that a late second sending stays one message. No words, nobody's name.
  'CREATE TABLE IF NOT EXISTS square_gone (key TEXT PRIMARY KEY, at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS square_votes (id TEXT NOT NULL, voter TEXT NOT NULL, choice TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (id, voter))',
  'CREATE INDEX IF NOT EXISTS square_votes_at ON square_votes (id, at)',
  // What is left of the votes of something that is long over: how many, and no voter.
  'CREATE TABLE IF NOT EXISTS square_counts (id TEXT NOT NULL, choice TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (id, choice))',
  'CREATE TABLE IF NOT EXISTS square_live (one INTEGER PRIMARY KEY CHECK (one = 1), picture TEXT NOT NULL)',
];
/** New voters for one thing in ten minutes. */
export const FLOOD = 300;
const FLOOD_MS = 10 * 60_000;
/** Messages that wait for the Square before the form says it is full. */
export const FULL = 5000;
const PAGE = 100;
const GONE_MS = 30 * 86_400_000;
/** The random names of voters go this long after the last vote on something that is over. */
const VOTERS_MS = 30 * 86_400_000;

const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' } as const;
const say = (body: unknown, status = 200, more: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...more } });
const no = (code: string, status: number, more: Record<string, string> = {}) => say({ ok: false, code }, status, more);

const ready = new WeakSet<Db>();
/** Makes the tables on first use, and turns a database that fails into an answer. */
async function using(db: Db, act: () => Promise<Response>, failed: () => Response): Promise<Response> {
  try {
    if (!ready.has(db)) {
      await db.batch(TABLES.map((sql) => db.prepare(sql)));
      ready.add(db);
    }
    return await act();
  } catch (e) {
    // The tables may be gone (a database emptied by hand): make them again next time.
    ready.delete(db);
    console.error('mailbox:', e instanceof Error ? e.message : 'the database failed');
    return failed();
  }
}

/** The body, a chunk at a time, and null as soon as it is over the limit: before anything reads it. */
async function capped(request: Request, max: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get('content-length') ?? 0) > max) return null;
  const reader = request.body?.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
/** Strict: letters that are not UTF-8 throw, they are never replaced. */
const decode = (body: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(body);
/** One JSON object, or the status that says why not. */
async function json(request: Request, max: number): Promise<Record<string, unknown> | number> {
  if (!/^application\/json *(;|$)/i.test(request.headers.get('content-type') ?? '')) return 415;
  const body = await capped(request, max);
  if (!body) return 413;
  try {
    const v: unknown = JSON.parse(decode(body));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : 400;
  } catch {
    return 400;
  }
}

/** From the site's own page? A browser says so with every post, and another site cannot make it say something else. */
function fromHere(request: Request): boolean {
  const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
  if (origin !== null) return URL.canParse(origin) && new URL(origin).host === new URL(request.url).host;
  return site !== null ? site === 'same-origin' || site === 'none' : request.method === 'GET';
}

// --- Votes ---------------------------------------------------------------------------------------------------------------

/** One thing of the build that somebody could vote on. No choices: there is nothing to vote on. */
interface Subject { id: string; choices: readonly string[]; hidden: boolean; over: boolean; names?: Names; final?: Record<string, number> }
function subjects(data: Files): Subject[] {
  const names = (data['reveals.json'] ?? {}) as Reveals;
  return Object.entries(data).flatMap(([file, d]): Subject[] => {
    if (file.startsWith('tests/')) {
      const t = d as Test, n = Object.hasOwn(names, t.id) ? (names[t.id] as Names) : undefined, over = t.state === 'closed';
      return [{ id: t.id, choices: t.entries.length === 2 ? TEST_CHOICES : [], hidden: t.state === 'open', over, ...(n ? { names: { A: n.A, B: n.B } } : {}), ...(over && t.votes ? { final: { ...t.votes } } : {}) }];
    }
    if (file.startsWith('episodes/')) {
      const e = d as Episode;
      return [{ id: e.id, choices: e.vote ? EPISODE_CHOICES : [], hidden: !e.winner, over: !!e.winner }];
    }
    return [];
  });
}
type Count = { id: string; choice: string; n: number };
/** The counts of one thing with every choice in it. What a closed test says about itself is final. */
const tally = (s: Subject, rows: Count[]): Record<string, number> => Object.fromEntries(s.choices.map((c) => [c, s.final?.[c] ?? rows.find((r) => r.id === s.id && r.choice === c)?.n ?? 0]));
const shown = (s: Subject, rows: Count[]) => say({ ok: true, ...(s.names ? { names: s.names } : {}), votes: tally(s, rows) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COUNT = `SELECT id, choice, SUM(n) AS n, SUM(mine) AS mine FROM (SELECT id, choice, COUNT(*) AS n, SUM(voter = ?) AS mine FROM square_votes WHERE id = ? GROUP BY id, choice
  UNION ALL SELECT id, choice, n, 0 FROM square_counts WHERE id = ?) GROUP BY id, choice`;
/** Nobody can vote on these any more, so who voted is of no use. The numbers stay. In one step, so a vote is never counted twice or lost. */
async function forgetVoters(db: Db, data: Files, now = Date.now()): Promise<void> {
  for (const s of subjects(data)) if (s.over && s.choices.length) {
    const last = (await db.prepare('SELECT MAX(at) AS at FROM square_votes WHERE id = ?').bind(s.id).first<{ at: number | null }>())?.at;
    if (last == null || last > now - VOTERS_MS) continue;
    await db.batch([
      db.prepare('INSERT INTO square_counts (id, choice, n) SELECT id, choice, COUNT(*) FROM square_votes WHERE id = ? GROUP BY id, choice ON CONFLICT (id, choice) DO UPDATE SET n = n + excluded.n').bind(s.id),
      db.prepare('DELETE FROM square_votes WHERE id = ?').bind(s.id),
    ]);
  }
}

/** POST and GET /api/vote. A body that is no vote at all is `unknown`: it names nothing we know. */
export async function vote(request: Request, env: Env, data: Files): Promise<Response> {
  const post = request.method === 'POST', db = env.MAIL_DB;
  if (!post && request.method !== 'GET') return no('method', 405, { Allow: 'GET, POST' });
  if (!fromHere(request)) return no('forbidden', 403);
  if (!db) return no('not_connected', 503);
  const got = post ? await json(request, 1024) : { id: new URL(request.url).searchParams.get('id') };
  if (typeof got === 'number') return no('unknown', got);
  const s = subjects(data).find((x) => x.id === got.id);
  if (!s) return no('unknown', 404);
  if (!s.choices.length) return no('showcase', 409);
  const down = () => no('not_connected', 503);
  if (!post) {
    if (s.hidden) return no('open', 409);
    return using(db, async () => shown(s, (await db.prepare(COUNT).bind('', s.id, s.id).all<Count>()).results), down);
  }
  if (s.over) return no('closed', 409);
  const choice = got.choice;
  if (typeof choice !== 'string' || !s.choices.includes(choice)) return no('choice', 400);
  if (typeof got.voter !== 'string' || !UUID.test(got.voter)) return no('voter', 400);
  const voter = got.voter.toLowerCase(), now = Date.now();
  return using(db, async () => {
    // One statement decides and writes, so two at the same moment cannot both slip under the limit.
    // Who changes a vote keeps its first time: it is not a new voter, and is not stopped when many others come.
    const [, counts] = await db.batch([
      db.prepare(`INSERT INTO square_votes (id, voter, choice, at) SELECT ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM square_votes WHERE id = ? AND at > ?) < ${FLOOD} OR EXISTS (SELECT 1 FROM square_votes WHERE id = ? AND voter = ?)
        ON CONFLICT (id, voter) DO UPDATE SET choice = excluded.choice`).bind(s.id, voter, choice, now, s.id, now - FLOOD_MS, s.id, voter),
      db.prepare(COUNT).bind(voter, s.id, s.id),
    ]);
    const rows = (counts?.results ?? []) as (Count & { mine: number })[];
    return rows.some((r) => r.mine) ? shown(s, rows) : no('busy', 429);
  }, down);
}

// --- The form ------------------------------------------------------------------------------------------------------------

/** The form's fields with their limits. The same as on the page that holds the form. */
export const FIELDS = { kind: 20, subject: 200, message: 8000, install: 20, version: 120, email: 254, handle: 100 } as const;
export const FORM_KINDS = ['bug', 'feature', 'question', 'other', 'test'] as const;
/** How somebody runs it, the same choices as in the form for bugs on GitHub: with the background service, started by hand, from the source folder, the old version 0.1, not sure. Anything else is left out, and the message still arrives. */
export const INSTALLS = ['linux-service', 'linux-by-hand', 'source', 'version-0-1', 'not-sure'] as const;
const FORM_MAX = 16 * 1024;
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Every answer of the form. The site can hand in its own words. */
export const WORDS = {
  stored: 'Thanks. We got your message.',
  not_connected: 'The form is not connected yet. Please come back later.',
  too_long: 'That is too long to send. Please shorten it and send it again.',
  not_form: 'Please send the form from its page.',
  undecodable: 'Please send the form again from its page.',
  refused: 'This form could not be sent.',
  missing: 'Please fill in the required fields.',
  bad_email: 'Please check the email address, or leave it empty.',
  no_id: 'Please send the form from its page (it needs JavaScript).',
  full: 'The mailbox is full right now. Please try again in a few days.',
  unreachable: 'Sorry, that did not go through. Please try again later.',
  method: 'Please send the form from its page.',
};
export type ContactCode = keyof typeof WORDS;
const CONTACT_STATUS: Record<ContactCode, number> = { stored: 200, not_connected: 503, too_long: 413, not_form: 415, undecodable: 400, refused: 400, missing: 400, bad_email: 400, no_id: 400, full: 503, unreachable: 502, method: 405 };

/** The first value of a name wins. What is not UTF-8, before or after percent-decoding, throws. */
function form(body: Uint8Array): Map<string, string> {
  const out = new Map<string, string>(), dec = (s: string) => decodeURIComponent(s.replaceAll('+', ' '));
  for (const part of decode(body).split('&')) {
    if (!part) continue;
    const i = part.indexOf('='), name = dec(i < 0 ? part : part.slice(0, i)), value = i < 0 ? '' : dec(part.slice(i + 1));
    if (!out.has(name)) out.set(name, value);
  }
  return out;
}
/** The form's own fields only, trimmed and cut, without signs nobody can see. */
function fields(sent: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, max] of Object.entries(FIELDS)) {
    const raw = (sent.get(name) ?? '').replace(/\r\n?/g, '\n').replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
    const value = name === 'message' ? raw.replace(/[^\P{Cc}\n\t]/gu, '').trim() : raw.replace(/[\p{Cc}\s]+/gu, ' ').trim();
    // Not half of a sign that takes two places.
    if (value) out[name] = value.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  }
  if (!(FORM_KINDS as readonly string[]).includes(out.kind ?? '')) delete out.kind;
  if (!(INSTALLS as readonly string[]).includes(out.install ?? '')) delete out.install;
  return out;
}
const isEmail = (s: string) => /^[^\s@<>"',;()\\]+@[^\s@<>"',;()\\]+\.[^\s@<>"',;()\\.]{2,}$/.test(s) && !s.includes('..');
const html = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** POST /api/contact. The site's words can come as the fourth argument, for a post without the page's script. */
export async function contact(request: Request, env: Env, _data?: Files, words: Record<ContactCode, string> = WORDS): Promise<Response> {
  const answer = (code: ContactCode): Response => {
    const status = CONTACT_STATUS[code], more: Record<string, string> = code === 'method' ? { Allow: 'POST' } : {};
    if ((request.headers.get('accept') ?? '').includes('application/json')) return say({ ok: code === 'stored', code }, status, more);
    if (code !== 'stored') return new Response(words[code], { status, headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...more } });
    // Stored: this sending is over, so its random name leaves the visitor's tab, and the next message gets a new one.
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(words.stored)}</title><p>${html(words.stored)}</p><script>try{sessionStorage.removeItem("intake-id")}catch{}</script></html>`, { status, headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
  };
  const db = env.MAIL_DB;
  if (request.method !== 'POST') return answer('method');
  if (request.headers.has('origin') && !fromHere(request)) return answer('refused');
  if (!db) return answer('not_connected');
  if (!/^application\/x-www-form-urlencoded *(;|$)/i.test(request.headers.get('content-type') ?? '')) return answer('not_form');
  const body = await capped(request, FORM_MAX);
  if (!body) return answer('too_long');
  let sent: Map<string, string>;
  try {
    sent = form(body);
  } catch {
    return answer('undecodable');
  }
  // The hidden field only a bot fills in. Nothing is kept, and nothing says why.
  if (sent.get('website')) return answer('refused');
  const f = fields(sent);
  if (!f.kind || !f.subject || !f.message) return answer('missing');
  if (f.email && !isEmail(f.email)) return answer('bad_email');
  const key = (sent.get('submission_id') ?? '').toLowerCase();
  if (!UUID7.test(key)) return answer('no_id');
  return using(db, async () => {
    const [, here] = await db.batch([
      db.prepare(`INSERT INTO square_mail (key, kind, at, body) SELECT ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM square_mail) < ${FULL} AND NOT EXISTS (SELECT 1 FROM square_gone WHERE key = ?)
        ON CONFLICT (key) DO NOTHING`).bind(key, f.kind === 'test' ? 'idea' : 'message', stamp(new Date()), JSON.stringify(f), key),
      // Is it here, now or from an earlier sending? Then thanks. If not, there was no room.
      db.prepare('SELECT 1 AS here FROM square_mail WHERE key = ? UNION ALL SELECT 1 FROM square_gone WHERE key = ?').bind(key, key),
    ]);
    return answer(here?.results?.length ? 'stored' : 'full');
  }, () => answer('unreachable'));
}

// --- The picture for the top of the page -----------------------------------------------------------------------------------

/** GET /api/live. Without a mailbox there was no picture, which is what the page needs to know. */
export async function live(request: Request, env: Env): Promise<Response> {
  const none: NoLive = { v: 1, at: null }, db = env.MAIL_DB;
  if (request.method !== 'GET') return no('method', 405, { Allow: 'GET' });
  if (!fromHere(request)) return no('forbidden', 403);
  if (!db) return say(none);
  return using(db, async () => {
    const row = await db.prepare('SELECT picture FROM square_live WHERE one = 1').first<{ picture: string }>();
    return say(row ? JSON.parse(row.picture) : none);
  }, () => no('not_connected', 503));
}

// --- For the Square only ---------------------------------------------------------------------------------------------------

/** Compared by digest and to the last byte, so that the time it takes says nothing about the key. */
async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));
  let differ = 0;
  for (let i = 0; i < 32; i++) differ |= x![i]! ^ y![i]!;
  return differ === 0;
}
/** The key first, before the address, the method or the body says anything. */
async function forSquare(request: Request, env: Env, method: string, act: (db: Db) => Promise<Response>): Promise<Response> {
  const key = (env.SQUARE_KEY ?? '').trim(), db = env.MAIL_DB;
  if (!key || !db) return no('not_connected', 503);
  const given = /^Bearer +(\S+) *$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!(await same(given, key))) return no('key', 401, { 'WWW-Authenticate': 'Bearer' });
  if (request.method !== method) return no('method', 405, { Allow: method });
  return using(db, () => act(db), () => no('not_connected', 503));
}
const notJson = (status: number) => no(status === 413 ? 'too_long' : 'not_json', status);

/**
 * GET /api/square/mail?after=<seq>. It only reads: the same question gets the same messages again until the Square says they arrived.
 * `signups` counts the news list. It comes from outside, so that nothing in this file can reach that list.
 */
export async function squareMail(request: Request, env: Env, data: Files, signups: () => Promise<number | null> = async () => null): Promise<Response> {
  return forSquare(request, env, 'GET', async (db) => {
    const after = new URL(request.url).searchParams.get('after') ?? '0';
    if (!/^\d{1,15}$/.test(after)) return no('after', 400);
    // The Square asks every few minutes, so this is the clock. What goes wrong here waits for the next time.
    await forgetVoters(db, data).catch((e: unknown) => console.error('mailbox:', e instanceof Error ? e.message : 'old votes stay for now'));
    const [mail, counts] = await db.batch([
      db.prepare(`SELECT seq, key, kind, at, body FROM square_mail WHERE seq > ? ORDER BY seq LIMIT ${PAGE + 1}`).bind(Number(after)),
      db.prepare('SELECT id, choice, SUM(n) AS n FROM (SELECT id, choice, COUNT(*) AS n FROM square_votes GROUP BY id, choice UNION ALL SELECT id, choice, n FROM square_counts) GROUP BY id, choice'),
    ]);
    const rows = (mail?.results ?? []) as { seq: number; key: string; kind: 'message' | 'idea'; at: string; body: string }[], votes = (counts?.results ?? []) as Count[];
    const answer: Mail = {
      v: 1,
      mail: rows.slice(0, PAGE).map((r) => ({ seq: r.seq, key: r.key, kind: r.kind, at: r.at, body: JSON.parse(r.body) })),
      votes: subjects(data).filter((s) => s.choices.length).map((s) => ({ id: s.id, ...tally(s, votes) }) as Votes),
      signups: await signups().catch(() => null),
      more: rows.length > PAGE,
    };
    return say(answer);
  });
}

/** POST /api/square/mail/done. Said twice, the second time finds nothing to delete, and that is fine too. */
export async function squareDone(request: Request, env: Env): Promise<Response> {
  return forSquare(request, env, 'POST', async (db) => {
    const got = await json(request, 1024);
    if (typeof got === 'number') return notJson(got);
    const { upto } = got;
    if (typeof upto !== 'number' || !Number.isSafeInteger(upto) || upto < 0) return no('upto', 400);
    const now = Date.now();
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO square_gone (key, at) SELECT key, ? FROM square_mail WHERE seq <= ?').bind(now, upto),
      db.prepare('DELETE FROM square_mail WHERE seq <= ?').bind(upto),
      db.prepare('DELETE FROM square_gone WHERE at < ?').bind(now - GONE_MS),
    ]);
    return say({ ok: true });
  });
}

/** PUT /api/square/live. Only the fields both sides know are kept, because everybody can read them. */
export async function squareLive(request: Request, env: Env): Promise<Response> {
  return forSquare(request, env, 'PUT', async (db) => {
    const got = await json(request, 4096);
    if (typeof got === 'number') return notJson(got);
    const why = liveProblem(got);
    if (why) return say({ ok: false, code: 'picture', why }, 400);
    const { at, working, waiting, done, blocks } = got as unknown as Live, picture: Live = { v: 1, at, working, waiting, done, blocks };
    await db.prepare('INSERT INTO square_live (one, picture) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET picture = excluded.picture').bind(JSON.stringify(picture)).run();
    return say({ ok: true });
  });
}
