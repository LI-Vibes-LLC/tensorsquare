import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SquareError } from '@tensorsquare/contracts';
import { getSetting, setSetting } from '../src/db.js';
import { DISPATCH_TIMING, GITHUB_API, startFeedDispatch, stateKey, summary, type Dispatcher } from '../src/feeds/dispatch.js';
import { deleteFeed, itemId } from '../src/feeds/feeds.js';
import { getPrincipal } from '../src/principals.js';
import { freePort, harness, type Harness } from './helpers.js';

// The website update (feeds/dispatch.ts; Tom): when a feed publishes a new item, the Square starts the
// website's GitHub workflow, once the item can be read at the public address. Never the real GitHub: every request to
// api.github.com goes to a local stand-in (a real HTTP server, so the headers and body are checked as sent), and the
// public address is the test Square's own /pub route, behind a switch that can hide the newest item (a cache that hasn't
// caught up). Most tests publish as feeds.ts does (an entry appended to feed_entries, the same SQL); the last ones go
// through the real Bank and the owner's Publish.

const URL_EXPECTED = 'https://api.github.com/repos/example-org/example-website/actions/workflows/release-watch.yml/dispatches';
const alnum = (n: number) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(randomBytes(n), (b) => chars[b % chars.length]).join('');
};
/** A synthetic fine-grained token, in GitHub's shape (never a real one). */
const fakeToken = () => `github_pat_${alnum(22)}_${alnum(59)}`;

interface Sent {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** The stand-in for api.github.com: records each request; answers with the next status in `answers` (then the last). */
interface GitHub {
  base: string;
  sent: Sent[];
  answers: { status: number; body?: string }[];
  /** Run as each request arrives, before it is answered. */
  onRequest?: () => void;
  /** Holds every answer until let go (a request out when the process stops). */
  hold: boolean;
  close: () => Promise<void>;
}

async function startGitHub(): Promise<GitHub> {
  const port = await freePort();
  const gh: GitHub = { base: `http://127.0.0.1:${port}`, sent: [], answers: [{ status: 204 }], hold: false, close: async () => undefined };
  const server: Server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      gh.sent.push({ method: req.method ?? '', path: req.url ?? '', headers: req.headers, body });
      gh.onRequest?.();
      if (gh.hold) return;
      const a = gh.answers.length > 1 ? gh.answers.shift()! : gh.answers[0]!;
      res.statusCode = a.status;
      if (a.body) res.setHeader('content-type', 'application/json');
      res.end(a.status === 204 ? undefined : (a.body ?? ''));
    });
  });
  server.listen(port, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  gh.close = async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  return gh;
}

let h: Harness;
let gh: GitHub;
let urls: { url: string; method: string; at: number }[];
let hidden: boolean;
let logs: string[];
let dispatchers: Dispatcher[];

beforeEach(async () => {
  h = await harness();
  gh = await startGitHub();
  urls = [];
  hidden = false;
  logs = [];
  dispatchers = [];
  for (const m of ['log', 'warn', 'error', 'info'] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' ')));
  }
});

afterEach(async () => {
  for (const d of dispatchers) d.stop();
  vi.restoreAllMocks();
  await gh.close();
  await h.close();
});

/**
 * The network as the dispatcher sees it: api.github.com is the stand-in; the public address is the Square's own /pub
 * route, unless `hidden`, when it answers as a page without the new item would. Anything else is a failure.
 */
const net = async (url: string, init: RequestInit): Promise<Response> => {
  urls.push({ url, method: init.method ?? 'GET', at: urls.length });
  if (url.startsWith(`${GITHUB_API}/`)) return fetch(`${gh.base}${url.slice(GITHUB_API.length)}`, init);
  if (url.startsWith(`${h.sq.config.publicUrl}/pub/`)) {
    if (hidden) return new Response(JSON.stringify({ feed: 'release-watch-raw', schema_version: 1, items: [], next_cursor: 0, has_more: false }), { status: 200, headers: { 'content-type': 'application/json' } });
    return fetch(url, init);
  }
  throw new Error(`unexpected request to ${url}`);
};

type DOpts = { waits?: number[]; checkEvery?: number; readableFor?: number; register?: boolean };
function dispatcher(o: DOpts = {}): Dispatcher {
  const d = startFeedDispatch(h.sq, { fetch: net, tickMs: 3_600_000, checkEveryMs: o.checkEvery ?? 0, readableForMs: o.readableFor ?? 3_600_000, retryWaitsMs: o.waits ?? [0, 0], register: o.register ?? true });
  dispatchers.push(d);
  return d;
}

/** A feed as createFeed makes one (the owner as its bot is fine: nothing here reads the Bank). */
function makeFeed(slug = 'release-watch-raw', state: 'live' | 'paused' = 'live', opts: { configured?: boolean } = {}): { id: string; slug: string; id_secret: string } {
  const id = `fed_${alnum(26).toLowerCase()}`;
  const secret = randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  h.sq.db
    .prepare("INSERT INTO feeds (id, slug, project, tag, principal_id, schema_json, mode, link_hosts, state, id_secret, next_seq, rev, created_at, updated_at) VALUES (?, ?, 'Release Watch Notes', 'feed/release-watch-raw', ?, '{}', 'auto', '[]', ?, ?, 1, 1, ?, ?)")
    .run(id, slug, h.sq.ownerId(), state, secret, now, now);
  // The owner's saved destination (rev 0, as if never edited since): there is no default one (QC-a1-30).
  if (slug === 'release-watch-raw' && opts.configured !== false) {
    setSetting(h.sq.db, `feed_dispatch:${id}`, JSON.stringify({ enabled: true, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'main', rev: 0, updated_at: null }));
  }
  return { id, slug, id_secret: secret };
}

/** A publish, exactly as feeds.ts appendPublish adds one. Returns its seq. */
function publishEntry(f: { id: string; id_secret: string }, recordId = 'rec_aaaaaaaaaaaa', data: unknown = { run_date: '2026-11-17' }): number {
  return h.sq.db.transaction(() => {
    const { next_seq } = h.sq.db.prepare('SELECT next_seq FROM feeds WHERE id = ?').get(f.id) as { next_seq: number };
    h.sq.db.prepare('UPDATE feeds SET next_seq = next_seq + 1 WHERE id = ?').run(f.id);
    h.sq.db
      .prepare('INSERT INTO feed_entries (feed_id, seq, item_id, record_id, version, data, reviewed, removed, published_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)')
      .run(f.id, next_seq, itemId(f, recordId), recordId, 'a'.repeat(64), JSON.stringify(data), '2026-11-17T14:02:00Z');
    return next_seq;
  })();
}

/** A removal, exactly as feeds.ts appendRemoval adds one (earlier entries of the record blanked). */
function removeEntry(f: { id: string; id_secret: string }, recordId = 'rec_aaaaaaaaaaaa'): number {
  return h.sq.db.transaction(() => {
    const { next_seq } = h.sq.db.prepare('SELECT next_seq FROM feeds WHERE id = ?').get(f.id) as { next_seq: number };
    h.sq.db.prepare('UPDATE feeds SET next_seq = next_seq + 1 WHERE id = ?').run(f.id);
    h.sq.db.prepare('UPDATE feed_entries SET data = NULL WHERE feed_id = ? AND record_id = ? AND removed = 0').run(f.id, recordId);
    h.sq.db.prepare('INSERT INTO feed_entries (feed_id, seq, item_id, record_id, version, data, reviewed, removed, published_at) VALUES (?, ?, ?, ?, NULL, NULL, 0, 1, ?)').run(f.id, next_seq, itemId(f, recordId), recordId, '2026-11-17T14:03:00Z');
    return next_seq;
  })();
}

const responses: string[] = [];
async function api(method: string, p: string, body?: unknown, opts?: Parameters<Harness['api']>[3]) {
  const r = await h.api(method, p, body, opts);
  responses.push(JSON.stringify(r.body));
  return r;
}
const view = async (feedId: string) => (await api('GET', `/api/v1/feeds/${feedId}/dispatch`)).body as { settings: { enabled: boolean; repo: string; workflow: string; ref: string; rev: number }; token: { stored: boolean; stored_at: string | null }; pending: { seq: number; sending: boolean; attempts: number; held: string | null } | null; last: { outcome: string; status: number | null; attempts: number; seq: number; covers: number; note: string | null } | null };
const storeToken = (feedId: string, token: string) => api('PUT', `/api/v1/feeds/${feedId}/dispatch/token`, { token });
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const feedBytes = async () => (await fetch(`${h.base}/pub/release-watch-raw.json`)).text();
const githubCalls = () => urls.filter((u) => u.url.startsWith(GITHUB_API));
const history = () => JSON.stringify(h.sq.journal.list({ limit: 1000 }));

/** A live Release Watch feed, seen once by the dispatcher (what it already holds is not new), and a token stored. */
async function ready(o: DOpts & { token?: boolean } = {}) {
  const f = makeFeed();
  publishEntry(f, 'rec_oldoldoldold');
  const d = dispatcher(o);
  await d.run();
  const token = fakeToken();
  if (o.token !== false) expect((await storeToken(f.id, token)).status).toBe(200);
  return { f, d, token };
}

describe('Website update: the request', () => {
  it('is sent only once the new item is readable at the public address, exactly as GitHub documents it; 204 is success', async () => {
    const { f, d, token } = await ready();
    // What the feed already held when first seen started nothing.
    expect(gh.sent).toHaveLength(0);
    const seq = publishEntry(f, 'rec_bbbbbbbbbbbb');
    hidden = true;
    await d.run();
    await d.run();
    // Looked for twice, not found: nothing sent, and the page says it is waiting.
    expect(gh.sent).toHaveLength(0);
    expect(urls.filter((u) => u.url === `${h.sq.config.publicUrl}/pub/release-watch-raw.json?since=${seq - 1}`)).toHaveLength(2);
    expect((await view(f.id)).pending).toMatchObject({ seq, sending: false });
    hidden = false;
    await d.run();
    expect(gh.sent).toHaveLength(1);
    // After a public read that found it.
    const firstPost = githubCalls()[0]!;
    const lastRead = urls.filter((u) => u.url.includes('/pub/') && u.at < firstPost.at).at(-1)!;
    expect(lastRead.at).toBe(firstPost.at - 1);
    // The exact URL, method, headers and body.
    expect(firstPost.url).toBe(URL_EXPECTED);
    const s = gh.sent[0]!;
    expect(s.method).toBe('POST');
    expect(s.path).toBe('/repos/example-org/example-website/actions/workflows/release-watch.yml/dispatches');
    expect(s.headers.authorization).toBe(`Bearer ${token}`);
    expect(s.headers.accept).toBe('application/vnd.github+json');
    expect(s.headers['x-github-api-version']).toBe('2022-11-28');
    expect(s.body).toBe('{"ref":"main"}');
    const v = await view(f.id);
    expect(v.pending).toBeNull();
    expect(v.last).toMatchObject({ outcome: 'started', status: 204, attempts: 1, seq, covers: 1 });
    // Once only: later passes send nothing more.
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect(logs.some((l) => l.includes('"msg":"feed website update try"') && l.includes('"status":204'))).toBe(true);
  });

  it('several entries published together share one request; each later one starts its own', async () => {
    const { f, d } = await ready();
    publishEntry(f, 'rec_cccccccccccc');
    const top = publishEntry(f, 'rec_dddddddddddd');
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq: top, covers: 2 });
    const next = publishEntry(f, 'rec_cccccccccccc', { run_date: '2026-11-18' });
    await d.run();
    expect(gh.sent).toHaveLength(2);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq: next, covers: 1 });
  });

  it('a failure is tried twice more, then given up; publishing is untouched and the feed byte for byte the same', async () => {
    const { f, token } = await ready({ waits: [5, 10] });
    gh.answers = [{ status: 500, body: '{"message":"Server Error"}' }, { status: 503 }, { status: 401, body: JSON.stringify({ message: `Bad credentials ${token}`, documentation_url: 'https://docs.github.com/rest' }) }];
    const seq = publishEntry(f, 'rec_eeeeeeeeeeee');
    const before = await feedBytes();
    const entries = JSON.stringify(h.sq.db.prepare('SELECT * FROM feed_entries ORDER BY seq').all());
    const d = dispatchers[0]!;
    await d.run();
    expect(gh.sent).toHaveLength(3);
    const v = await view(f.id);
    expect(v.last).toMatchObject({ outcome: 'failed', status: 401, attempts: 3, seq });
    // GitHub's message, screened: never the token, even when the answer carries it.
    expect(v.last!.note).toContain('Bad credentials');
    expect(v.last!.note).not.toContain(token);
    expect(await feedBytes()).toBe(before);
    expect(JSON.stringify(h.sq.db.prepare('SELECT * FROM feed_entries ORDER BY seq').all())).toBe(entries);
    // Given up: not sent again.
    await d.run();
    expect(gh.sent).toHaveLength(3);
    for (const status of [500, 503, 401]) expect(logs.some((l) => l.includes('"msg":"feed website update try"') && l.includes(`"status":${status}`))).toBe(true);
    // Each answer's status in the log, never GitHub's body.
    expect(logs.join('\n')).not.toContain('Server Error');
    // The waits, in the server.
    expect(DISPATCH_TIMING.retryWaitsMs).toEqual([5_000, 20_000]);
  });

  it('GitHub not answering at all counts as a failure (no answer), tried three times', async () => {
    const { f, d } = await ready();
    await gh.close();
    publishEntry(f, 'rec_ffffffffffff');
    await d.run();
    expect((await view(f.id)).last).toMatchObject({ outcome: 'failed', status: 0, attempts: 3 });
  });

  it('no token stored: skipped, said in the log and on the page; nothing sent', async () => {
    const { f, d } = await ready({ token: false });
    publishEntry(f, 'rec_gggggggggggg');
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect(githubCalls()).toHaveLength(0);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'skipped_no_token', status: null, attempts: 0 });
    expect(logs.some((l) => l.includes('feed website update skipped: no token stored'))).toBe(true);
  });

  it('an item that never shows at the public address: "not readable", nothing sent', async () => {
    const { f, d } = await ready({ readableFor: 30_000 });
    hidden = true;
    publishEntry(f, 'rec_hhhhhhhhhhhh');
    for (let i = 0; i < 3; i++) await d.run();
    expect((await view(f.id)).pending).not.toBeNull();
    h.clock.advance(30_000);
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'not_readable' });
    // Ten minutes, looked for every 10 s, in the server; the page names the same policy.
    expect(DISPATCH_TIMING.readableForMs).toBe(600_000);
    expect(DISPATCH_TIMING.checkEveryMs).toBe(10_000);
    expect(((await api('GET', `/api/v1/feeds/${f.id}/dispatch`)).body as { readable_minutes: number }).readable_minutes).toBe(10);
  });

  it('removals (unpublish) start nothing; an item taken back before it showed starts nothing', async () => {
    const { f, d } = await ready();
    const seq = publishEntry(f, 'rec_iiiiiiiiiiii');
    await d.run();
    expect(gh.sent).toHaveLength(1);
    removeEntry(f, 'rec_iiiiiiiiiiii');
    await d.run();
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq });
    // Published, then taken back while it waited to show.
    hidden = true;
    publishEntry(f, 'rec_jjjjjjjjjjjj');
    await d.run();
    removeEntry(f, 'rec_jjjjjjjjjjjj');
    hidden = false;
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'withdrawn' });
  });

  it('a paused feed starts nothing until it is live; turned off, nothing is sent', async () => {
    const { f, d } = await ready();
    h.sq.db.prepare("UPDATE feeds SET state = 'paused' WHERE id = ?").run(f.id);
    publishEntry(f, 'rec_kkkkkkkkkkkk');
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).pending).toBeNull();
    h.sq.db.prepare("UPDATE feeds SET state = 'live' WHERE id = ?").run(f.id);
    await d.run();
    expect(gh.sent).toHaveLength(1);
    const rev = (await view(f.id)).settings.rev;
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: rev, enabled: false })).status).toBe(200);
    publishEntry(f, 'rec_llllllllllll');
    await d.run();
    expect(gh.sent).toHaveLength(1);
    // Passed over quietly: the last result is still the last request's, and turning it on later doesn't send for it.
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started' });
    expect((await view(f.id)).pending).toBeNull();
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: rev + 1, enabled: true })).status).toBe(200);
    await d.run();
    expect(gh.sent).toHaveLength(1);
  });
});

describe('Website update: a restart', () => {
  it('keeps an item waiting to show, and sends it once after the restart', async () => {
    const { f, d } = await ready();
    hidden = true;
    const seq = publishEntry(f, 'rec_mmmmmmmmmmmm');
    await d.run();
    expect(JSON.parse(getSetting(h.sq.db, stateKey(f.id))!).pending.seq).toBe(seq);
    d.stop();
    hidden = false;
    const d2 = dispatcher();
    await d2.run();
    await d2.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq });
  });

  it('a stop between tries: the rest are sent after the restart, never the first again', async () => {
    const { f, d } = await ready({ waits: [60_000, 60_000] });
    gh.answers = [{ status: 500 }, { status: 204 }];
    publishEntry(f, 'rec_nnnnnnnnnnnn');
    const out = d.run();
    await vi.waitFor(() => expect(JSON.parse(getSetting(h.sq.db, stateKey(f.id))!).pending?.attempts).toHaveLength(1));
    d.stop();
    await out;
    expect(gh.sent).toHaveLength(1);
    const d2 = dispatcher();
    // Not before its time.
    await d2.run();
    expect(gh.sent).toHaveLength(1);
    h.clock.advance(60_000);
    await d2.run();
    expect(gh.sent).toHaveLength(2);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', status: 204, attempts: 2 });
  });

  it('a request on its way when the process stopped is never sent again (the outcome is unknown)', async () => {
    const { f, d } = await ready();
    gh.hold = true;
    publishEntry(f, 'rec_oooooooooooo');
    void d.run();
    await vi.waitFor(() => expect(gh.sent).toHaveLength(1));
    d.stop();
    gh.hold = false;
    const d2 = dispatcher();
    // Within its lease the claim may be another live process's: left alone, not called interrupted (QC-fd1-2).
    await d2.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).pending).toMatchObject({ sending: true });
    h.clock.advance(DISPATCH_TIMING.leaseMs);
    await d2.run();
    await d2.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'interrupted', attempts: 1 });
  });
});

describe('Website update: the owner’s settings and the token', () => {
  it('no feed has a default destination: every feed starts off and empty until the owner names one (QC-a1-30)', async () => {
    for (const slug of ['release-watch-raw', 'another-feed']) {
      const f = makeFeed(slug, 'live', { configured: false });
      expect((await view(f.id)).settings, slug).toMatchObject({ enabled: false, repo: '', workflow: '' });
      expect((await view(f.id)).token).toEqual({ stored: false, stored_at: null });
    }
  });

  it('owner only: no session 401, no CSRF or another origin 403, an Authorization header 403; storing needs a fresh proof', async () => {
    const f = makeFeed();
    const token = fakeToken();
    expect((await api('PUT', `/api/v1/feeds/${f.id}/dispatch/token`, { token }, { cookie: null })).status).toBe(401);
    expect((await api('PUT', `/api/v1/feeds/${f.id}/dispatch/token`, { token }, { csrf: null })).status).toBe(403);
    expect((await api('PUT', `/api/v1/feeds/${f.id}/dispatch/token`, { token }, { origin: 'https://evil.example' })).status).toBe(403);
    const withAuth = await fetch(`${h.base}/api/v1/feeds/${f.id}/dispatch`, { headers: { cookie: h.cookie, authorization: 'Bearer tsak_whatever_whatever_whatever' } });
    expect(withAuth.status).toBe(403);
    stale();
    const r = await storeToken(f.id, token);
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('CONFIRM_REQUIRED');
    expect((await view(f.id)).token.stored).toBe(false);
    // A new repository, workflow or branch, or turning it on, needs it too; turning it off doesn't.
    for (const change of [{ repo: 'someone/else' }, { workflow: 'other.yml' }, { ref: 'dev' }]) {
      const c = await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, ...change });
      expect(c.status).toBe(403);
      expect(c.body.error).toBe('CONFIRM_REQUIRED');
    }
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, enabled: false })).status).toBe(200);
    const on = await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 1, enabled: true });
    expect(on.body.error).toBe('CONFIRM_REQUIRED');
    expect((await view(f.id)).settings).toMatchObject({ enabled: false, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'main', rev: 1 });
  });

  it('validates the repository, workflow file and branch; a stale revision is refused; every change is in history', async () => {
    const f = makeFeed();
    for (const bad of [{ repo: 'no-slash' }, { repo: 'a/b/c' }, { repo: 'owner/..' }, { workflow: 'release-watch.json' }, { workflow: '../x.yml' }, { ref: 'a..b' }, { ref: '-x' }, { ref: 'main.lock' }, { host: 'evil.example' }]) {
      const r = await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, ...bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }
    const r = await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, repo: 'example-org/site-two', workflow: 'drops.yaml', ref: 'release/1' });
    expect(r.status).toBe(200);
    expect((await view(f.id)).settings).toMatchObject({ repo: 'example-org/site-two', workflow: 'drops.yaml', ref: 'release/1', rev: 1 });
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, ref: 'main' })).status).toBe(409);
    expect(history()).toContain('feed.website_update_changed');
    expect(history()).toContain('example-org/site-two');
  });

  it('the token: sealed at rest, never in any answer, log, history, error or export; replaced and removed', async () => {
    const f = makeFeed();
    publishEntry(f);
    const token = fakeToken();
    const before = await feedBytes();
    // A malformed one is refused without being said back.
    const bad = await storeToken(f.id, `${token}!`);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain(token);
    const stored = await storeToken(f.id, `  ${token}\n`);
    expect(stored.status).toBe(200);
    expect(stored.body.token).toMatchObject({ stored: true });
    // At rest: sealed; nothing in the database holds it as text.
    const raw = getSetting(h.sq.db, `feed_dispatch_token:${f.id}`)!;
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(token.slice(11, 30));
    const replacement = fakeToken();
    expect((await storeToken(f.id, replacement)).status).toBe(200);
    // It works (the request carries the replacement).
    const d = dispatcher();
    await d.run();
    publishEntry(f, 'rec_pppppppppppp');
    await d.run();
    expect(gh.sent.at(-1)!.headers.authorization).toBe(`Bearer ${replacement}`);
    // An export never carries it (sealed or not), nor the dispatcher's progress.
    const made = await api('POST', '/api/v1/exports');
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const id = (made.body.manifest as { id: string }).id;
    const bundle = gunzipSync(Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer())).toString('utf8');
    expect(bundle).not.toContain('feed_dispatch_token:');
    expect(bundle).not.toContain('feed_dispatch_state:');
    expect(bundle).not.toContain(replacement);
    // Removed: at once; the next item is skipped.
    expect((await api('DELETE', `/api/v1/feeds/${f.id}/dispatch/token`)).status).toBe(200);
    expect(getSetting(h.sq.db, `feed_dispatch_token:${f.id}`)).toBeNull();
    publishEntry(f, 'rec_qqqqqqqqqqqq');
    await d.run();
    expect((await view(f.id)).last).toMatchObject({ outcome: 'skipped_no_token' });
    // Nowhere: answers, logs, history.
    for (const t of [token, replacement]) {
      expect(responses.join('\n')).not.toContain(t);
      expect(logs.join('\n')).not.toContain(t);
      expect(history()).not.toContain(t);
    }
    for (const type of ['feed.website_token_stored', 'feed.website_token_removed', 'feed.website_update']) expect(history()).toContain(type);
    // None of it changed the feed's JSON.
    const after = await feedBytes();
    expect(JSON.parse(after).items.length).toBe(JSON.parse(before).items.length + 2);
  });

  it('none of the settings change the feed’s JSON, byte for byte', async () => {
    const f = makeFeed();
    publishEntry(f);
    const before = await feedBytes();
    expect((await storeToken(f.id, fakeToken())).status).toBe(200);
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, ref: 'dev' })).status).toBe(200);
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 1, enabled: false })).status).toBe(200);
    expect((await api('DELETE', `/api/v1/feeds/${f.id}/dispatch/token`)).status).toBe(200);
    await dispatcher().run();
    expect(await feedBytes()).toBe(before);
  });
});

// ---- QC round fd1: each case fails if its finding comes back------------------------------------------------------------------

const custodyDown = () => vi.spyOn(h.sq.journal, 'admitExternal').mockRejectedValue(new SquareError('CUSTODY_LAG', 'History couldn’t reach custody.'));

describe('Website update: QC round fd1', () => {
  it('QC-fd1-1: each request is admitted to custody first; custody down, nothing is sent and publishing goes on', async () => {
    const { f, d } = await ready();
    const down = custodyDown();
    const seq = publishEntry(f, 'rec_custodycust1');
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).pending).toMatchObject({ seq, held: 'custody', attempts: 0 });
    // The publish stands.
    expect(JSON.parse(await feedBytes()).items.some((i: { seq: number }) => i.seq === seq)).toBe(true);
    down.mockRestore();
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq });
    const starting = h.sq.journal.list({ type: 'feed.website_update_starting', limit: 10 });
    expect(starting).toHaveLength(1);
    expect(starting[0]!.payload).toMatchObject({ seq, attempt: 1, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'main' });
  });

  it('QC-fd1-1: storing a token, turning it on or changing its target waits for custody (not applied without it)', async () => {
    const f = makeFeed();
    custodyDown();
    expect((await storeToken(f.id, fakeToken())).status).toBe(503);
    expect((await view(f.id)).token.stored).toBe(false);
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, ref: 'dev' })).status).toBe(503);
    // Turning it off needs nothing (restrictive), but turning it on again does.
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, enabled: false })).status).toBe(200);
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 1, enabled: true })).status).toBe(503);
    expect((await view(f.id)).settings).toMatchObject({ enabled: false, ref: 'main', rev: 1 });
  });

  it('QC-fd1-2: two dispatchers (two processes) on one item send it once', async () => {
    const { f } = await ready();
    const other = dispatcher({ register: false });
    const seq = publishEntry(f, 'rec_twoprocesses');
    await Promise.all([dispatchers[0]!.run(), other.run(), dispatchers[0]!.run(), other.run()]);
    await Promise.all([dispatchers[0]!.run(), other.run()]);
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq, attempts: 1 });
  });

  it('QC-fd1-3: a request already answered (204, or three failures) but not yet finished is finished, never sent again', async () => {
    const { f, d } = await ready();
    const seq = publishEntry(f, 'rec_crashcrash01');
    const item = (h.sq.db.prepare('SELECT item_id FROM feed_entries WHERE feed_id = ? AND seq = ?').get(f.id, seq) as { item_id: string }).item_id;
    const handled = seq - 1;
    const pending = (attempts: number[]) => ({ seq, item_id: item, covers: 1, seen_at: new Date().toISOString(), deadline_ms: h.clock.now() + 600_000, next_check_ms: 0, checks: 1, attempts: attempts.map((status) => ({ at: new Date().toISOString(), status })), next_attempt_ms: 0, inflight: null, held: null });
    setSetting(h.sq.db, stateKey(f.id), JSON.stringify({ n: 50, handled_seq: handled, pending: pending([500, 204]), last: null }));
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', status: 204, attempts: 2, seq });
    // Three failures recorded: finished as failed, and what comes after is not held up behind it.
    const next = publishEntry(f, 'rec_crashcrash02');
    setSetting(h.sq.db, stateKey(f.id), JSON.stringify({ n: 60, handled_seq: handled, pending: pending([500, 500, 500]), last: null }));
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'failed', attempts: 3, seq });
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq: next });
  });

  it('QC-fd1-4: GitHub’s message is screened whole before it is shortened: no part of the token survives', async () => {
    const token = fakeToken();
    const out = summary(JSON.stringify({ message: `${'x'.repeat(75)}${token}` }), token)!;
    for (let i = 0; i + 8 <= token.length; i++) expect(out).not.toContain(token.slice(i, i + 8));
    expect(out.length).toBeLessThanOrEqual(120);
    // Through the stand-in too, and never anything of the answer in the log.
    const { f, d, token: stored } = await ready();
    gh.answers = [{ status: 422, body: JSON.stringify({ message: `${'y'.repeat(75)}${stored}` }) }];
    publishEntry(f, 'rec_screenscreen');
    await d.run();
    const note = (await view(f.id)).last!.note ?? '';
    for (let i = 0; i + 8 <= stored.length; i++) {
      expect(note).not.toContain(stored.slice(i, i + 8));
      expect(logs.join('\n')).not.toContain(stored.slice(i, i + 8));
    }
    expect(logs.join('\n')).not.toContain('yyyyyyyy');
  });

  it('QC-fd1-5: a publication right after the dispatcher starts is sent (feeds are started from before it, at its start)', async () => {
    const f = makeFeed();
    publishEntry(f, 'rec_beforestart1');
    expect((await storeToken(f.id, fakeToken())).status).toBe(200);
    const d = dispatcher();
    const seq = publishEntry(f, 'rec_afterstart01');
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq, covers: 1 });
    // A feed made after the start: everything it serves is new.
    const d2 = dispatcher({ register: false });
    const late = makeFeed('late-feed');
    expect((await api('PATCH', `/api/v1/feeds/${late.id}/dispatch`, { expected_rev: 0, enabled: true, repo: 'example-org/late', workflow: 'late.yml' })).status).toBe(200);
    expect((await storeToken(late.id, fakeToken())).status).toBe(200);
    const lateSeq = publishEntry(late, 'rec_latefeed0001');
    await d2.run();
    expect(gh.sent.at(-1)!.path).toBe('/repos/example-org/late/actions/workflows/late.yml/dispatches');
    expect((await view(late.id)).last).toMatchObject({ outcome: 'started', seq: lateSeq });
  });

  it('QC-fd1-6: the newest of a batch taken back, an older one still published is sent for', async () => {
    const { f, d } = await ready();
    hidden = true;
    const first = publishEntry(f, 'rec_batchbatch01');
    publishEntry(f, 'rec_batchbatch02');
    await d.run();
    removeEntry(f, 'rec_batchbatch02');
    hidden = false;
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', seq: first });
  });

  it('QC-fd1-7: a retry waits while the feed is paused, and is never sent once the feed is deleted', async () => {
    const { f, d } = await ready({ waits: [60_000, 60_000] });
    gh.answers = [{ status: 500 }, { status: 204 }];
    publishEntry(f, 'rec_pausepause01');
    const out = d.run();
    await vi.waitFor(() => expect(JSON.parse(getSetting(h.sq.db, stateKey(f.id))!).pending?.attempts).toHaveLength(1));
    d.stop();
    await out;
    h.sq.db.prepare("UPDATE feeds SET state = 'paused' WHERE id = ?").run(f.id);
    const d2 = dispatcher();
    h.clock.advance(60_000);
    await d2.run();
    expect(gh.sent).toHaveLength(1);
    h.sq.db.prepare("UPDATE feeds SET state = 'live' WHERE id = ?").run(f.id);
    await d2.run();
    expect(gh.sent).toHaveLength(2);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'started', attempts: 2 });
    // Deleted while its first try is out: no second or third.
    gh.answers = [{ status: 500 }];
    const owner = getPrincipal(h.sq.db, h.sq.ownerId())!;
    gh.onRequest = () => void deleteFeed(h.sq, owner, f.id);
    publishEntry(f, 'rec_deletedelete');
    await d2.run();
    await d2.run();
    expect(gh.sent).toHaveLength(3);
  });

  it('QC-fd1-8: nudges don’t look sooner, and newer items don’t move the batch’s deadline', async () => {
    const { f, d } = await ready({ checkEvery: 10_000, readableFor: 60_000 });
    hidden = true;
    publishEntry(f, 'rec_deadline0001');
    for (let i = 0; i < 5; i++) await d.run();
    const reads = () => urls.filter((u) => u.url.includes('/pub/')).length;
    expect(reads()).toBe(1);
    h.clock.advance(10_000);
    await d.run();
    expect(reads()).toBe(2);
    h.clock.advance(40_000);
    publishEntry(f, 'rec_deadline0002');
    await d.run();
    h.clock.advance(15_000);
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'not_readable', covers: 2 });
  });

  it('QC-fd1-9: deleting a feed removes its token and progress; a deleted feed’s token can always be removed', async () => {
    const f = makeFeed();
    expect((await storeToken(f.id, fakeToken())).status).toBe(200);
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, ref: 'dev' })).status).toBe(200);
    dispatcher();
    expect(getSetting(h.sq.db, stateKey(f.id))).not.toBeNull();
    expect((await api('DELETE', `/api/v1/feeds/${f.id}`)).status).toBe(200);
    for (const k of [`feed_dispatch:${f.id}`, `feed_dispatch_token:${f.id}`, stateKey(f.id)]) expect(getSetting(h.sq.db, k)).toBeNull();
    // One left behind (deleted before this fix): the owner can remove it, and a start removes it anyway.
    setSetting(h.sq.db, `feed_dispatch_token:${f.id}`, JSON.stringify({ sealed: 'x', stored_at: new Date().toISOString() }));
    const r = await api('DELETE', `/api/v1/feeds/${f.id}/dispatch/token`);
    expect(r.status).toBe(200);
    expect(getSetting(h.sq.db, `feed_dispatch_token:${f.id}`)).toBeNull();
    setSetting(h.sq.db, `feed_dispatch_token:${f.id}`, JSON.stringify({ sealed: 'x', stored_at: new Date().toISOString() }));
    setSetting(h.sq.db, 'feed_dispatch_token:fed_nofeednofeednofeednofeednof', JSON.stringify({ sealed: 'x', stored_at: new Date().toISOString() }));
    for (const x of dispatchers) x.stop();
    dispatcher();
    expect(getSetting(h.sq.db, `feed_dispatch_token:${f.id}`)).toBeNull();
    expect(getSetting(h.sq.db, 'feed_dispatch_token:fed_nofeednofeednofeednofeednof')).toBeNull();
  });
});

// ---- Through the real Bank and the owner's Publish (as feeds.test.ts sets it up) -----------------------------------------

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));
const SCHEMA = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'daily-feed.schema.json'), 'utf8');
const PROJECT = 'Release Watch Notes';
const TAG = 'feed/release-watch-raw';
const HOSTS = ['x.com', 'openai.com', 'anthropic.com'];

describe('Website update: the owner’s Publish, through the real Bank', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let bank: { db: any; close: () => Promise<void> };

  beforeEach(async () => {
    // A Square of its own, beside the TensorBank fork in Square mode.
    await gh.close();
    await h.close();
    const key = randomBytes(32);
    const { loadConfig: bankConfig } = await bankModule('config.ts');
    const { openDb: bankDb } = await bankModule('db/db.ts');
    const { createAdminApp } = await bankModule('admin/app.ts');
    const { createPublicApp } = await bankModule('app.ts');
    const { OAuthService } = await bankModule('auth/oauth.ts');
    (await bankModule('square/mode.ts')).setSquareMode(key);
    const [pub, admin] = [await freePort(), await freePort()];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
    const config = bankConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
    config.dbFile = ':memory:';
    const db = bankDb(config.dbFile);
    const deps = { config, db, oauth: new OAuthService(db, config) };
    const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
    await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
    bank = {
      db,
      close: async () => {
        await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
    h = await harness({
      env: { TS_BANK_ADMIN_URL: `http://127.0.0.1:${admin}/`, TS_BANK_MCP_URL: `http://127.0.0.1:${pub}/mcp` },
      beforeOpen: (d) => {
        fs.mkdirSync(path.join(d, 'secrets'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(d, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
      },
    });
    gh = await startGitHub();
  });

  afterEach(async () => {
    await bank.close();
  });

  async function liveFeedWithRecord() {
    const g = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    await h.worker.bank();
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    policy.write.projects = [PROJECT];
    expect((await h.api('PUT', `/bank/api/agents/${g.id}/policy`, { policy })).status).toBe(200);
    const created = await h.api('POST', '/api/v1/feeds', { slug: 'release-watch-raw', project: PROJECT, tag: TAG, bot_id: g.id, schema: SCHEMA, mode: 'manual', link_hosts: HOSTS });
    expect(created.status).toBe(200);
    const f = created.body.feed as { id: string; rev: number };
    expect((await h.api('PATCH', `/api/v1/feeds/${f.id}`, { expected_rev: f.rev, state: 'live' })).status).toBe(200);
    const { saveMemory } = await bankModule('memory.ts');
    const { getPrincipal } = await bankModule('principals.ts');
    const pred = { post_url: 'https://x.com/example_handle/status/1234567890123456789', post_id: '1234567890123456789', handle: 'example_handle', display_name: 'Example Name', posted_at: '2026-11-12T18:42:00Z', quote: 'My call: OpenAI drops its next model on 9 December 2026. #ReleaseWatch', provider: 'openai', model_text: '', predicted_start: '2026-12-09', predicted_end: '2026-12-09', precision: 'day', tone: 'firm', found_via: 'hashtag', note: '' };
    const data = { schema_version: 1, run_date: '2026-11-17', window_start: '2026-11-17T00:00:00Z', window_end: '2026-11-17T13:00:00Z', predictions: [pred], withdrawals: [], releases: [], counts: { opened: 14, kept: 1, skipped: 13 } };
    const out = saveMemory(bank.db, getPrincipal(bank.db, g.id), { title: 'Release Watch daily — 2026-11-17', content_md: `\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n\nSearched.`, type: 'daily', project: PROJECT, tags: ['release-watch', TAG] });
    expect(out.status).toBe('saved');
    expect((await h.api('POST', `/api/v1/feeds/${f.id}/refresh`)).status).toBe(200);
    // The owner names the destination: there is no default one (QC-a1-30).
    expect((await h.api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: 0, enabled: true, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'main' })).status).toBe(200);
    return { f, rid: out.record_id as string };
  }

  it('the Publish answers as before while GitHub fails; the item stays published; the nudge sends without the timer', async () => {
    const { f, rid } = await liveFeedWithRecord();
    const d = dispatcher();
    await d.run();
    expect((await storeToken(f.id, fakeToken())).status).toBe(200);
    gh.answers = [{ status: 500 }];
    const preview = await h.api('GET', `/api/v1/feeds/${f.id}/records/${rid}`);
    const published = await h.api('POST', `/api/v1/feeds/${f.id}/records/${rid}/publish`, { version: preview.body.version });
    expect(published.status).toBe(200);
    expect(published.body.record).toMatchObject({ state: 'published' });
    // The nudge after the Publish started a pass: joined here, never the hour-long timer.
    await vi.waitFor(() => expect(gh.sent).toHaveLength(3));
    await d.run();
    const page = JSON.parse(await feedBytes()) as { items: { seq: number; data?: unknown }[] };
    expect(page.items).toHaveLength(1);
    expect(page.items[0]!.data).toMatchObject({ run_date: '2026-11-17' });
    expect((await view(f.id)).last).toMatchObject({ outcome: 'failed', status: 500, attempts: 3, seq: page.items[0]!.seq });
    // The owner's Unpublish starts nothing.
    expect((await h.api('POST', `/api/v1/feeds/${f.id}/records/${rid}/hold`)).status).toBe(200);
    await d.run();
    expect(gh.sent).toHaveLength(3);
  });
});

describe('Website update: QC-b6-3 (broad QC round 6)', () => {
  /** Custody admits the try, and while it does (the await the owner can act in), `meanwhile` happens. */
  const duringCustody = (meanwhile: () => Promise<void>) => {
    const real = h.sq.journal.admitExternal.bind(h.sq.journal);
    let once = false; // (storing a token is admitted to custody too: only the dispatcher's own try waits for `meanwhile`)
    vi.spyOn(h.sq.journal, 'admitExternal').mockImplementation(async (e) => {
      if (!once && (e as { type?: string }).type === 'feed.website_update_starting') {
        once = true;
        await meanwhile();
      }
      return real(e);
    });
  };

  it('a token removed while custody admits the try: nothing is sent, and the next pass says there is no token', async () => {
    const { f, d } = await ready();
    publishEntry(f, 'rec_gggggggggggg');
    duringCustody(async () => {
      expect((await api('DELETE', `/api/v1/feeds/${f.id}/dispatch/token`)).status).toBe(200);
    });
    await d.run();
    expect(gh.sent).toHaveLength(0);
    vi.restoreAllMocks();
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'skipped_no_token' });
  });

  it('switched off, or the token replaced, while custody admits it: nothing is sent with what was read before', async () => {
    const { f, d } = await ready();
    publishEntry(f, 'rec_hhhhhhhhhhhh');
    const rev = (await view(f.id)).settings.rev;
    duringCustody(async () => {
      expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: rev, enabled: false })).status).toBe(200);
    });
    await d.run();
    expect(gh.sent).toHaveLength(0);
    vi.restoreAllMocks();
    await d.run();
    expect(gh.sent).toHaveLength(0);
    expect((await view(f.id)).pending).toBeNull(); // passed over while off, as before (nothing started)
    // On again, a new item; the token replaced during custody: the old token is never sent.
    expect((await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: rev + 1, enabled: true })).status).toBe(200);
    publishEntry(f, 'rec_iiiiiiiiiiii');
    const replacement = fakeToken();
    duringCustody(async () => {
      expect((await storeToken(f.id, replacement)).status).toBe(200);
    });
    await d.run();
    vi.restoreAllMocks();
    await d.run();
    expect(gh.sent.map((s) => s.headers.authorization)).toEqual([`Bearer ${replacement}`]);
  });
});

describe('Website update: end-to-end QC round 1 (M1-1, M1-2)', () => {
  /** While custody admits `type`, `meanwhile` happens (once). */
  const duringCustodyOf = (type: string, meanwhile: () => Promise<void>) => {
    const real = h.sq.journal.admitExternal.bind(h.sq.journal);
    let once = false;
    vi.spyOn(h.sq.journal, 'admitExternal').mockImplementation(async (e) => {
      if (!once && (e as { type?: string }).type === type) {
        once = true;
        await meanwhile();
      }
      return real(e);
    });
  };
  const tokenStored = (feedId: string) => getSetting(h.sq.db, `feed_dispatch_token:${feedId}`) !== null;

  it('M1-1: a removal while a token save waits for custody wins: the save is refused, no token is put back', async () => {
    const { f } = await ready();
    duringCustodyOf('feed.website_token_storing', async () => {
      expect((await api('DELETE', `/api/v1/feeds/${f.id}/dispatch/token`)).status).toBe(200);
    });
    const r = await storeToken(f.id, fakeToken());
    vi.restoreAllMocks();
    expect(r.status).toBe(409);
    expect(tokenStored(f.id)).toBe(false);
  });

  it('M1-1: a removal with no token stored still stops a save already waiting', async () => {
    const f = makeFeed();
    duringCustodyOf('feed.website_token_storing', async () => {
      expect((await api('DELETE', `/api/v1/feeds/${f.id}/dispatch/token`)).status).toBe(200);
    });
    const r = await storeToken(f.id, fakeToken());
    vi.restoreAllMocks();
    expect(r.status).toBe(409);
    expect(tokenStored(f.id)).toBe(false);
  });

  it('M1-2: signed out while a token save or turning it on waits for custody: neither commits', async () => {
    const { f } = await ready({ token: false });
    const { endAllSessions } = await import('../src/auth/sessions.js');
    duringCustodyOf('feed.website_token_storing', async () => {
      endAllSessions(h.sq.db);
    });
    const r = await storeToken(f.id, fakeToken());
    vi.restoreAllMocks();
    expect(r.status).not.toBe(200);
    expect(tokenStored(f.id)).toBe(false);
  });

  it('M1-2: turning sending on (a widening) is not applied once the session has ended', async () => {
    const f = makeFeed();
    const v0 = await view(f.id);
    duringCustodyOf('feed.website_update_changing', async () => {
      const { endAllSessions } = await import('../src/auth/sessions.js');
      endAllSessions(h.sq.db);
    });
    const r = await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: v0.settings.rev, enabled: true, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'release' });
    vi.restoreAllMocks();
    expect(r.status).not.toBe(200);
    expect(getSetting(h.sq.db, `feed_dispatch:${f.id}`) === null || JSON.parse(getSetting(h.sq.db, `feed_dispatch:${f.id}`)!).rev === v0.settings.rev).toBe(true);
  });
});

describe('Website update: end-to-end QC round 2 (M2-3, M2-15)', () => {
  const duringCustodyOf = (type: string, meanwhile: () => Promise<void> | void) => {
    const real = h.sq.journal.admitExternal.bind(h.sq.journal);
    let once = false;
    vi.spyOn(h.sq.journal, 'admitExternal').mockImplementation(async (e) => {
      if (!once && (e as { type?: string }).type === type) {
        once = true;
        await meanwhile();
      }
      return real(e);
    });
  };
  const tokenStored = (feedId: string) => getSetting(h.sq.db, `feed_dispatch_token:${feedId}`) !== null;
  const owner = () => getPrincipal(h.sq.db, h.sq.ownerId())!;

  it('M2-3: a token save waiting for custody never lands on the feed made again after a delete (same slug, same row)', async () => {
    const f = makeFeed();
    duringCustodyOf('feed.website_token_storing', async () => {
      deleteFeed(h.sq, owner(), f.id);
      // Made again with the same slug: createFeed reuses the deleted feed's row (and id); then made live.
      h.sq.db.prepare("UPDATE feeds SET state = 'live', rev = rev + 1 WHERE id = ?").run(f.id);
    });
    const r = await storeToken(f.id, fakeToken());
    vi.restoreAllMocks();
    expect(r.status).toBe(409);
    expect(tokenStored(f.id)).toBe(false);
  });

  it('M2-3: a settings change waiting for custody never lands on the feed made again after a delete', async () => {
    const f = makeFeed();
    const v0 = await view(f.id);
    duringCustodyOf('feed.website_update_changing', () => {
      deleteFeed(h.sq, owner(), f.id);
      h.sq.db.prepare("UPDATE feeds SET state = 'live', rev = rev + 1 WHERE id = ?").run(f.id);
    });
    const r = await api('PATCH', `/api/v1/feeds/${f.id}/dispatch`, { expected_rev: v0.settings.rev, enabled: true, repo: 'example-org/example-website', workflow: 'release-watch.yml', ref: 'release' });
    vi.restoreAllMocks();
    expect(r.status).toBe(409);
    expect(getSetting(h.sq.db, `feed_dispatch:${f.id}`)).toBeNull();
  });

  it('M2-15: while the Square is paused nothing is sent; it waits and goes once the owner resumes', async () => {
    const { f, d } = await ready();
    setSetting(h.sq.db, 'paused', '1');
    publishEntry(f, 'rec_pppppppppppp');
    await d.run();
    await d.run();
    expect(gh.sent).toHaveLength(0);
    setSetting(h.sq.db, 'paused', '0');
    await d.run();
    expect(gh.sent).toHaveLength(1);
  });

  it('M2-15: a pause that lands while custody admits the try: nothing is sent', async () => {
    const { f, d } = await ready();
    publishEntry(f, 'rec_qqqqqqqqqqqq');
    duringCustodyOf('feed.website_update_starting', () => {
      setSetting(h.sq.db, 'paused', '1');
    });
    await d.run();
    vi.restoreAllMocks();
    expect(gh.sent).toHaveLength(0);
  });
});

describe('Website update: end-to-end QC round 3 (M3-13)', () => {
  it('a request sent with no answer (the outcome unknown) is never sent again; a refused connection still is', async () => {
    const { f, d } = await ready();
    const timeout = DISPATCH_TIMING.requestTimeoutMs;
    DISPATCH_TIMING.requestTimeoutMs = 300;
    gh.hold = true;
    try {
      publishEntry(f, 'rec_rrrrrrrrrrrr');
      await d.run();
    } finally {
      DISPATCH_TIMING.requestTimeoutMs = timeout;
      gh.hold = false;
    }
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'interrupted', attempts: 1 });
  });
});

describe('Website update: QC round ab4 (QC-ab4-9)', () => {
  it('QC-ab4-9: a gateway timeout (504) or bad gateway (502) may have started the workflow: never sent again', async () => {
    const { f, d } = await ready();
    gh.answers = [{ status: 504 }];
    publishEntry(f, 'rec_ssssssssssss');
    await d.run();
    expect(gh.sent).toHaveLength(1);
    expect((await view(f.id)).last).toMatchObject({ outcome: 'interrupted', status: 504, attempts: 1 });
  });
});
