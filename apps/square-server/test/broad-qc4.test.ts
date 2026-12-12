import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FEED_PAGE } from '../src/feeds/feeds.js';
import { ANSWERS, answersInFlight } from '../src/uploads.js';
import { PUSHES } from '../src/worker.js';
import { agentMessage, harness, type Harness } from './helpers.js';

// Broad QC round 4: a public feed's page is bounded in bytes and sent within the Square's bound on answers
// being sent (QC4-2); slow A2A endpoints never make a schedule's run late, and a push batch is bounded in time (QC4-4).

let h: Harness;
const closers: (() => Promise<void> | void)[] = [];
/** A worker run started by a test: stopped, and waited for, before the Square closes. */
let running: Promise<void> | null = null;
beforeEach(async () => {
  h = await harness();
  expect((await h.api('PUT', '/api/v1/schedule-settings', { quiet: null })).status).toBe(200);
});
afterEach(async () => {
  h.worker.stop();
  // Endpoints answer what they hold and close, so a push waiting on one ends and the run stops.
  for (const c of closers.splice(0).reverse()) await c();
  if (running) await running;
  running = null;
  await h.close();
});

describe('QC4-2: public feed pages', () => {
  /** A live feed of `n` entries, each a json block of about `kb` KB (written as a sync would have published them). */
  function bigFeed(n: number, kb: number): void {
    const now = new Date(h.sq.now()).toISOString();
    h.sq.db
      .prepare("INSERT INTO feeds (id, slug, project, tag, principal_id, schema_json, mode, link_hosts, state, id_secret, next_seq, rev, created_at, updated_at) VALUES ('feed_big', 'big-feed', 'P', 'feed/big', 'prn_x', '{}', 'auto', '[]', 'live', ?, ?, 1, ?, ?)")
      .run(randomBytes(32).toString('hex'), n + 1, now, now);
    const add = h.sq.db.prepare("INSERT INTO feed_entries (feed_id, seq, item_id, record_id, version, data, reviewed, removed, published_at) VALUES ('feed_big', ?, ?, ?, 'v', ?, 1, 0, '2026-11-15T00:00:00Z')");
    for (let i = 1; i <= n; i++) add.run(i, `item${String(i).padStart(28, '0')}`, `rec_${i}`, JSON.stringify({ n: i, text: 'x'.repeat(kb * 1024) }));
  }
  const get = (q: string) => fetch(`${h.base}/pub/big-feed.json${q}`);

  it('a page holds at most FEED_PAGE.bytes; paging by next_cursor still returns every entry exactly once, in order', async () => {
    bigFeed(20, 200);
    const first = await get('?limit=100');
    expect(first.status).toBe(200);
    const text = await first.text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(FEED_PAGE.bytes);
    const page = JSON.parse(text) as { next_cursor: number; has_more: boolean; items: { seq: number }[] };
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.length).toBeLessThan(20);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).toBe(page.items.at(-1)!.seq);
    const seen: number[] = [];
    let since = 0;
    for (let guard = 0; guard < 50; guard++) {
      const r = await get(`?since=${since}&limit=100`);
      const p = (await r.json()) as { next_cursor: number; has_more: boolean; items: { seq: number }[] };
      seen.push(...p.items.map((i) => i.seq));
      if (!p.has_more) break;
      since = p.next_cursor;
    }
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    // The envelope is as before.
    expect(Object.keys(JSON.parse(text) as object)).toEqual(['feed', 'schema_version', 'generated_at', 'next_cursor', 'has_more', 'items']);
    // Every answer's charge is released once it has been sent.
    await new Promise((r) => setTimeout(r, 50));
    expect(answersInFlight()).toBe(0);
  });

  it('is refused with 503 (not cached) when the Square has no room to send it, and nothing is held', async () => {
    bigFeed(3, 200);
    const total = ANSWERS.total;
    ANSWERS.total = 64 * 1024;
    try {
      const r = await get('');
      expect(r.status).toBe(503);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(((await r.json()) as { error: string }).error).toBe('BUSY');
    } finally {
      ANSWERS.total = total;
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(answersInFlight()).toBe(0);
    expect((await get('')).status).toBe(200);
  });
});

/** An A2A endpoint that answers only when told to (or after `delayMs`). */
async function slowAgent(delayMs: number | null) {
  const held: (() => void)[] = [];
  let received = 0;
  let answered = 0;
  const app = express();
  app.post('/a2a', express.json(), (req, res) => {
    received++;
    const answer = () => {
      if (res.writableEnded) return;
      answered++;
      res.json({ jsonrpc: '2.0', id: (req.body as { id: number }).id, result: agentMessage('later') });
    };
    if (delayMs === null) held.push(answer);
    else setTimeout(answer, delayMs);
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const close = () => {
    for (const a of held.splice(0)) a();
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  };
  closers.push(close);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`, received: () => received, answered: () => answered };
}

describe('QC4-4: schedules and slow A2A pushes', () => {
  it('a schedule’s run is recorded on time while a push waits on an endpoint that does not answer', async () => {
    const stuck = await slowAgent(null);
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.addAgent({ name: 'Grok', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: stuck.url });
    const builder = await h.addAgent({ name: 'Builder', vendor: 'openai', reachability: ['pull'] });
    const s = await h.api('POST', '/api/v1/schedules', { agent_id: builder.id, name: 'Triage', prompt: 'Answer what is waiting.', rule: { type: 'interval', minutes: 60 }, missed: 'skip' });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
    // The schedule falls due; then a push to an endpoint that never answers is queued.
    h.clock.advance(61 * 60_000);
    await h.worker.maintain();
    const ask = await h.tool(await h.mcp(fable.key), 'square_ask', { to: ['Grok'], text: 'are you there' });
    expect(ask.error, JSON.stringify(ask)).toBeUndefined();
    await h.worker.maintain();

    running = h.worker.run(20, ['network', 'schedules', 'wake']);
    const fired = () => h.sq.db.prepare("SELECT COUNT(*) AS n FROM notices WHERE principal_id = ? AND kind = 'schedule.fired'").get(builder.id) as { n: number };
    const until = Date.now() + 5000;
    while (Date.now() < until && (stuck.received() === 0 || fired().n === 0)) await new Promise((r) => setTimeout(r, 20));
    // The push is out and unanswered (its call waits up to 15 s), and the run has been recorded meanwhile, as sent.
    expect(stuck.received()).toBe(1);
    expect(stuck.answered()).toBe(0);
    expect(fired().n).toBe(1);
    const runs = ((await h.api('GET', '/api/v1/schedules')).body as { schedules: { runs: { state: string }[] }[] }).schedules[0]!.runs;
    expect(runs[0]!.state).toBe('sent');
  }, 20_000);

  it('a push batch starts no new push after PUSHES.batchMs; the rest go on the next pass', async () => {
    const a = await slowAgent(150);
    const b = await slowAgent(150);
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: a.url });
    const nova = await h.addAgent({ name: 'Nova', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: b.url });
    const ask = await h.tool(await h.mcp(fable.key), 'square_ask', { to: ['Grok', 'Nova'], text: 'are you there' });
    expect(ask.error, JSON.stringify(ask)).toBeUndefined();
    const batch = PUSHES.batchMs;
    PUSHES.batchMs = 50;
    try {
      expect((await h.worker.pushes()).pushed).toBe(1);
      expect(a.received() + b.received()).toBe(1);
      // The other was not tried: still queued, no attempt counted, no lease taken.
      const untried = h.sq.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE recipient_id IN (?, ?) AND state = 'queued' AND attempts = 0").get(grok.id, nova.id) as { n: number };
      expect(untried.n).toBe(1);
      await h.worker.pushes();
      expect([a.received(), b.received()]).toEqual([1, 1]);
    } finally {
      PUSHES.batchMs = batch;
    }
  });
});
