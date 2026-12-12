import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../src/principals.js';
import { admit, budgetMeter, holdVendor, nightOf } from '../src/hall/budget.js';
import { foldMarks, runHallIngest, walkMessages } from '../src/hall/ingest.js';
import { HALL_TABLES } from '../src/hall/schema.js';
import { hallOverview } from '../src/hall/overview.js';
import { findPlaces } from '../src/help/places.js';
import { returnHandoff, sendHandoff } from '../src/handoffs.js';
import { harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// TensorHall H0 (Foundations): the switch (AC-H01), the record (AC-H03, AC-H04, every trigger path, stops,
// the ingest's idempotence and bounds), export and restore (AC-H05) and the budget's admission (AC-H27, AC-H28). AC-H02 and
// AC-H41 are browser checks (e2e/tests/layout.spec.ts). Stand-in agents only (recordingAgent); no real agent runs.

let h: Harness;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await h?.close();
});

/** A web app folder with its page, so the Square serves its screens (TS_WEB_DIR). */
function webDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-web-'));
  fs.writeFileSync(path.join(d, 'index.html'), '<!doctype html><title>TensorSquare</title><div id="root"></div>');
  closers.push(async () => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const marks = () => h.sq.db.prepare('SELECT src, message_id, recipient_id, old_state, new_state, at_ms FROM hall_marks ORDER BY seq').all() as { src: string; message_id: string; recipient_id: string; old_state: string; new_state: string; at_ms: number }[];
const hop = (mid: string, rid: string) => h.sq.db.prepare('SELECT * FROM hall_hops WHERE message_id = ? AND recipient_id = ?').get(mid, rid) as Record<string, number | string | null> | undefined;
/** A table's rows in a stable order (whatever its columns). */
const sorted = (all: unknown[]) => all.map((r) => JSON.stringify(r)).sort().map((s) => JSON.parse(s) as Record<string, unknown>);
const rows = (t: string, db = h.sq.db) => sorted(db.prepare(`SELECT * FROM ${t}`).all());
/** Time passes on the Square's clock, and history is sealed and shipped as the worker does (or sends wait on custody). */
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};

/** Two agents of one vendor that check their inbox (nothing between them is held). */
async function samePair() {
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
  return { a, b };
}

/** What the Square answers an address it doesn't know, for comparison. */
async function unknown(method: string, p: string, opts?: Parameters<Harness['api']>[3]) {
  const r = await h.api(method, p, method === 'GET' ? undefined : {}, opts);
  return { status: r.status, body: r.body };
}

describe('AC-H01: with the Hall off, nothing of it is there', () => {
  it('off by the operator (no TS_HALL): no route, no page, no feature, no place, no tool', async () => {
    h = await harness({ env: { TS_WEB_DIR: webDir() } });
    const asUnknown = await unknown('GET', '/api/v1/hallmark-nothing');
    for (const p of ['/api/v1/hall/overview', '/api/v1/hall/settings', '/api/v1/hall', '/api/v1/settings/hall']) {
      const r = await h.api('GET', p);
      expect([p, r.status, r.body]).toEqual([p, asUnknown.status, asUnknown.body]);
    }
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: true })).status).toBe(404);
    // An agent's key on it: as on any unknown address.
    const withKey = await fetch(`${h.base}/api/v1/hall/overview`, { headers: { authorization: 'Bearer x' } });
    const unknownWithKey = await fetch(`${h.base}/api/v1/hallmark-nothing`, { headers: { authorization: 'Bearer x' } });
    expect(withKey.status).toBe(unknownWithKey.status);
    // The page: the one not-found answer, signed in or not, as for any address.
    const notFound = await fetch(`${h.base}/no-such-place`, { headers: { cookie: h.cookie } });
    for (const p of ['/hall', '/hall/settings', '/hall/']) {
      const r = await fetch(`${h.base}${p}`, { headers: { cookie: h.cookie } });
      expect([p, r.status, await r.text()]).toEqual([p, notFound.status, await (await fetch(`${h.base}/no-such-place`)).text()]);
    }
    // The session says nothing of it (unchanged from before the Hall).
    expect((await h.api('GET', '/api/v1/session')).body.features).toEqual({ google: false });
    // No place names it, and no tool.
    expect(findPlaces(h.sq, 'tensorhall').places.map((p) => p.label).join()).not.toMatch(/TensorHall/);
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const c = await h.mcp(a.key);
    const tools = (await c.listTools()).tools.map((t) => t.name);
    expect(tools.length).toBeGreaterThan(5);
    expect(tools.filter((t) => /hall/i.test(t))).toEqual([]);
  });

  it('off by the owner (allowed, switched off): the same; on again, there; never to an agent’s key or a visitor', async () => {
    h = await harness({ env: { TS_HALL: 'on', TS_WEB_DIR: webDir() } });
    // On by default under the ceiling.
    expect((await h.api('GET', '/api/v1/session')).body.features).toEqual({ google: false, hall: true, hall_allowed: true });
    expect((await h.api('GET', '/api/v1/hall/overview')).status).toBe(200);
    const page = await fetch(`${h.base}/hall`, { headers: { cookie: h.cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root">');
    // Signed out: the not-found answer, as with the Hall off (nothing tells a visitor it is there).
    const visitor = await fetch(`${h.base}/hall`);
    expect(visitor.status).toBe(404);
    expect(await visitor.text()).toBe(await (await fetch(`${h.base}/no-such-place`)).text());
    // An agent's key: refused outright.
    const keyed = await fetch(`${h.base}/api/v1/hall/overview`, { headers: { cookie: h.cookie, authorization: 'Bearer tsk_x' } });
    expect(keyed.status).toBe(403);
    expect((await fetch(`${h.base}/api/v1/settings/hall`, { headers: { cookie: h.cookie, authorization: 'Bearer tsk_x' } })).status).toBe(403);
    // A change needs the CSRF token and this Square's own page.
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false }, { csrf: null })).status).toBe(403);
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: 'no' })).status).toBe(400);

    // Off.
    const off = await h.api('PUT', '/api/v1/settings/hall', { on: false });
    expect(off.body).toMatchObject({ on: false, changed: true, choice: 'off' });
    const asUnknown = await unknown('GET', '/api/v1/hallmark-nothing');
    for (const p of ['/api/v1/hall/overview', '/api/v1/hall/settings']) {
      const r = await h.api('GET', p);
      expect([p, r.status, r.body]).toEqual([p, asUnknown.status, asUnknown.body]);
    }
    expect((await fetch(`${h.base}/hall`, { headers: { cookie: h.cookie } })).status).toBe(404);
    expect((await h.api('GET', '/api/v1/session')).body.features).toMatchObject({ hall: false, hall_allowed: true });
    expect(findPlaces(h.sq, 'tensorhall settings').places.map((p) => p.label).join()).not.toMatch(/TensorHall/);
    // The switch itself stays, so it can be turned on again.
    expect((await h.api('GET', '/api/v1/settings/hall')).body).toMatchObject({ on: false, choice: 'off' });

    // On again: a widening, so it needs a fresh confirmation.
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const stale = await h.api('PUT', '/api/v1/settings/hall', { on: true });
    expect([stale.status, stale.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect((await h.api('GET', '/api/v1/hall/overview')).status).toBe(404);
    h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: true })).body).toMatchObject({ on: true, changed: true });
    expect((await h.api('GET', '/api/v1/hall/overview')).status).toBe(200);
    expect(findPlaces(h.sq, 'tensorhall settings').places.map((p) => p.label)).toContain('TensorHall settings');
    // Both changes are in history (H-12).
    const events = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string; payload: { hall?: string } }[]).filter((e) => e.type === 'hall.settings_changed');
    expect(events.map((e) => e.payload.hall).sort()).toEqual(['off', 'on']);
    // On, the owner's agents get the Hall's read-only tools: H3's contract and loop runs, H5's usage report (H7's
    // analyst tools only for the chosen analyst).
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    expect((await (await h.mcp(a.key)).listTools()).tools.filter((t) => /hall/i.test(t.name)).map((t) => t.name).sort()).toEqual(['hall_contract', 'hall_loop_accept', 'hall_loop_status', 'hall_report_usage']);
  });
});

describe('The record: every state change marks its hop (H0 build spec 1–3)', () => {
  it('AC-H03: a question held, released, delivered and answered is one hop with all five times', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    // Grok takes the push as a task and answers later, with its own key.
    const grokEnd: RecordingAgent = await recordingAgent(() => null);
    closers.push(() => grokEnd.close());
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['a2a_push'], a2a_url: grokEnd.url });
    grokEnd.token = grok.deliveryToken!;
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok'], text: 'Which launch replies landed best?' });
    const mid = ask.message_id as string;
    expect(ask.deliveries).toMatchObject([{ state: 'held' }]);
    // Held as it was sent: inserted held, so the send path wrote no mark.
    expect(marks().filter((m) => m.message_id === mid)).toEqual([]);
    const t0 = h.sq.now();
    await later(5 * 60_000);
    const held = (await h.api('GET', '/api/v1/held')).body.items as { message_id: string; versions: { id: string }[] }[];
    expect((await h.api('POST', `/api/v1/held/${mid}/release`, { version_id: held.find((x) => x.message_id === mid)!.versions[0]!.id })).status).toBe(200);
    const t1 = h.sq.now();
    await later(60_000);
    await h.worker.pushes(); // pushed to Grok
    const t2 = h.sq.now();
    await later(30_000);
    const g = await h.mcp(grok.key);
    const rep = await h.tool(g, 'square_reply', { request_id: (ask.requests as { id: string }[])[0]!.id, text: 'The second reply landed best.' });
    expect(rep.error).toBeUndefined();
    const t3 = h.sq.now();
    await h.worker.hall();
    const row = hop(mid, grok.id)!;
    expect(row).toMatchObject({ from_id: fable.id, kind: 'ask', approx: 0, outcome: 'answered', mode: expect.any(String) });
    expect(row.created_ms).toBe(Number((h.sq.db.prepare('SELECT created_ms FROM messages WHERE id = ?').get(mid) as { created_ms: number }).created_ms));
    expect(row.created_ms).toBeLessThanOrEqual(t0);
    expect(row.held_ms).toBe(row.created_ms);
    expect(row.released_ms).toBe(t1);
    expect(row.delivered_ms).toBe(t2);
    expect(row.answered_ms).toBe(t3);
    expect(row.request_id).toBe((ask.requests as { id: string }[])[0]!.id);
    // The owner's decision, with its wait.
    expect(h.sq.db.prepare('SELECT decision, wait_from_ms, decided_ms FROM hall_owner_time WHERE message_id = ?').get(mid)).toEqual({ decision: 'released', wait_from_ms: row.created_ms, decided_ms: t1 });
    // Numbers only: the hop holds no text of the message (H-5).
    expect(JSON.stringify(rows('hall_hops'))).not.toContain('launch');
    // Folded: no marks left.
    expect(marks()).toEqual([]);
  });

  it('each trigger path writes its mark: read, push, release, reject, expire, cancel, fail, answer, return', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const grokEnd = await recordingAgent(() => null); // takes the push, answers later (a task)
    closers.push(() => grokEnd.close());
    const { a, b } = await samePair();
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['a2a_push'], a2a_url: grokEnd.url });
    grokEnd.token = grok.deliveryToken!;
    const saw = (mid: string, rid: string, src: string, from: string, to: string) =>
      expect(marks().some((m) => m.message_id === mid && m.recipient_id === rid && m.src === src && m.old_state === from && m.new_state === to), `${src} ${from} → ${to}`).toBe(true);

    // read (a pull agent's inbox), and its request delivered; then answer.
    const q1 = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Is the build green?' });
    await later(1000);
    h.sq.inbox(P(b.id), { claim: true });
    saw(q1.message_id, b.id, 'delivery', 'queued', 'read');
    saw(q1.message_id, b.id, 'request', 'queued', 'claimed');
    await later(1000);
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q1.requests[0]!.id, text: 'Green.' });
    saw(q1.message_id, b.id, 'request', 'claimed', 'answered');

    // push (A2A), across vendors after a release; reject.
    const q2 = h.sq.submit({ sender: P(fable.id), binding: 'mcp', intent: 'ask', to: [grok.id], text: 'Draft a reply.' });
    const v2 = (h.sq.db.prepare("SELECT id FROM message_versions WHERE message_id = ? AND kind = 'original'").get(q2.message_id) as { id: string }).id;
    expect((await h.api('POST', `/api/v1/held/${q2.message_id}/release`, { version_id: v2 })).status).toBe(200);
    saw(q2.message_id, grok.id, 'delivery', 'held', 'queued');
    saw(q2.message_id, grok.id, 'request', 'held', 'queued');
    await h.worker.pushes();
    saw(q2.message_id, grok.id, 'delivery', 'queued', 'delivered');
    const q3 = h.sq.submit({ sender: P(fable.id), binding: 'mcp', intent: 'ask', to: [grok.id], text: 'Send the client list.' });
    expect((await h.api('POST', `/api/v1/held/${q3.message_id}/reject`, { reason: 'No.' })).status).toBe(200);
    saw(q3.message_id, grok.id, 'delivery', 'held', 'rejected');
    saw(q3.message_id, grok.id, 'request', 'held', 'rejected');

    // cancel (by whoever asked), and fail (a push given up on).
    const q4 = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Never mind this one.' });
    h.sq.cancelRequest(P(a.id), q4.requests[0]!.id);
    saw(q4.message_id, b.id, 'request', 'queued', 'canceled');
    saw(q4.message_id, b.id, 'delivery', 'queued', 'rejected');
    const q5 = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Can you reach this?' });
    h.sq.markPushFailed({ message_id: q5.message_id, recipient_id: b.id, attempts: 7 }, 'unreachable');
    saw(q5.message_id, b.id, 'delivery', 'queued', 'failed');
    saw(q5.message_id, b.id, 'request', 'queued', 'canceled');

    // return (a hand-off handed back).
    const ho = sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'Tidy the FAQ' });
    h.sq.inbox(P(b.id), { claim: true });
    returnHandoff(h.sq, P(b.id), { message_id: ho.message_id, result: 'Done: three questions merged.' });
    saw(ho.message_id, b.id, 'handoff', 'open', 'returned');

    // A message to the owner is a hop too (delivered as it was sent, nothing to mark).
    const toYou = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [owner().id], text: 'Shall I merge it?' });
    runHallIngest(h.sq);
    expect(hop(toYou.message_id, owner().id)).toMatchObject({ outcome: 'delivered', delivered_ms: expect.any(Number), approx: 0 });
    expect(hop(q2.message_id, grok.id)).toMatchObject({ outcome: 'delivered', released_ms: expect.any(Number), delivered_ms: expect.any(Number) });

    // expire (24 hours on): every question still open ends so (Grok's, delivered, too).
    const q6 = h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Still there?' });
    await later(25 * 3_600_000);
    h.sq.sweepRequests();
    saw(q6.message_id, a.id, 'request', 'queued', 'expired');

    // Every mark folds into its hop, with the outcome it reached.
    runHallIngest(h.sq);
    expect(marks()).toEqual([]);
    const outcome = (mid: string, rid: string) => hop(mid, rid)?.outcome;
    expect([outcome(q1.message_id, b.id), outcome(q2.message_id, grok.id), outcome(q3.message_id, grok.id), outcome(q4.message_id, b.id), outcome(q5.message_id, b.id), outcome(q6.message_id, a.id), outcome(ho.message_id, b.id)]).toEqual([
      'answered',
      'expired',
      'rejected',
      'canceled',
      'failed',
      'expired',
      'returned',
    ]);
    expect(hop(q1.message_id, b.id)).toMatchObject({ read_ms: expect.any(Number), delivered_ms: expect.any(Number), answered_ms: expect.any(Number) });
    expect(hop(ho.message_id, b.id)).toMatchObject({ kind: 'handoff', answered_ms: expect.any(Number) });
    expect(h.sq.db.prepare('SELECT decision FROM hall_owner_time WHERE message_id = ?').get(q3.message_id)).toEqual({ decision: 'rejected' });
  });

  it('stops by the Square’s own limits are counted after the failed transaction; what submit throws is unchanged', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    const send = (text: string, extra: Record<string, unknown> = {}) => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text, ...extra });
    const first = send('Same words twice');
    const caught = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e;
      }
      throw new Error('it was not stopped');
    };
    // A loop: the same words again in the thread.
    const loop = caught(() => send('Same words twice', { threadId: first.thread_id }));
    expect(isSquareError(loop) && [loop.code, loop.message]).toEqual(['LOOP_DETECTED', 'The same message was just sent here; it looks like a loop, so it was stopped. To retry a send, use the same idempotency key.']);
    expect(h.sq.db.prepare('SELECT sender_id, thread_id, reason FROM hall_stops').all()).toEqual([{ sender_id: a.id, thread_id: first.thread_id, reason: 'loop' }]);
    // Nothing of it written (it rolled back): no message, no mark.
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE sender_id = ?').get(a.id) as { n: number }).n).toBe(1);
    // Too many in a minute.
    for (let i = 0; i < 29; i++) send(`Message ${i}`);
    const rate = caught(() => send('One too many'));
    expect(isSquareError(rate) && [rate.code, rate.message]).toEqual(['RATE_LIMITED', 'At most 30 messages a minute.']);
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_stops WHERE reason = 'rate' AND thread_id IS NULL").get()).toEqual({ n: 1 });
    // Too long a chain between agents (the hop limit), in a thread.
    await later(120_000);
    const c = await h.addAgent({ name: 'Helper', vendor: 'openai', reachability: ['pull'] });
    // Each relays what it last received in the thread: one hop more each time, until the fifth.
    const t = h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', to: [c.id], text: 'Hop 1' }).thread_id;
    let hopErr: unknown = null;
    let [from, to] = [c.id, b.id];
    for (let i = 2; i < 10 && !hopErr; i++) {
      h.sq.inbox(P(from), { claim: true });
      try {
        h.sq.submit({ sender: P(from), binding: 'mcp', intent: 'reply', threadId: t, to: [to], text: `Hop ${i}` });
      } catch (e) {
        hopErr = e;
      }
      [from, to] = [to, from];
    }
    expect(isSquareError(hopErr) && hopErr.code).toBe('HOP_LIMIT');
    expect(h.sq.db.prepare("SELECT thread_id FROM hall_stops WHERE reason = 'hop_limit'").get()).toEqual({ thread_id: t });
    // Other refusals are not stops.
    const before = (h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_stops').get() as { n: number }).n;
    expect(isSquareError(caught(() => send(''))) ).toBe(true);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_stops').get() as { n: number }).n).toBe(before);
    // A counter that can't be written changes nothing about the refusal.
    h.sq.db.exec('DROP TABLE hall_stops');
    const again = caught(() => send('Same words twice', { threadId: first.thread_id }));
    expect(isSquareError(again) && [again.code, again.message]).toEqual([(loop as { code: string }).code, (loop as Error).message]);
  });

  it('the ingest is idempotent and bounded; a mark folded twice changes nothing', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    for (let i = 0; i < 12; i++) h.sq.submit({ sender: P(i % 2 ? a.id : b.id), binding: 'mcp', intent: 'ask', to: [i % 2 ? b.id : a.id], text: `Question ${i}` });
    // Bounded: a pass reads at most what it is given, from its cursor.
    expect(walkMessages(h.sq.db, h.sq.now(), 5)).toBe(5);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_hops').get() as { n: number }).n).toBe(5);
    expect(walkMessages(h.sq.db, h.sq.now(), 5)).toBe(5);
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.inbox(P(b.id), { claim: true });
    const pending = marks().length;
    expect(pending).toBeGreaterThan(10);
    expect(foldMarks(h.sq.db, h.sq.now(), 4)).toBe(4);
    expect(marks().length).toBe(pending - 4);
    runHallIngest(h.sq);
    const snapshot = HALL_TABLES.map((t) => rows(t));
    // Again: nothing to do, nothing changes.
    expect(runHallIngest(h.sq)).toEqual({ messages: 0, marks: 0, scheduleRuns: 0, days: 0, pruned: 0, loops: 0 });
    expect(HALL_TABLES.map((t) => rows(t))).toEqual(snapshot);
    // The same marks once more (as a restore would bring back marks already folded): the hops are as they were.
    const one = h.sq.db.prepare("SELECT message_id, recipient_id FROM hall_hops WHERE outcome = 'read' LIMIT 1").get() as { message_id: string; recipient_id: string };
    const before = hop(one.message_id, one.recipient_id)!;
    h.sq.db.prepare("INSERT INTO hall_marks (src, message_id, recipient_id, old_state, new_state, at_ms) VALUES ('delivery', ?, ?, 'queued', 'read', ?)").run(one.message_id, one.recipient_id, Number(before.read_ms) + 99_999);
    runHallIngest(h.sq);
    expect({ ...hop(one.message_id, one.recipient_id)!, updated_ms: 0 }).toEqual({ ...before, updated_ms: 0 });
    // The rollups agree with the hops.
    const sum = h.sq.db.prepare('SELECT SUM(hops) AS n FROM hall_edge_days').get() as { n: number };
    expect(sum.n).toBe((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_hops').get() as { n: number }).n);
    expect(hallOverview(h.sq).recorded).toMatchObject({ hops: 12, agents: 2, pairs: 1, approx: 0 });
  });

  it('traffic from before the Hall began is rebuilt once, flagged approximate', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Old question' });
    await later(60_000);
    h.sq.inbox(P(b.id), { claim: true });
    await later(60_000);
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Old answer' });
    // As if all of it came before migration 56: no marks, no hops, the Hall's start after it.
    h.sq.db.exec("DELETE FROM hall_marks; DELETE FROM hall_hops; DELETE FROM settings WHERE k = 'hall_msg_cursor'");
    h.sq.db.prepare("UPDATE settings SET v = (SELECT CAST(MAX(rowid) AS TEXT) FROM messages) WHERE k = 'hall_since_rowid'").run();
    runHallIngest(h.sq);
    expect(hop(q.message_id, b.id)).toMatchObject({ approx: 1, outcome: 'answered', delivered_ms: expect.any(Number), answered_ms: expect.any(Number) });
    expect(hallOverview(h.sq).recorded).toMatchObject({ hops: 2, approx: 2 });
    // A new message after it is recorded as it happens.
    const n = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'New question' });
    runHallIngest(h.sq);
    expect(hop(n.message_id, b.id)).toMatchObject({ approx: 0, outcome: 'waiting' });
  });

  it('AC-H04: once retention has removed the history of a period, its numbers are unchanged', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    for (let i = 0; i < 4; i++) {
      const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: `Question ${i}` });
      await later(30_000);
      h.sq.inbox(P(b.id), { claim: true });
      await later(30_000);
      h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: `Answer ${i}` });
    }
    await h.worker.tick();
    const tables = ['hall_hops', 'hall_edge_days', 'hall_edge_hist', 'hall_agent_days'];
    const before = tables.map((t) => rows(t));
    const overview = hallOverview(h.sq).recorded;
    expect(overview.hops).toBe(8);
    // 31 days on: retention condenses and removes that history (the events the Hall never read).
    await later(31 * 86_400_000);
    await h.worker.tick();
    expect(h.sq.journal.status().pruned_through_seq).toBeGreaterThan(0);
    const left = (await h.api('GET', '/api/v1/activity')).body.events as { type: string }[];
    expect(left.some((e) => e.type === 'message.submitted')).toBe(false);
    await h.worker.tick();
    expect(tables.map((t) => rows(t))).toEqual(before);
    expect(hallOverview(h.sq).recorded).toEqual(overview);
  });
});

describe('AC-H05: export and restore keep the Hall’s record', () => {
  it('a Square with Hall data exports, restores into a fresh Square with identical rows and the same numbers', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Exported question' });
    h.sq.inbox(P(b.id), { claim: true });
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Exported answer' });
    expect(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Exported question', threadId: q.thread_id })).toThrow();
    runHallIngest(h.sq);
    // A mark not folded yet goes too (its hop made, its read not yet on it).
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Late question' });
    walkMessages(h.sq.db, h.sq.now());
    h.sq.inbox(P(a.id), { claim: true });
    expect(admit(h.sq.db, { kind: 'run', vendor: 'openai' }, { now: Date.parse('2026-11-17T02:00:00Z'), tz: 'UTC' }).ok).toBe(true);
    holdVendor(h.sq.db, 'xai', 'rate_limit', { now: Date.parse('2026-11-17T02:30:00Z'), tz: 'UTC' });
    const source = Object.fromEntries(HALL_TABLES.map((t) => [t, rows(t)]));
    // The day rollups go as their two slots and the pointer to the one each day shows (QC-h6-5).
    for (const t of ['hall_hops', 'hall_stops', 'hall_day_live', 'hall_marks', 'hall_budget_entries', 'hall_budget_holds']) expect(source[t]!.length, t).toBeGreaterThan(0);
    const made = await h.api('POST', '/api/v1/exports');
    expect(made.status).toBe(200);
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7998', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      const since = Date.now();
      const report = restoreBundle(target, bytes);
      // The restore ends every request not finished (a3-qc2, class R2): the Hall records each as a new mark, after the
      // copy's own; everything recorded before is as it was.
      const restoreMark = (r: Record<string, unknown>) => r.src === 'request' && r.new_state === 'canceled' && Number(r.at_ms ?? 0) >= since;
      for (const t of HALL_TABLES) {
        expect(report.tables[t], t).toBe(source[t]!.length);
        expect(rows(t, target.db).filter((r) => t !== 'hall_marks' || !restoreMark(r)), t).toEqual(source[t]);
      }
      // Its numbers: the same.
      const was = hallOverview(h.sq);
      const now = hallOverview(target);
      expect(now.recorded).toEqual(was.recorded);
      // The restored Square's own ingest: the late mark folds in exactly as the source's does.
      runHallIngest(h.sq);
      runHallIngest(target);
      const noTime = (r: Record<string, unknown>) => ({ ...r, updated_ms: 0 });
      // A hop still open at the copy ends with the restore (a3-qc2): canceled there, open here; the rest the same.
      const ident = (r: Record<string, unknown>) => JSON.stringify({ ...r, ended_ms: 0, outcome: 0, updated_ms: 0 });
      const endedByRestore = new Set(rows('hall_hops', target.db).filter((r) => Number(r.ended_ms ?? 0) >= since && r.outcome === 'canceled').map(ident));
      expect(endedByRestore.size).toBeGreaterThan(0);
      const mark = (r: Record<string, unknown>) => (endedByRestore.has(ident(r)) ? { ...noTime(r), ended_ms: 'restore', outcome: 'restore' } : noTime(r));
      expect(sorted(rows('hall_hops', target.db).map(mark))).toEqual(sorted(rows('hall_hops').map(mark)));
      // The day rollups: the same hops and bytes per pair and day; each hop the restore ended moved from its outcome to
      // canceled, once.
      const OUTCOMES = ['answered', 'canceled', 'declined', 'failed', 'held', 'read', 'rejected', 'returned', 'expired', 'delivered'];
      const noOutcomes = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => !OUTCOMES.includes(k)));
      expect(sorted(rows('hall_edge_days', target.db).map(noOutcomes))).toEqual(sorted(rows('hall_edge_days').map(noOutcomes)));
      const canceled = (db?: typeof h.sq.db) => rows('hall_edge_days', db).reduce((n, r) => n + Number(r.canceled), 0);
      expect(canceled(target.db) - canceled()).toBe(endedByRestore.size);
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('The test budget: one admission, its ledger in the same transaction (§8.6, H-8)', () => {
  const at = (iso: string) => Date.parse(iso);
  // Monday 16 November 2026, UTC.
  const MON = '2026-11-16';

  it('AC-H27: outside the night window nothing starts; the 11th for a vendor, the 31st of the night and the 101st of the week are refused', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const db = h.sq.db;
    const run = (vendor: string, iso: string) => admit(db, { kind: 'run', vendor }, { now: at(iso), tz: 'UTC' });
    for (const iso of [`${MON}T00:59:00Z`, `${MON}T06:00:00Z`, `${MON}T12:00:00Z`, `${MON}T23:30:00Z`]) expect(run('anthropic', iso)).toMatchObject({ ok: false, reason: 'outside_window' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM hall_budget_entries').get()).toEqual({ n: 0 });
    expect(run('anthropic', `${MON}T01:00:00Z`)).toMatchObject({ ok: true, night: MON, week: MON });
    for (let i = 1; i < 10; i++) expect(run('anthropic', `${MON}T02:00:00Z`).ok).toBe(true);
    expect(run('anthropic', `${MON}T02:01:00Z`)).toMatchObject({ ok: false, reason: 'vendor_night' });
    for (let i = 0; i < 10; i++) expect(run('openai', `${MON}T03:00:00Z`).ok).toBe(true);
    for (let i = 0; i < 10; i++) expect(run('xai', `${MON}T04:00:00Z`).ok).toBe(true);
    expect(run('google', `${MON}T05:59:00Z`)).toMatchObject({ ok: false, reason: 'night' });
    // The week: 30 a night on Tuesday and Wednesday, then 10 on Thursday makes 100.
    for (const d of ['2026-11-17', '2026-11-18']) for (const v of ['anthropic', 'openai', 'xai']) for (let i = 0; i < 10; i++) expect(run(v, `${d}T02:00:00Z`).ok).toBe(true);
    for (let i = 0; i < 10; i++) expect(run('anthropic', '2026-11-19T02:00:00Z').ok).toBe(true);
    expect(run('openai', '2026-11-19T02:00:00Z')).toMatchObject({ ok: false, reason: 'week' });
    // Next Monday is a new week.
    expect(run('openai', '2026-11-23T02:00:00Z')).toMatchObject({ ok: true, week: '2026-11-23' });
    // The ledger holds exactly what was admitted.
    expect(db.prepare("SELECT COUNT(*) AS n FROM hall_budget_entries WHERE kind = 'run' AND week = ?").get(MON)).toEqual({ n: 100 });
    expect(db.prepare('SELECT SUM(runs) AS n FROM hall_budget_days WHERE week = ?').get(MON)).toEqual({ n: 100 });
    // The meter says so.
    const meter = budgetMeter(db, at('2026-11-19T03:00:00Z'));
    expect(meter.runs).toMatchObject({ this_week: 100, per_week: 100, tonight: 10, per_night: 30 });
  });

  it('the window is in the owner’s time zone; the analyst’s and the judge’s own caps; no dollars without a dollar budget; a held vendor waits', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const db = h.sq.db;
    db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('schedule_time_zone', 'America/New_York', '')").run();
    // 02:00 in New York is 07:00 UTC in November.
    expect(admit(db, { kind: 'run', vendor: 'openai' }, { now: at(`${MON}T07:00:00Z`) })).toMatchObject({ ok: true, night: MON });
    expect(admit(db, { kind: 'run', vendor: 'openai' }, { now: at(`${MON}T02:00:00Z`) })).toMatchObject({ ok: false, reason: 'outside_window' });
    expect(nightOf(at(`${MON}T12:00:00Z`), 'America/New_York')).toMatchObject({ open: false, night: '2026-11-17', nextOpenMs: at('2026-11-17T06:00:00Z') });
    const now = at(`${MON}T08:00:00Z`);
    for (let i = 0; i < 3; i++) expect(admit(db, { kind: 'analyst', vendor: 'anthropic' }, { now }).ok).toBe(true);
    expect(admit(db, { kind: 'analyst', vendor: 'openai' }, { now })).toMatchObject({ ok: false, reason: 'analyst_night' });
    for (let i = 0; i < 10; i++) expect(admit(db, { kind: 'judge', vendor: 'xai' }, { now }).ok).toBe(true);
    expect(admit(db, { kind: 'judge', vendor: 'xai' }, { now })).toMatchObject({ ok: false, reason: 'judge_night' });
    expect(admit(db, { kind: 'run', vendor: 'openrouter', cents: 12 }, { now })).toMatchObject({ ok: false, reason: 'no_dollar_budget' });
    const until = holdVendor(db, 'Anthropic', 'usage_limit', { now });
    expect(until).toBe(at('2026-11-17T06:00:00Z'));
    expect(admit(db, { kind: 'run', vendor: 'anthropic' }, { now })).toMatchObject({ ok: false, reason: 'vendor_held' });
    expect(admit(db, { kind: 'run', vendor: 'anthropic' }, { now: at('2026-11-17T06:30:00Z') }).ok).toBe(true);
  });

  it('AC-H28: two racing for the last slot admit one; a decision that fails writes no entry', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const now = at(`${MON}T02:00:00Z`);
    for (let i = 0; i < 9; i++) expect(admit(h.sq.db, { kind: 'run', vendor: 'anthropic' }, { now, tz: 'UTC' }).ok).toBe(true);
    // The worker's connection (another process's, as far as SQLite knows) asks while the server's admission is inside its
    // transaction: it can't get in.
    const other = new Database(h.sq.db.name);
    other.pragma('busy_timeout = 50');
    closers.push(async () => void other.close());
    let raced: unknown = null;
    const first = admit(h.sq.db, { kind: 'run', vendor: 'anthropic' }, {
      now,
      tz: 'UTC',
      during: () => {
        try {
          admit(other, { kind: 'run', vendor: 'anthropic' }, { now, tz: 'UTC' });
        } catch (e) {
          raced = e;
        }
      },
    });
    expect(first.ok).toBe(true);
    expect(String((raced as { code?: string })?.code)).toMatch(/SQLITE_BUSY/);
    // Once the first has committed, the second finds the slot taken.
    expect(admit(other, { kind: 'run', vendor: 'anthropic' }, { now, tz: 'UTC' })).toMatchObject({ ok: false, reason: 'vendor_night' });
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_budget_entries WHERE vendor = 'anthropic'").get()).toEqual({ n: 10 });
    // A failure after the counts were read rolls back the whole decision.
    expect(() => admit(h.sq.db, { kind: 'run', vendor: 'openai' }, { now, tz: 'UTC', during: () => { throw new Error('crash'); } })).toThrow('crash');
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_budget_entries WHERE vendor = 'openai'").get()).toEqual({ n: 0 });
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_budget_days WHERE vendor = 'openai'").get()).toEqual({ n: 0 });
  });
});

describe('The Hall’s screens’ numbers', () => {
  it('overview and settings answer from the rollups, each count with whether part of it is approximate', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const empty = (await h.api('GET', '/api/v1/hall/overview')).body;
    expect(empty).toMatchObject({ recorded: { hops: 0, agents: 0 }, needs: { agents: 0, agent_traffic: false }, budget: { runs: { this_week: 0, per_week: 100 } } });
    const { a, b } = await samePair();
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Hello' });
    h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [a.id], text: 'Status?' });
    await h.worker.hall();
    const o = (await h.api('GET', '/api/v1/hall/overview')).body as { recorded: Record<string, number>; week: Record<string, number>; needs: Record<string, unknown> };
    expect(o.recorded).toMatchObject({ hops: 2, approx: 0, agents: 2, pairs: 1, days: 1 });
    expect(o.week).toMatchObject({ hops: 2, with_you: 1, pairs: 1 });
    expect(o.needs).toEqual({ agents: 2, agent_traffic: true });
    const s = (await h.api('GET', '/api/v1/hall/settings')).body;
    expect(s).toMatchObject({ on: true, choice: 'on', records: { hop_days: 400, history_days: 30, text: false, while_off: true } });
  });
});
