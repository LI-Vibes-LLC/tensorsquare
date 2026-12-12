import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { DAY_MS, recomputeDirty, runHallIngest, utcDay } from '../src/hall/ingest.js';
import { HALL_TABLES } from '../src/hall/schema.js';
import { bankCallKind, countBankCall, flushBankCounts, queuedBankCounts } from '../src/hall/see/counters.js';
import { foldLoops, LOOP_LIMITS, LOOP_OVERHEAD } from '../src/hall/see/loops.js';
import { agentSheet, hallGlance, hallMap, MAX_NODES } from '../src/hall/see/map.js';
import { harness, type Harness } from './helpers.js';

// TensorHall QC round h1: a test per server finding, each failing if its finding comes back. QC-h1-6 (a 410 wake
// counted) is in b20.test.ts, beside the MCP Events wake it drives; QC-h1-11, -14 and -15 are the web app's (e2e).

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const MIN = 60_000;
const HOUR = 3_600_000;
const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
let n = 0;
function hop(x: { from: string; to: string; thread: string; at: number; outcome?: string }) {
  h.sq.db
    .prepare(`INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES (?, ?, ?, ?, 'ask', 'mcp', 1, 'pass_through', 10, ?, ?, 0, ?)`)
    .run(`msg_q${String(++n).padStart(9, '0')}`, x.to, x.thread, x.from, x.at, x.outcome ?? 'delivered', h.sq.now());
}
const allLoops = () => {
  while (foldLoops(h.sq.db, h.sq.now()) > 0);
};
const loopsOf = (thread: string) => h.sq.db.prepare('SELECT a_id, b_id, turns, rounds, ended FROM hall_loops WHERE thread_id = ?').all(thread);
async function two() {
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
  return { a: a.id, b: b.id };
}

describe('QC-h1-1: folding loops never holds the write lock long', () => {
  it('a conversation’s stops are found by index; a pass stops starting transactions when its budget is spent, each bounded', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await two();
    const plan = (h.sq.db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM hall_stops WHERE thread_id = ? AND at_ms BETWEEN ? AND ? LIMIT 1').all('t', 0, 1) as { detail: string }[]).map((r) => r.detail).join(' ');
    expect(plan).toMatch(/USING (COVERING )?INDEX hall_stops_thread/);
    const t0 = h.sq.now() - DAY_MS;
    h.sq.db.transaction(() => {
      for (let t = 0; t < 1200; t++) for (let i = 0; i < 4; i++) hop({ from: i % 2 ? b : a, to: i % 2 ? a : b, thread: `thr_${String(t).padStart(5, '0')}`, at: t0 + t * MIN + i });
      const st = h.sq.db.prepare("INSERT INTO hall_stops (sender_id, thread_id, reason, at_ms) VALUES (?, NULL, 'rate', ?)");
      for (let i = 0; i < 100_000; i++) st.run(a, t0 + i);
    })();
    const dirty = () => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_dirty_threads').get() as { n: number }).n;
    expect(dirty()).toBe(1200);
    // A zero budget: one transaction, of at most one chunk of hops, each conversation also charged its bookkeeping rows
    // (QC-h6-5: 2000 / (4 + 5): 222 conversations of 4 done, and a part of the next, carried on in the next transaction).
    const per = Math.floor(LOOP_LIMITS.chunk / (4 + LOOP_OVERHEAD));
    const chunks = foldLoops(h.sq.db, h.sq.now(), 0);
    expect(chunks).toBe(per + 1);
    expect(dirty()).toBe(1200 - per);
    allLoops();
    expect(dirty()).toBe(0);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_loops').get() as { n: number }).n).toBe(1200);
  }, 120_000);
});

describe('QC-h1-2: a long conversation is read to its end', () => {
  it('turns after the first 5,000 hops still make a loop; a change during a rebuild starts it over', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await two();
    const owner = h.sq.ownerId();
    const t0 = h.sq.now() - 2 * DAY_MS;
    h.sq.db.transaction(() => {
      for (let i = 0; i < 5000; i++) hop({ from: a, to: owner, thread: 'thr_long', at: t0 + i });
      for (let i = 0; i < 4; i++) hop({ from: i % 2 ? b : a, to: i % 2 ? a : b, thread: 'thr_long', at: t0 + 10_000 + i * MIN });
    })();
    // One chunk, then a change lands: the rebuild starts over and still finds the loop once.
    expect(foldLoops(h.sq.db, h.sq.now(), 0)).toBe(1);
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_loop_state WHERE thread_id = 'thr_long'").get()).toEqual({ n: 1 });
    hop({ from: a, to: b, thread: 'thr_long', at: t0 + 10_000 + 4 * MIN });
    allLoops();
    expect(loopsOf('thr_long')).toEqual([{ a_id: a < b ? a : b, b_id: a < b ? b : a, turns: 5, rounds: 2, ended: 'open' }]);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_loop_state').get()).toEqual({ n: 0 });
  });
});

describe('QC-h1-3: a stop after a loop was folded updates it', () => {
  it('four turns folded (open), then the loop limit stops the next send: the loop is stopped', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await two();
    const t0 = h.sq.now() - HOUR;
    for (let i = 0; i < 4; i++) hop({ from: i % 2 ? b : a, to: i % 2 ? a : b, thread: 'thr_s', at: t0 + i * MIN });
    allLoops();
    expect(loopsOf('thr_s')).toMatchObject([{ ended: 'open' }]);
    h.sq.db.prepare("INSERT INTO hall_stops (sender_id, thread_id, reason, at_ms) VALUES (?, 'thr_s', 'loop', ?)").run(a, t0 + 4 * MIN);
    allLoops();
    expect(loopsOf('thr_s')).toMatchObject([{ ended: 'stopped' }]);
  });
});

describe('QC-h1-4, -5: memory traffic never slows a Bank call, and counts only memory that worked', () => {
  it('with the database locked by another writer, counting returns at once; the count is written once it is free', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await two();
    const other = new Database(h.sq.db.name);
    try {
      other.prepare('BEGIN IMMEDIATE').run();
      const t = performance.now();
      countBankCall(h.sq, a, 'save');
      expect(flushBankCounts(h.sq.db)).toBe(0);
      expect(performance.now() - t).toBeLessThan(200);
      expect(queuedBankCounts()).toBe(1);
      other.prepare('COMMIT').run();
    } finally {
      other.close();
    }
    expect(flushBankCounts(h.sq.db)).toBe(1);
    expect(h.sq.db.prepare('SELECT reads, saves FROM hall_bank_days WHERE agent_id = ?').get(a)).toEqual({ reads: 0, saves: 1 });
    expect(queuedBankCounts()).toBe(0);
  });

  it('a refused save, an error and Bank work that isn’t memory are not counted', () => {
    expect(bankCallKind('tensorbank_save_memory', { content: [] })).toBe('save');
    expect(bankCallKind('tensorbank_save_memory', { isError: true, content: [] })).toBeNull();
    expect(bankCallKind('tensorbank_hold_work', { content: [] })).toBeNull();
    expect(bankCallKind('tensorbank_report_run', { content: [] })).toBeNull();
    expect(bankCallKind('tensorbank_submit_result', { content: [] })).toBeNull();
    expect(bankCallKind('search', { content: [] })).toBe('read');
    expect(bankCallKind('tensorbank_context', { content: [] })).toBe('read');
  });
});

describe('QC-h1-7: the 24-hour view says its day-counted figures are by day, and the map and sheets agree', () => {
  it('a helper run and a save from yesterday morning: in both the map and the agent sheet, which name the day they start', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await two();
    const db = h.sq.db;
    const yesterday = utcDay(h.sq.now() - DAY_MS);
    const at = `${yesterday}T00:30:00.000Z`;
    db.prepare("INSERT INTO helpers (id, name, key_hash, agents, created_at) VALUES ('hlp_q', 'PC', 'k', '[]', ?)").run(at);
    db.prepare("INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms) VALUES ('run_q', 'hlp_q', ?, 'codex', ?, 0)").run(a, at);
    db.prepare('INSERT INTO hall_bank_days (day, agent_id, reads, saves) VALUES (?, ?, 0, 1)').run(yesterday, a);
    const m = hallMap(h.sq, '24h');
    const s = agentSheet(h.sq, a, '24h');
    expect(m.counters_from).toBe(yesterday);
    expect(s.counters_from).toBe(yesterday);
    expect(m.helpers).toEqual([{ helper: 'helper:hlp_q', agent: a, runs: 1 }]);
    expect(s.helper.runs).toBe(1);
    expect(m.memory).toEqual([{ agent: a, reads: 0, saves: 1 }]);
    expect(s.memory).toEqual({ reads: 0, saves: 1 });
  });
});

describe('QC-h1-8: past 40 agents, traffic within a vendor stays on the map', () => {
  it('two of 41 OpenAI agents exchange four turns: a line from the group to itself, and its loop', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const ids: string[] = [];
    for (let i = 0; i <= MAX_NODES; i++) ids.push((await h.addAgent({ name: `Agent ${i}`, vendor: 'openai', reachability: ['pull'] })).id);
    const [a, b] = [ids[0]!, ids[1]!];
    const t0 = h.sq.now() - HOUR;
    for (let i = 0; i < 4; i++) hop({ from: i % 2 ? b : a, to: i % 2 ? a : b, thread: 'thr_g', at: t0 + i * MIN });
    h.sq.db.prepare('INSERT OR IGNORE INTO hall_dirty_days (day) VALUES (?)').run(utcDay(t0));
    while (recomputeDirty(h.sq.db, h.sq.now()) > 0);
    allLoops();
    const m = hallMap(h.sq, '7d');
    expect(m.grouped).toBe(true);
    expect(m.edges).toMatchObject([{ id: 'vendor:openai>vendor:openai', hops: 4 }]);
    expect(m.loops).toMatchObject([{ a: 'vendor:openai', b: 'vendor:openai', times: 1 }]);
  });
});

describe('QC-h1-9: an effect held again keeps each decision', () => {
  it('held, approved, held again, rejected: two decisions, each with its own wait', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await two();
    const db = h.sq.db;
    const t = h.sq.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_q', 'http', 'api', 'T', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(iso(t), iso(t));
    db.prepare("INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, status, created_at, updated_at) VALUES ('eff_q', 'con_q', ?, 'post', '{}', 'h', 'held', ?, ?)").run(a, iso(t), iso(t));
    db.prepare("UPDATE effects SET status = 'executing', decided_at = ?, updated_at = ? WHERE id = 'eff_q'").run(iso(t + 5 * MIN), iso(t + 5 * MIN));
    db.prepare("UPDATE effects SET status = 'held', decided_at = NULL, updated_at = ? WHERE id = 'eff_q'").run(iso(t + 6 * MIN));
    db.prepare("UPDATE effects SET status = 'rejected', decided_at = ?, updated_at = ? WHERE id = 'eff_q'").run(iso(t + 16 * MIN), iso(t + 16 * MIN));
    expect(db.prepare("SELECT wait_from_ms, decided_ms, decision FROM hall_owner_time WHERE message_id = 'eff_q' ORDER BY decided_ms").all()).toEqual([
      { wait_from_ms: t, decided_ms: t + 5 * MIN, decision: 'approved' },
      { wait_from_ms: t + 6 * MIN, decided_ms: t + 16 * MIN, decision: 'rejected' },
    ]);
  });
});

describe('QC-h1-10: one decision on a message to several counts its attention once', () => {
  it('a held message to two agents, seen and released 20 minutes later: 10 minutes of attention, one decision', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await two();
    const owner = h.sq.ownerId();
    const db = h.sq.db;
    const t = h.sq.now() - HOUR;
    const ins = db.prepare("INSERT INTO hall_owner_time (message_id, recipient_id, item, from_id, to_id, wait_from_ms, seen_ms, decided_ms, decision) VALUES ('msg_two', ?, 'held_message', ?, ?, ?, ?, ?, 'released')");
    ins.run(a, owner, a, t, t, t + 20 * MIN);
    ins.run(b, owner, b, t, t, t + 20 * MIN);
    const g = hallGlance(h.sq);
    expect(g.waited).toMatchObject({ items: 1, wait_total_ms: 20 * MIN, attention: { measured: 1, total_ms: 10 * MIN } });
  });
});

describe('QC-h1-12: helper lines survive an export and restore', () => {
  it('a helper run: the restored Square’s map still has the line (the helper unnamed)', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await two();
    const db = h.sq.db;
    const at = new Date(h.sq.now() - HOUR).toISOString();
    db.prepare("INSERT INTO helpers (id, name, key_hash, agents, created_at) VALUES ('hlp_r', 'PC', 'k', '[]', ?)").run(at);
    db.prepare("INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms) VALUES ('run_r', 'hlp_r', ?, 'codex', ?, 0)").run(a, at);
    expect(HALL_TABLES as readonly string[]).toContain('hall_helper_days');
    expect(hallMap(h.sq, '7d').helpers).toEqual([{ helper: 'helper:hlp_r', agent: a, runs: 1 }]);
    const made = await h.api('POST', '/api/v1/exports');
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-qc-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7996', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      restoreBundle(target, bytes);
      runHallIngest(target);
      const m = hallMap(target, '7d');
      expect(m.helpers).toEqual([{ helper: 'helper:hlp_r', agent: a, runs: 1 }]);
      expect(m.nodes.find((x) => x.id === 'helper:hlp_r')).toMatchObject({ kind: 'helper', name: 'A desktop helper' });
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('QC-h1-13, -16: the layout keeps only the map’s own boxes; the seen beacon answers alike', () => {
  it('a credential-shaped or unknown id is refused and not stored; a beacon’s answer never says whether an id waits', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await two();
    const token = 'ghp_' + 'A'.repeat(36);
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node: token, x: 1, y: 1 }] })).status).toBe(400);
    expect((await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node: 'prn_nobody', x: 1, y: 1 }] })).status).toBe(400);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_layout').get()).toEqual({ n: 0 });
    for (const node of [a, 'outside', 'bank', 'vendor:openai']) expect([node, (await h.api('PUT', '/api/v1/hall/layout', { positions: [{ node, x: 1, y: 1 }] })).status]).toEqual([node, 200]);
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const held = (await h.tool(f, 'square_ask', { to: ['Codex'], text: 'Waiting for the owner?' })).message_id as string;
    const waiting = await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'held_message', id: held }] });
    const unknown = await h.api('POST', '/api/v1/hall/seen', { items: [{ kind: 'held_message', id: 'msg_nothing' }] });
    expect([waiting.status, waiting.body]).toEqual([unknown.status, unknown.body]);
    expect(P(a)).toBeTruthy();
  });
});
