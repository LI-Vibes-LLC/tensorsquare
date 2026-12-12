import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { DAY_MS, recomputeDirty, runHallIngest, utcDay } from '../src/hall/ingest.js';
import { HALL_TABLES } from '../src/hall/schema.js';
import { countBankCall, flushBankCounts } from '../src/hall/see/counters.js';
import { findLoops, foldLoops } from '../src/hall/see/loops.js';
import { agentSheet, edgeSheet, hallGlance, hallMap, replay } from '../src/hall/see/map.js';
import { attentionMs, recordSeen } from '../src/hall/see/seen.js';
import { addDuration, newHist, quantile, stat } from '../src/hall/see/stats.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H1 (See): the map's edges, volumes and medians per window (AC-H06), loops as one counter
// (AC-H07), the routes' gate and bounds, the layout (history), the attention beacon, the new counters (wake-ups, helper
// runs, memory traffic, effects and change cards waiting for the owner), export and restore, the histograms' arithmetic,
// and the 90-day map's speed. AC-H08 (the list shows every edge the canvas does, and passes axe) is a browser check
// (e2e/tests/layout.spec.ts, a11y.spec.ts). Stand-in agents only; no real agent runs, no budget spent.

let h: Harness;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const MIN = 60_000;
const HOUR = 3_600_000;
let seq = 0;

/** A hop written straight into the record, as the ingest would have (its day marked for the rollups). */
function seedHop(x: { from: string; to: string; thread?: string; kind?: string; created: number; delivered?: number | null; answered?: number | null; held?: number | null; released?: number | null; ended?: number | null; outcome: string; approx?: boolean }): string {
  const id = `msg_test${String(++seq).padStart(8, '0')}`;
  h.sq.db
    .prepare(
      `INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, request_id, mode, size_bytes, created_ms, held_ms, released_ms, delivered_ms, read_ms, answered_ms, ended_ms, outcome, approx, updated_ms)
       VALUES (?, ?, ?, ?, ?, 'mcp', 1, NULL, 'pass_through', 100, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
    )
    .run(id, x.to, x.thread ?? `thr_${id}`, x.from, x.kind ?? 'ask', x.created, x.held ?? null, x.released ?? null, x.delivered ?? null, x.answered ?? null, x.ended ?? null, x.outcome, x.approx ? 1 : 0, h.sq.now());
  h.sq.db.prepare('INSERT OR IGNORE INTO hall_dirty_days (day) VALUES (?)').run(utcDay(x.created));
  return id;
}

/** The rollups and loops brought up to date. */
function settle(): void {
  while (recomputeDirty(h.sq.db, h.sq.now()) > 0);
  while (foldLoops(h.sq.db, h.sq.now()) > 0);
}

async function three() {
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
  return { a: a.id, b: b.id, c: c.id, keys: { a: a.key, b: b.key, c: c.key } };
}

/** Time passes on the Square's clock, and history is sealed and shipped as the worker does (or sends wait on custody). */
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};

const within = (v: number | undefined, lo: number, hi: number) => expect(v !== undefined && v >= lo && v < hi, `${v} in [${lo}, ${hi})`).toBe(true);

describe('AC-H06: the map shows the right edges, volumes and medians for each window', () => {
  it('24 hours, 7, 30 and 90 days: edges, volumes, medians; older traffic left out; answers are not edges', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b, c } = await three();
    const now = h.sq.now();
    // Today: three questions from Codex to ChatGPT, answered 2, 4 and 6 minutes after they arrived; and ChatGPT's answers.
    for (const [i, m] of [2, 4, 6].entries()) {
      const t = now - (3 + i) * HOUR;
      seedHop({ from: a, to: b, created: t, delivered: t + MIN, answered: t + MIN + m * MIN, outcome: 'answered' });
      seedHop({ from: b, to: a, kind: 'answer', created: t + MIN + m * MIN, delivered: t + 2 * MIN + m * MIN, outcome: 'read' });
    }
    // Five days ago: two more, answered in 30 minutes.
    for (let i = 0; i < 2; i++) {
      const t = now - 5 * DAY_MS + i * HOUR;
      seedHop({ from: a, to: b, created: t, delivered: t, answered: t + 30 * MIN, outcome: 'answered' });
    }
    // Twenty days ago: ChatGPT to Grok, four answered in 3 hours, each held for the owner for 40 minutes first.
    for (let i = 0; i < 4; i++) {
      const t = now - 20 * DAY_MS + i * HOUR;
      seedHop({ from: b, to: c, created: t, held: t, released: t + 40 * MIN, delivered: t + 40 * MIN, answered: t + 40 * MIN + 3 * HOUR, outcome: 'answered' });
    }
    // Sixty days ago: Grok to Codex, one that expired. A hundred days ago: Codex to ChatGPT, out of every window.
    seedHop({ from: c, to: a, created: now - 60 * DAY_MS, ended: now - 59 * DAY_MS, outcome: 'expired' });
    seedHop({ from: a, to: b, created: now - 100 * DAY_MS, delivered: now - 100 * DAY_MS, answered: now - 100 * DAY_MS + MIN, outcome: 'answered' });
    settle();

    const edges = (w: '24h' | '7d' | '30d' | '90d') => Object.fromEntries(hallMap(h.sq, w).edges.map((e) => [e.id, e]));
    const ab = `${a}>${b}`;
    const bc = `${b}>${c}`;
    const ca = `${c}>${a}`;
    // No answer is an edge: nothing from ChatGPT to Codex, in any window.
    for (const w of ['24h', '7d', '30d', '90d'] as const) expect(edges(w)[`${b}>${a}`], w).toBeUndefined();

    const d1 = edges('24h');
    expect(Object.keys(d1)).toEqual([ab]);
    expect(d1[ab]).toMatchObject({ hops: 3, answered: 3, failed: 0, kinds: { ask: 3 } });
    within(d1[ab]!.speed?.median_ms, 2 * MIN, 5 * MIN);
    expect(d1[ab]!.speed?.n).toBe(3);

    const d7 = edges('7d');
    expect(Object.keys(d7).sort()).toEqual([ab]);
    expect(d7[ab]!.hops).toBe(5);
    within(d7[ab]!.speed?.median_ms, 5 * MIN, 10 * MIN);

    const d30 = edges('30d');
    expect(Object.keys(d30).sort()).toEqual([ab, bc].sort());
    expect(d30[bc]).toMatchObject({ hops: 4, held: 4, answered: 4 });
    within(d30[bc]!.speed?.median_ms, 2 * HOUR, 4 * HOUR);
    within(d30[bc]!.wait?.median_ms, 30 * MIN, HOUR);

    const d90 = edges('90d');
    expect(Object.keys(d90).sort()).toEqual([ab, bc, ca].sort());
    expect(d90[ab]!.hops).toBe(5);
    expect(d90[ca]).toMatchObject({ hops: 1, failed: 1, failure_share: 1 });

    // The nodes: the owner and the three agents, with their roles and vendors.
    const m = hallMap(h.sq, '90d');
    expect(m.nodes.map((n) => n.kind).sort()).toEqual(['agent', 'agent', 'agent', 'owner']);
    expect(m.nodes.find((n) => n.id === c)).toMatchObject({ name: 'Grok', vendor: 'xai', role: 'bot' });
    expect(m.grouped).toBe(false);

    // The edge's sheet: the same numbers, a day at a time, and the conversations behind them.
    const s = edgeSheet(h.sq, a, b, '7d');
    expect(s.edge?.hops).toBe(5);
    expect(s.per_day).toHaveLength(7);
    expect(s.per_day.reduce((x, d) => x + d.hops, 0)).toBe(5);
    expect(s.threads).toHaveLength(5);
    // An agent's sheet: what came in, how fast it was picked up and answered.
    const g = agentSheet(h.sq, b, '30d');
    expect(g.received).toBe(5);
    expect(g.in).toEqual([{ from: a, hops: 5 }]);
    expect(g.out).toEqual([{ to: c, hops: 4 }]);
    // Replay: the 30 days, each day's messages per edge.
    const r = replay(h.sq, '30d');
    expect(r.range.days).toHaveLength(30);
    const total = r.counts.reduce((x, day) => x + day.reduce((y, v) => y + v, 0), 0);
    expect(total).toBe(9);
    expect(() => replay(h.sq, '24h')).toThrow(/days/);
  });

  it('live traffic: a question asked and answered through the Square shows on the 24-hour map', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await three();
    const q = h.sq.submit({ sender: P(a), binding: 'mcp', intent: 'ask', to: [b], text: 'How far did the build get?' });
    await later(2 * MIN);
    h.sq.inbox(P(b), { claim: true });
    await later(7 * MIN);
    h.sq.submit({ sender: P(b), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'All green.' });
    await h.worker.hall();
    const e = hallMap(h.sq, '24h').edges.find((x) => x.id === `${a}>${b}`);
    expect(e).toMatchObject({ hops: 1, answered: 1 });
    within(e!.speed?.median_ms, 5 * MIN, 10 * MIN);
    expect(hallMap(h.sq, '24h').edges.find((x) => x.id === `${b}>${a}`)).toBeUndefined();
  });
});

describe('AC-H07: back and forth is one loop with a counter', () => {
  it('ten rounds between two agents is one loop of 10 rounds; a person between them splits it; three turns is none', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b, c } = await three();
    const owner = h.sq.ownerId();
    const t0 = h.sq.now() - 2 * DAY_MS;
    for (let i = 0; i < 20; i++) seedHop({ from: i % 2 ? b : a, to: i % 2 ? a : b, thread: 'thr_ten', created: t0 + i * MIN, delivered: t0 + i * MIN, answered: t0 + i * MIN + 30_000, outcome: 'answered' });
    // The owner steps in after two turns: two runs of two, neither a loop.
    const t1 = t0 + HOUR;
    for (const [i, [f, to]] of ([[a, b], [b, a], [owner, a], [a, b], [b, a]] as const).entries()) seedHop({ from: f, to, thread: 'thr_split', created: t1 + i * MIN, outcome: 'delivered' });
    // Three turns: not a loop.
    for (let i = 0; i < 3; i++) seedHop({ from: i % 2 ? c : a, to: i % 2 ? a : c, thread: 'thr_three', created: t1 + 2 * HOUR + i * MIN, outcome: 'delivered' });
    // Four turns, then the Square's own loop limit stopped the next send: a loop that ended "stopped".
    for (let i = 0; i < 4; i++) seedHop({ from: i % 2 ? c : b, to: i % 2 ? b : c, thread: 'thr_stop', created: t1 + 3 * HOUR + i * MIN, outcome: 'delivered' });
    h.sq.db.prepare("INSERT INTO hall_stops (sender_id, thread_id, reason, at_ms) VALUES (?, 'thr_stop', 'loop', ?)").run(b, t1 + 3 * HOUR + 5 * MIN);
    settle();

    const loops = h.sq.db.prepare('SELECT thread_id, turns, rounds, ended FROM hall_loops ORDER BY thread_id').all();
    expect(loops).toEqual([
      { thread_id: 'thr_stop', turns: 4, rounds: 2, ended: 'stopped' },
      { thread_id: 'thr_ten', turns: 20, rounds: 10, ended: 'answered' },
    ]);
    const [x, y] = a < b ? [a, b] : [b, a];
    const m = hallMap(h.sq, '7d');
    expect(m.loops.find((l) => l.a === x && l.b === y)).toEqual({ a: x, b: y, times: 1, rounds_avg: 10, rounds_max: 10, stopped: 0, approx: 0 });
    expect(m.loops).toHaveLength(2);
    // Rebuilt when the conversation changes, never counted twice.
    seedHop({ from: a, to: b, thread: 'thr_ten', created: t0 + 20 * MIN, outcome: 'delivered' });
    settle();
    expect(h.sq.db.prepare("SELECT turns, rounds FROM hall_loops WHERE thread_id = 'thr_ten'").all()).toEqual([{ turns: 21, rounds: 10 }]);
  });

  it('the same party twice in a row is a follow-up, not a turn; a message to several ends the run', () => {
    const t = (from: string, to: string[], at: number) => ({ from, to, at, outcome: 'delivered', approx: 0 });
    const none = () => false;
    expect(findLoops('t', [t('a', ['b'], 1), t('a', ['b'], 2), t('b', ['a'], 3), t('a', ['b'], 4), t('b', ['a'], 5)], none, [])).toMatchObject([{ turns: 4, rounds: 2 }]);
    expect(findLoops('t', [t('a', ['b'], 1), t('b', ['a'], 2), t('a', ['b', 'c'], 3), t('b', ['a'], 4), t('a', ['b'], 5)], none, [])).toEqual([]);
  });
});

describe('The routes: the Hall’s gate, bounded inputs, the layout in history', () => {
  it('off: the uniform not-found; on: an agent key refused, CSRF needed, inputs checked, layout saved and reset with history', async () => {
    h = await harness({});
    const asUnknown = await h.api('GET', '/api/v1/hallmark-nothing');
    for (const p of ['/api/v1/hall/map', '/api/v1/hall/map/edge?from=a&to=b', '/api/v1/hall/replay?window=7d']) {
      const r = await h.api('GET', p);
      expect([p, r.status, r.body]).toEqual([p, asUnknown.status, asUnknown.body]);
    }
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'effect', id: 'x' }] })).status).toBe(asUnknown.status);
    await h.close();

    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await three();
    expect((await h.api('GET', '/api/v1/hall/map')).status).toBe(200);
    expect((await fetch(`${h.base}/api/v1/hall/map`, { headers: { cookie: h.cookie, authorization: 'Bearer tsk_x' } })).status).toBe(403);
    expect((await h.api('GET', '/api/v1/hall/map?window=1y')).status).toBe(400);
    expect((await h.api('GET', '/api/v1/hall/map/edge?from=a')).status).toBe(400);
    expect((await h.api('GET', '/api/v1/hall/map/edge?from=nobody&to=nobody2')).status).toBe(404);
    expect((await h.api('GET', `/api/v1/hall/map/agent?id=${a}`)).status).toBe(200);
    expect((await h.api('GET', '/api/v1/hall/replay?window=24h')).status).toBe(400);
    // The layout: CSRF and this Square's page, bounded positions.
    const body = { positions: [{ node: a, x: 120, y: 300 }] };
    expect((await h.api('PUT', '/api/v1/hall/layout', body, { csrf: null })).status).toBe(403);
    expect((await h.api('PUT', '/api/v1/hall/layout', body, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node: a, x: 1e9, y: 0 }] })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: Array.from({ length: 61 }, (_, i) => ({ node: `n${i}`, x: 1, y: 1 })) })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node: 'bad node!', x: 1, y: 1 }] })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/hall/layout', body)).body).toEqual({ saved: 1 });
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node: b, x: 400, y: 300 }] })).status).toBe(200);
    expect(((await h.api('GET', '/api/v1/hall/map')).body.layout as Record<string, unknown>)[a]).toEqual({ x: 120, y: 300 });
    expect((await h.api('DELETE', '/api/v1/hall/layout', undefined, { csrf: null })).status).toBe(403);
    expect((await h.api('DELETE', '/api/v1/hall/layout')).body).toEqual({ removed: 2 });
    expect((await h.api('GET', '/api/v1/hall/map')).body.layout).toEqual({});
    const events = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string; payload: Record<string, unknown> }[]).filter((e) => e.type.startsWith('hall.layout'));
    expect(events.map((e) => e.type).sort()).toEqual(['hall.layout_changed', 'hall.layout_changed', 'hall.layout_reset']);
    // The seen beacon: bounded and checked.
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [] })).status).toBe(400);
    expect((await h.api('POST', '/api/v1/hall/seen', { items: Array.from({ length: 51 }, (_, i) => ({ kind: 'effect', id: `e${i}` })) })).status).toBe(400);
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'nonsense', id: 'x' }] })).status).toBe(400);
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'effect', id: 'x' }] }, { csrf: null })).status).toBe(403);
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'effect', id: 'nothing_here' }] })).body).toEqual({ ok: true });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_seen').get()).toEqual({ n: 0 });
  });
});

describe('Human review time: waiting and attention (§5.3)', () => {
  it('a held message seen then released: attention from first seen to the decision, capped at 10 minutes; unseen ones are only waiting', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const ask = async (text: string) => {
      const r = await h.tool(f, 'square_ask', { to: ['Grok'], text });
      expect(r.deliveries).toMatchObject([{ state: 'held' }]);
      return r.message_id as string;
    };
    const release = async (mid: string) => {
      const held = (await h.api('GET', '/api/v1/held')).body.items as { message_id: string; versions: { id: string }[] }[];
      expect((await h.api('POST', `/api/v1/held/${mid}/release`, { version_id: held.find((x) => x.message_id === mid)!.versions[0]!.id })).status).toBe(200);
    };
    const m1 = await ask('First question for Grok');
    const m2 = await ask('Second question for Grok');
    const m3 = await ask('Third question for Grok');
    await later(20 * MIN);
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'held_message', id: m1 }, { kind: 'held_message', id: m2 }, { kind: 'held_message', id: m3 }] })).body).toEqual({ ok: true });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_seen').get()).toEqual({ n: 3 });
    // Seen again: the first time stands.
    await later(MIN);
    expect((await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'held_message', id: m1 }] })).body).toEqual({ ok: true });
    await later(2 * MIN);
    await release(m1); // 3 minutes after it was seen
    await later(22 * MIN);
    await release(m2); // 25 minutes after: capped at 10
    // m3 seen too, but decided first from a phone the Hall doesn't see: let it stand unseen instead.
    h.sq.db.prepare("DELETE FROM hall_seen WHERE item_id = ?").run(m3);
    await release(m3);
    // A message no longer waiting can't be marked seen.
    expect(recordSeen(h.sq.db, h.sq.now(), [{ kind: 'held_message', id: m1 }])).toBe(0);
    await h.worker.hall();
    const rows = h.sq.db.prepare('SELECT message_id, wait_from_ms, seen_ms, decided_ms, decision FROM hall_owner_time ORDER BY decided_ms').all() as { message_id: string; wait_from_ms: number; seen_ms: number | null; decided_ms: number; decision: string }[];
    expect(rows.map((r) => [r.message_id, r.decision, r.seen_ms === null ? null : attentionMs(r)])).toEqual([
      [m1, 'released', 3 * MIN],
      [m2, 'released', 10 * MIN],
      [m3, 'released', null],
    ]);
    const g = hallGlance(h.sq);
    expect(g.waited).toMatchObject({ items: 3, by: { held_message: 3, effect: 0, change_card: 0 }, attention: { measured: 2, total_ms: 13 * MIN, unseen: 1 } });
    expect(g.waited.wait_total_ms).toBe((23 + 45 + 45) * MIN);
    expect(grok.id).toBeTruthy();
  });

  it('effects and change cards decided are recorded with the decision, never failing it; wake-ups, helper runs and memory traffic are counted', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, c } = await three();
    const db = h.sq.db;
    const iso = (ms: number) => new Date(ms).toISOString();
    const t = h.sq.now();
    // A change card: seen, then applied five minutes later.
    db.prepare("INSERT INTO change_cards (id, principal_id, explanation, changes, basis, status, created_at, expires_at) VALUES ('card_1', ?, 'x', '[]', '{}', 'open', ?, ?)").run(a, iso(t), iso(t + DAY_MS));
    expect(recordSeen(db, t + MIN, [{ kind: 'change_card', id: 'card_1' }])).toBe(1);
    db.prepare("UPDATE change_cards SET status = 'applied', decided_at = ? WHERE id = 'card_1'").run(iso(t + 6 * MIN));
    // One that lapsed: not the owner's decision.
    db.prepare("INSERT INTO change_cards (id, principal_id, explanation, changes, basis, status, created_at, expires_at) VALUES ('card_2', ?, 'x', '[]', '{}', 'open', ?, ?)").run(a, iso(t), iso(t + HOUR));
    db.prepare("UPDATE change_cards SET status = 'expired' WHERE id = 'card_2'").run();
    // A row in the way can't fail the decision it would record.
    db.prepare("INSERT INTO change_cards (id, principal_id, explanation, changes, basis, status, created_at, expires_at) VALUES ('card_3', ?, 'x', '[]', '{}', 'open', ?, ?)").run(a, iso(t), iso(t + HOUR));
    db.prepare("INSERT INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision) VALUES ('card_3', '', 'change_card', 'x', 'y', 1, NULL, 2, 'declined')").run();
    expect(db.prepare("UPDATE change_cards SET status = 'declined', decided_at = ? WHERE id = 'card_3'").run(iso(t + MIN)).changes).toBe(1);
    // An effect, held then approved.
    db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_1', 'http', 'api', 'Test', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(iso(t), iso(t));
    db.prepare("INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, status, created_at, updated_at) VALUES ('eff_1', 'con_1', ?, 'post', '{}', 'h', 'held', ?, ?)").run(c, iso(t), iso(t));
    expect(recordSeen(db, t + 2 * MIN, [{ kind: 'effect', id: 'eff_1' }])).toBe(1);
    db.prepare("UPDATE effects SET status = 'executing', decided_at = ?, updated_at = ? WHERE id = 'eff_1'").run(iso(t + 4 * MIN), iso(t + 4 * MIN));
    const own = db.prepare("SELECT message_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision FROM hall_owner_time WHERE item != 'held_message' ORDER BY message_id").all();
    expect(own).toEqual([
      { message_id: 'card_1', item: 'change_card', from_id: a, to_id: h.sq.ownerId(), wait_from_ms: t, seen_ms: t + MIN, decided_ms: t + 6 * MIN, decision: 'approved' },
      { message_id: 'card_2', item: 'change_card', from_id: a, to_id: h.sq.ownerId(), wait_from_ms: t, seen_ms: null, decided_ms: t + HOUR, decision: 'lapsed' },
      { message_id: 'card_3', item: 'change_card', from_id: 'x', to_id: 'y', wait_from_ms: 1, seen_ms: null, decided_ms: 2, decision: 'declined' },
      { message_id: 'eff_1', item: 'effect', from_id: c, to_id: h.sq.ownerId(), wait_from_ms: t, seen_ms: t + 2 * MIN, decided_ms: t + 4 * MIN, decision: 'approved' },
    ]);

    // Wake-ups: one sent on its third try (two failed), one given up after two.
    db.prepare("INSERT INTO wake_subscriptions (id, principal_id, url, secret_sealed, created_at, expires_at) VALUES ('ws_1', ?, 'http://x', 's', ?, ?)").run(c, iso(t), iso(t + DAY_MS));
    db.prepare("INSERT INTO wake_events (id, subscription_id, seq, created_at, next_ms, state) VALUES ('we_1', 'ws_1', 1, ?, ?, 'pending'), ('we_2', 'ws_1', 2, ?, ?, 'pending')").run(iso(t), t, iso(t), t);
    db.prepare("UPDATE wake_events SET state = 'sent', attempts = 3 WHERE id = 'we_1'").run();
    db.prepare("UPDATE wake_events SET state = 'dropped', attempts = 2, outcome = 'gave up: HTTP 500' WHERE id = 'we_2'").run();
    // A desktop helper run: counted as it starts, its 10 minutes as it ends.
    db.prepare("INSERT INTO helpers (id, name, key_hash, agents, created_at) VALUES ('hlp_1', 'My PC', 'k', '[]', ?)").run(iso(t));
    db.prepare("INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms) VALUES ('run_1', 'hlp_1', ?, 'codex', ?, ?)").run(a, iso(t), t + HOUR);
    db.prepare("UPDATE helper_runs SET ended_at = ?, exit_code = 0 WHERE id = 'run_1'").run(iso(t + 10 * MIN));
    // Memory traffic: two reads and a save.
    countBankCall(h.sq, a, 'read');
    countBankCall(h.sq, a, 'read');
    countBankCall(h.sq, a, 'save');
    flushBankCounts(h.sq.db);
    const day = utcDay(t);
    expect(db.prepare('SELECT wake_attempts, wake_failures FROM hall_agent_days WHERE agent_id = ? AND day = ?').get(c, day)).toEqual({ wake_attempts: 5, wake_failures: 4 });
    expect(db.prepare('SELECT helper_runs, helper_minutes, bank_calls FROM hall_agent_days WHERE agent_id = ? AND day = ?').get(a, day)).toEqual({ helper_runs: 1, helper_minutes: 10, bank_calls: 3 });
    expect(db.prepare('SELECT reads, saves FROM hall_bank_days WHERE agent_id = ? AND day = ?').get(a, day)).toEqual({ reads: 2, saves: 1 });
    const m = hallMap(h.sq, '7d');
    expect(m.memory).toEqual([{ agent: a, reads: 2, saves: 1 }]);
    expect(m.nodes.some((n) => n.kind === 'bank')).toBe(true);
    expect(m.helpers).toEqual([{ helper: 'helper:hlp_1', agent: a, runs: 1 }]);
    const s = agentSheet(h.sq, c, '7d');
    expect(s.wake).toMatchObject({ attempts: 5, failures: 4 });
    expect(agentSheet(h.sq, a, '7d')).toMatchObject({ helper: { runs: 1, minutes: 10 }, memory: { reads: 2, saves: 1 } });
    // The week: the owner's own decisions only (the lapsed card isn't one).
    const g = hallGlance(h.sq);
    expect(g.waited.by).toEqual({ held_message: 0, effect: 1, change_card: 1 });
    expect(g.waited.attention).toMatchObject({ measured: 2, total_ms: 7 * MIN });
  });
});

describe('Export and restore keep H1’s tables (H-11)', () => {
  it('loops, seen times, memory traffic and the layout come back as they were', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await three();
    const t0 = h.sq.now() - DAY_MS;
    for (let i = 0; i < 6; i++) seedHop({ from: i % 2 ? b : a, to: i % 2 ? a : b, thread: 'thr_x', created: t0 + i * MIN, outcome: 'delivered' });
    settle();
    countBankCall(h.sq, a, 'save');
    flushBankCounts(h.sq.db);
    h.sq.db.prepare("INSERT INTO hall_seen (kind, item_id, seen_ms) VALUES ('effect', 'eff_gone', ?)").run(t0);
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node: a, x: 10, y: 20 }] })).status).toBe(200);
    const sorted = (all: unknown[]) => all.map((r) => JSON.stringify(r)).sort();
    const rows = (t: string, db = h.sq.db) => sorted(db.prepare(`SELECT * FROM ${t}`).all());
    // Loops go as their two slots and the pointer to the one each conversation shows (QC-h6-5).
    for (const t of ['hall_loop_live', 'hall_loops_a', 'hall_loops_b', 'hall_seen', 'hall_bank_days', 'hall_layout']) expect(HALL_TABLES as readonly string[]).toContain(t);
    const source = Object.fromEntries(HALL_TABLES.map((t) => [t, rows(t)]));
    for (const t of ['hall_loop_live', 'hall_seen', 'hall_bank_days', 'hall_layout']) expect(source[t]!.length, t).toBeGreaterThan(0);
    const loopsBefore = rows('hall_loops');
    expect(loopsBefore.length).toBeGreaterThan(0);
    const made = await h.api('POST', '/api/v1/exports');
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-h1-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7997', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }), { clock: h.clock.now }); // the same clock as the source (H8: its windows never drift apart)
    try {
      restoreBundle(target, bytes);
      for (const t of HALL_TABLES) expect(rows(t, target.db), t).toEqual(source[t]);
      // Its own ingest rebuilds the loops from the restored hops: the same.
      runHallIngest(target);
      expect(rows('hall_loops', target.db)).toEqual(loopsBefore);
      expect(hallMap(target, '7d').loops).toEqual(hallMap(h.sq, '7d').loops);
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Medians from the histograms', () => {
  it('interpolated inside the bucket; "over 3 days" in the open last one; empty is null', () => {
    const hh = newHist();
    for (const v of [3 * MIN, 3 * MIN, 7 * MIN]) addDuration(hh, v);
    // Buckets [2, 5) min: 2; [5, 10) min: 1. The median (rank 1.5) is three quarters into [2, 5).
    expect(quantile(hh, 0.5)).toEqual({ ms: 2 * MIN + 0.75 * 3 * MIN, over: false });
    const long = newHist();
    addDuration(long, 5 * DAY_MS);
    expect(stat(long)).toMatchObject({ n: 1, median_over: true, p95_over: true });
    expect(stat(newHist())).toBeNull();
  });
});

describe('Speed (§3.4.2)', () => {
  it('the 90-day map of 100,000 hops answers from the rollups quickly', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const ids = [] as string[];
    for (let i = 0; i < 6; i++) ids.push((await h.addAgent({ name: `Agent ${i}`, vendor: i % 2 ? 'openai' : 'anthropic', reachability: ['pull'] })).id);
    const db = h.sq.db;
    const now = h.sq.now();
    const ins = db.prepare(
      `INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, request_id, mode, size_bytes, created_ms, held_ms, released_ms, delivered_ms, read_ms, answered_ms, ended_ms, outcome, approx, updated_ms)
       VALUES (?, ?, ?, ?, 'ask', 'mcp', 1, NULL, 'pass_through', 100, ?, NULL, NULL, ?, NULL, ?, NULL, 'answered', 0, ?)`,
    );
    db.transaction(() => {
      for (let i = 0; i < 100_000; i++) {
        const from = ids[i % 6]!;
        const to = ids[(i * 7 + 1) % 6]!;
        if (from === to) continue;
        const created = now - Math.floor((i / 100_000) * 89 * DAY_MS) - 1000;
        ins.run(`msg_p${i}`, to, `thr_p${i % 1800}`, from, created, created + 1000, created + ((i % 50) + 1) * 20_000, now);
      }
      db.prepare('INSERT OR IGNORE INTO hall_dirty_days (day) SELECT DISTINCT strftime(\'%Y-%m-%d\', created_ms / 1000, \'unixepoch\') FROM hall_hops').run();
      db.prepare('DELETE FROM hall_dirty_threads').run();
    }).immediate();
    while (recomputeDirty(db, now, 100) > 0);
    const hops = (db.prepare('SELECT COUNT(*) AS n FROM hall_hops').get() as { n: number }).n;
    expect(hops).toBeGreaterThan(80_000);
    hallMap(h.sq, '90d'); // warm
    const t = performance.now();
    const m = hallMap(h.sq, '90d');
    const took = performance.now() - t;
    console.log(JSON.stringify({ msg: 'hall map 90d', hops, ms: Math.round(took) }));
    expect(m.edges.reduce((s, e) => s + e.hops, 0)).toBe(hops);
    // The target is 150 ms; the assert leaves room for a loaded machine.
    expect(took).toBeLessThan(600);
  }, 120_000);
});
