import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { admit, budgetMeter, holdVendor } from '../src/hall/budget.js';
import { foldMarks, INGEST_LIMITS, pruneOld, recomputeDay, recomputeDirty, REQUEST_LOOKUPS, runHallIngest, walkMessages } from '../src/hall/ingest.js';
import { returnHandoff, sendHandoff } from '../src/handoffs.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H0, QC round h0: one test for each server finding, each of which fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const hop = (mid: string, rid: string, db = h.sq.db) => db.prepare('SELECT * FROM hall_hops WHERE message_id = ? AND recipient_id = ?').get(mid, rid) as Record<string, number | string | null> | undefined;
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
async function samePair() {
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
  return { a, b };
}

describe('QC-h0-1: nobody without the owner’s session can tell a Square has the Hall', () => {
  it('an agent’s key with no session gets what any unknown address gets, Hall on or off; the owner still gets the 403', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const call = async (method: string, p: string, cookie?: string) => {
      const r = await fetch(`${h.base}${p}`, { method, headers: { authorization: 'Bearer tsk_anything', 'content-type': 'application/json', origin: h.base, ...(cookie ? { cookie } : {}) }, body: method === 'GET' ? undefined : '{"on":true}' });
      return { status: r.status, cache: r.headers.get('cache-control'), body: await r.text() };
    };
    for (const state of ['on', 'off'] as const) {
      if (state === 'off') expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
      for (const method of ['GET', 'PUT']) {
        const unknown = await call(method, '/api/v1/hallmark-nothing');
        for (const p of ['/api/v1/hall/overview', '/api/v1/hall/settings', '/api/v1/settings/hall']) expect([state, method, p, await call(method, p)]).toEqual([state, method, p, unknown]);
      }
    }
    // The owner, signed in, sending a key by mistake: told plainly.
    h.sq.db.prepare("UPDATE settings SET v = 'on' WHERE k = 'hall'").run();
    expect((await call('GET', '/api/v1/hall/overview', h.cookie)).status).toBe(403);
    expect((await call('GET', '/api/v1/settings/hall', h.cookie)).status).toBe(403);
  });
});

describe('QC-h0-2: the ingest never holds the write lock long', () => {
  it('a message’s request is found by index, never by scanning its recipient’s requests', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    for (const sql of REQUEST_LOOKUPS) {
      const plan = (h.sq.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('msg_x', 'prn_x') as { detail: string }[]).map((r) => r.detail).join(' | ');
      expect(plan, sql).toMatch(/USING (COVERING )?INDEX (requests_message|requests_ask)\b/);
      expect(plan, sql).not.toMatch(/requests_recipient|SCAN requests/);
    }
  });

  it('a pass stops starting batches once its time budget is spent, each batch its own short transaction', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    for (let i = 0; i < 12; i++) h.sq.submit({ sender: P(i % 2 ? a.id : b.id), binding: 'mcp', intent: 'ask', to: [i % 2 ? b.id : a.id], text: `Question ${i}` });
    const batch = INGEST_LIMITS.batch;
    INGEST_LIMITS.batch = 5;
    try {
      expect(walkMessages(h.sq.db, h.sq.now(), INGEST_LIMITS.messages, 0)).toBe(5);
      expect(walkMessages(h.sq.db, h.sq.now())).toBe(7);
    } finally {
      INGEST_LIMITS.batch = batch;
    }
  });
});

describe('QC-h0-3: turning the Hall on waits on custody, as every widening does', () => {
  it('while history is too far behind custody, on is refused and nothing changes; off still works', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    // History left unshipped for two minutes: past custody's bound.
    h.clock.advance(120_000);
    const refused = await h.api('PUT', '/api/v1/settings/hall', { on: true });
    expect([refused.status, refused.body.error]).toEqual([503, 'CUSTODY_LAG']);
    expect((await h.api('GET', '/api/v1/settings/hall')).body).toMatchObject({ on: false });
    await h.worker.maintain();
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: true })).body).toMatchObject({ on: true });
  });
});

describe('QC-h0-4: every schedule run is counted once, whatever happens to its row', () => {
  it('a run after a schedule was deleted (its rowids reused) still counts', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await samePair();
    const make = async (name: string) => (await h.api('POST', '/api/v1/schedules', { agent_id: a.id, name, prompt: 'Look at the news.', rule: { type: 'daily', at: '07:30' } })).body.schedule as { id: string };
    const s1 = await make('Morning');
    expect((await h.api('POST', `/api/v1/schedules/${s1.id}/run`)).status).toBe(200);
    runHallIngest(h.sq);
    const runs = () => (h.sq.db.prepare('SELECT COALESCE(SUM(schedule_runs), 0) AS n FROM hall_agent_days WHERE agent_id = ?').get(a.id) as { n: number }).n;
    expect(runs()).toBe(1);
    expect((await h.api('DELETE', `/api/v1/schedules/${s1.id}`)).status).toBe(200);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM schedule_runs').get()).toEqual({ n: 0 });
    const s2 = await make('Evening');
    expect((await h.api('POST', `/api/v1/schedules/${s2.id}/run`)).status).toBe(200);
    runHallIngest(h.sq);
    expect(runs()).toBe(2);
    // Counted once: another pass changes nothing.
    runHallIngest(h.sq);
    expect(runs()).toBe(2);
  });
});

describe('QC-h0-5: a restore keeps traffic recorded as it happened recorded', () => {
  it('pending marks of a recorded message restore into the same exact hop as the source’s', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Recorded question' });
    await later(1000);
    h.sq.inbox(P(b.id), { claim: true });
    const firstRead = h.sq.now();
    // Its lease runs out (back to delivered), and it is read again; none of this folded yet.
    await later(31 * 60_000);
    h.sq.sweepRequests();
    await later(1000);
    h.sq.inbox(P(b.id), { claim: true });
    expect(hop(q.message_id, b.id)).toBeUndefined();
    const made = await h.api('POST', '/api/v1/exports');
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-qc5-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7997', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      restoreBundle(target, bytes);
      runHallIngest(h.sq);
      runHallIngest(target);
      const source = hop(q.message_id, b.id)!;
      expect(source).toMatchObject({ approx: 0, read_ms: firstRead });
      // The restore ends every request not finished (a3-qc2, class R2), and the Hall records that as it happens: what was
      // read before the copy stays (read_ms, approx); the hop now ends, canceled.
      expect({ ...hop(q.message_id, b.id, target.db)!, updated_ms: 0 }).toEqual({ ...source, updated_ms: 0, ended_ms: expect.any(Number), outcome: 'canceled' });
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('QC-h0-6: a day kept is never rebuilt from part of its hops', () => {
  it('pruning on the 400th anniversary leaves that day whole, so a later change to it keeps its totals', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const db = h.sq.db;
    const day = '2025-10-01';
    const t = (hhmm: string) => Date.parse(`${day}T${hhmm}:00.000Z`);
    const ins = db.prepare(
      "INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES (?, 'prn_b', 'thr_1', 'prn_a', 'ask', 'mcp', 1, 'pass_through', 10, ?, 'waiting', 0, 0)",
    );
    ins.run('msg_morning', t('08:00'));
    ins.run('msg_evening', t('20:00'));
    recomputeDay(db, day);
    const total = () => (db.prepare('SELECT SUM(hops) AS n FROM hall_edge_days WHERE day = ?').get(day) as { n: number }).n;
    expect(total()).toBe(2);
    const now = t('12:00') + 400 * 86_400_000;
    pruneOld(db, now);
    db.prepare("INSERT INTO hall_marks (src, message_id, recipient_id, old_state, new_state, at_ms) VALUES ('delivery', 'msg_evening', 'prn_b', 'queued', 'read', ?)").run(t('21:00'));
    foldMarks(db, now);
    recomputeDirty(db, now);
    expect(total()).toBe(2);
    // The next day on, the whole day goes; its totals stay.
    pruneOld(db, now + 86_400_000);
    expect(db.prepare('SELECT COUNT(*) AS n FROM hall_hops').get()).toEqual({ n: 0 });
    expect(total()).toBe(2);
  });
});

describe('QC-h0-7: a hand-off handed back is returned, whatever its request did', () => {
  it('returned after its request expired: returned, at the time it was handed back', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    const ho = sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'Tidy the FAQ' });
    h.sq.inbox(P(b.id), { claim: true });
    runHallIngest(h.sq);
    await later(26 * 3_600_000);
    h.sq.sweepRequests();
    runHallIngest(h.sq);
    expect(hop(ho.message_id, b.id)!.outcome).toBe('expired');
    returnHandoff(h.sq, P(b.id), { message_id: ho.message_id, result: 'Done late: three questions merged.' });
    const back = h.sq.now();
    runHallIngest(h.sq);
    expect(hop(ho.message_id, b.id)).toMatchObject({ outcome: 'returned', answered_ms: back, ended_ms: null });
    expect((h.sq.db.prepare('SELECT returned FROM hall_edge_days WHERE from_id = ? AND to_id = ?').get(a.id, b.id) as { returned: number }).returned).toBe(1);
  });
});

describe('QC-h0-8 to -10: the budget', () => {
  const at = (iso: string) => Date.parse(iso);

  it('QC-h0-8: a part of a cent is a cost (no dollar budget: refused); a cost that isn’t a number is refused outright', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const now = at('2026-11-16T02:00:00Z');
    expect(admit(h.sq.db, { kind: 'run', vendor: 'openrouter', cents: 0.5 }, { now, tz: 'UTC' })).toMatchObject({ ok: false, reason: 'no_dollar_budget' });
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(() => admit(h.sq.db, { kind: 'run', vendor: 'openrouter', cents: bad }, { now, tz: 'UTC' })).toThrow(/finite amount/);
      expect(() => admit(h.sq.db, { kind: 'run', vendor: 'openrouter', minutes: bad }, { now, tz: 'UTC' })).toThrow(/finite amount/);
    }
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_budget_entries').get()).toEqual({ n: 0 });
    // With a budget, it is counted as a whole cent.
    h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('hall_dollar_budget', '{\"night_cents\":500,\"month_cents\":2500}', '')").run();
    expect(admit(h.sq.db, { kind: 'run', vendor: 'openrouter', cents: 0.5 }, { now, tz: 'UTC' }).ok).toBe(true);
    expect(h.sq.db.prepare('SELECT cents FROM hall_budget_entries').get()).toEqual({ cents: 1 });
  });

  it('QC-h0-9: a limit signal in the day holds the vendor until tonight’s window, not tomorrow night’s', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    expect(holdVendor(h.sq.db, 'anthropic', 'rate_limit', { now: at('2026-11-16T12:00:00Z'), tz: 'UTC' })).toBe(at('2026-11-17T01:00:00Z'));
    // Reported after a window closed (06:10): the next night's.
    expect(holdVendor(h.sq.db, 'openai', 'usage_limit', { now: at('2026-11-16T06:10:00Z'), tz: 'UTC' })).toBe(at('2026-11-17T01:00:00Z'));
    // During a window: the one after it.
    expect(holdVendor(h.sq.db, 'xai', 'rate_limit', { now: at('2026-11-17T02:00:00Z'), tz: 'UTC' })).toBe(at('2026-11-18T01:00:00Z'));
  });

  it('QC-h0-10: “this week” on a Sunday afternoon is still this week', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    for (let i = 0; i < 3; i++) expect(admit(h.sq.db, { kind: 'run', vendor: 'openai' }, { now: at('2026-11-22T02:00:00Z'), tz: 'UTC' }).ok).toBe(true);
    expect(budgetMeter(h.sq.db, at('2026-11-22T05:00:00Z')).runs.this_week).toBe(3);
    expect(budgetMeter(h.sq.db, at('2026-11-22T12:00:00Z'))).toMatchObject({ week: '2026-11-16', runs: { this_week: 3 } });
    expect(budgetMeter(h.sq.db, at('2026-11-23T00:30:00Z'))).toMatchObject({ week: '2026-11-23', runs: { this_week: 0 } });
  });
});

describe('QC-h0-11: every stop counted can be opened', () => {
  it('the owner gets the rows behind the counts, newest first, by day and a page at a time; nobody else does', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await samePair();
    const first = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Same words' });
    expect(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Same words', threadId: first.thread_id })).toThrow();
    await later(2 * 86_400_000);
    expect(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Same words', threadId: first.thread_id })).not.toThrow();
    const second = h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Other words' });
    expect(() => h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Other words', threadId: second.thread_id })).toThrow();
    const all = (await h.api('GET', '/api/v1/hall/stops')).body as { stops: { sender: string; reason: string; thread_id: string; thread_title: string }[]; total: number; next: number | null };
    expect(all.total).toBe(2);
    expect(all.stops.map((s) => [s.sender, s.reason, s.thread_id])).toEqual([
      ['ChatGPT', 'loop', second.thread_id],
      ['Codex', 'loop', first.thread_id],
    ]);
    expect(all.stops[0]!.thread_title).toEqual(expect.any(String));
    // From a day on (as the week's count is).
    const today = new Date(h.sq.now()).toISOString().slice(0, 10);
    expect(((await h.api('GET', `/api/v1/hall/stops?since=${today}`)).body as { total: number }).total).toBe(1);
    // A page at a time.
    const p1 = (await h.api('GET', '/api/v1/hall/stops?limit=1')).body as { stops: { sender: string }[]; next: number };
    expect(p1.stops.map((s) => s.sender)).toEqual(['ChatGPT']);
    const p2 = (await h.api('GET', `/api/v1/hall/stops?limit=1&before=${p1.next}`)).body as { stops: { sender: string }[]; next: number | null };
    expect([p2.stops.map((s) => s.sender), p2.next]).toEqual([['Codex'], null]);
    expect((await h.api('GET', '/api/v1/hall/stops?since=yesterday')).status).toBe(400);
    // Only the owner: no session, the not-signed-in answer; an agent's key, refused.
    expect((await h.api('GET', '/api/v1/hall/stops', undefined, { cookie: null })).status).toBe(401);
    expect((await fetch(`${h.base}/api/v1/hall/stops`, { headers: { cookie: h.cookie, authorization: 'Bearer tsk_x' } })).status).toBe(403);
  });
});
