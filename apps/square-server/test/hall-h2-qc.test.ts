import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal, NO_SESSION } from '../src/principals.js';
import { DAY_CHUNK, DAY_MS, ingestBehind, recomputeDirty, utcDay } from '../src/hall/ingest.js';
import { countBankCall, queuedBankCounts } from '../src/hall/see/counters.js';
import { foldLoops, LOOP_LIMITS } from '../src/hall/see/loops.js';
import { emptyInput, RULES, type HealthAgent } from '../src/hall/health/detectors.js';
import { applyFindings, listFindings, runDetectors } from '../src/hall/health/findings.js';
import { gather, GATHER_SQL, SMALL_TABLES } from '../src/hall/health/gather.js';
import { DEFAULT_THRESHOLDS } from '../src/hall/health/thresholds.js';
import { buildWeekly, runWeekly, weekDue, weekSpan, zonedMs } from '../src/hall/health/weekly.js';
import { ownerZone } from '../src/hall/budget.js';
import { freePort, harness, type Harness } from './helpers.js';

// TensorHall QC round h2: a test per server finding, each failing if its finding comes back. The web app's
// (QC-h2-10, -11 and the Overview half of -13) are e2e.

let h: Harness;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await h?.close();
});

const MIN = 60_000;
const HOUR = 3_600_000;
const t = DEFAULT_THRESHOLDS;
const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
let n = 0;
function hop(x: { from: string; to: string; thread: string; at: number; outcome?: string; kind?: string }) {
  h.sq.db
    .prepare(`INSERT INTO hall_hops (message_id, recipient_id, thread_id, from_id, kind, binding, hop, mode, size_bytes, created_ms, outcome, approx, updated_ms) VALUES (?, ?, ?, ?, ?, 'mcp', 1, 'pass_through', 10, ?, ?, 0, ?)`)
    .run(`msg_r${String(++n).padStart(9, '0')}`, x.to, x.thread, x.from, x.kind ?? 'ask', x.at, x.outcome ?? 'delivered', h.sq.now());
}
async function agents(k = 2) {
  const out: string[] = [];
  for (let i = 0; i < k; i++) out.push((await h.addAgent({ name: `Agent ${i}`, vendor: 'openai', reachability: ['pull'] })).id);
  return out;
}
const DENY_EXT = { effect: 'deny', action: 'tag:external', target: '*' } as const;
const has = (id: string, r: { effect: string; action: string; target: string }) => P(id).rules.some((x) => x.effect === r.effect && x.action === r.action && x.target === r.target);
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));

describe('QC-h2-1, -2, -3: anti-jobs: restrictions take effect even when history can’t be written; atomic; never defeat each other', () => {
  it('QC-h2-1: history behind custody: the deny still applies (logged after)', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a] = await agents(1);
    h.clock.advance(120_000); // history unshipped past custody's bound: a widening would be refused now
    const r = await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a, words: 'Never shares anything outside.', enforce: { kind: 'tag', tag: 'external' } });
    expect(r.status).toBe(200);
    expect(has(a!, DENY_EXT)).toBe(true);
  });

  it('QC-h2-2: one agent that can’t take another rule: nothing changes anywhere', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    const full = Array.from({ length: 200 }, (_, i) => ({ effect: 'allow' as const, action: 'roster.read' as const, target: `vendor:v${i}` as const }));
    h.sq.patchAgent(owner(), b!, { rules: full }, { proof: NO_SESSION('fixture') });
    const r = await h.api('POST', '/api/v1/hall/anti-jobs', { agent: null, words: 'Never shares anything outside.', enforce: { kind: 'tag', tag: 'external' } });
    expect(r.status).toBe(400);
    expect(has(a!, DENY_EXT)).toBe(false);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_anti_jobs').get()).toEqual({ n: 0 });
  });

  it('QC-h2-3: two anti-jobs needing one deny; the owner’s own identical rule; a rule the owner changed since', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c] = await agents(3);
    const add = async (agent: string, words: string) => (await h.api('POST', '/api/v1/hall/anti-jobs', { agent, words, enforce: { kind: 'tag', tag: 'external' } })).body.anti_job as { id: string };
    const del = async (id: string) => (await h.api('DELETE', `/api/v1/hall/anti-jobs/${id}`)).body;
    // Two needing the same deny on one agent: removing the first leaves it (the second still needs it).
    const j1 = await add(a!, 'Never shares outside.');
    const j2 = await add(a!, 'Never posts outside.');
    fresh();
    expect(await del(j1.id)).toMatchObject({ rules_taken_back: 0, still_needed: 1 });
    expect(has(a!, DENY_EXT)).toBe(true);
    expect(await del(j2.id)).toMatchObject({ rules_taken_back: 1, still_needed: 0 });
    expect(has(a!, DENY_EXT)).toBe(false);
    // The owner's own deny, there before: an anti-job needing it never takes it away.
    h.sq.patchAgent(owner(), b!, { rules: [...P(b!).rules, DENY_EXT] }, { proof: NO_SESSION('fixture') });
    const j3 = await add(b!, 'Never shares outside.');
    fresh();
    // (Reported as left alone: it stays, and the answer says so.)
    expect(await del(j3.id)).toMatchObject({ rules_taken_back: 0, left_alone: 1 });
    expect(has(b!, DENY_EXT)).toBe(true);
    // The owner changed the agent since (removed the deny and put it back): the Hall leaves it, and says so.
    const j4 = await add(c!, 'Never shares outside.');
    const rules = P(c!).rules;
    h.clock.advance(1000);
    await h.worker.maintain();
    h.sq.patchAgent(owner(), c!, { rules: rules.filter((r) => r.action !== 'tag:external') }, { proof: NO_SESSION('fixture') });
    h.clock.advance(1000);
    await h.worker.maintain();
    h.sq.patchAgent(owner(), c!, { rules: [...P(c!).rules, DENY_EXT] }, { proof: NO_SESSION('fixture') });
    fresh();
    expect(await del(j4.id)).toMatchObject({ rules_taken_back: 0, left_alone: 1 });
    expect(has(c!, DENY_EXT)).toBe(true);
  });
});

// ---- QC-h2-4: TensorBank reads, through the real gateway --------------------------------------------------------------

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));
async function startBank(key: Buffer) {
  const { loadConfig: bankConfig } = await bankModule('config.ts');
  const { openDb: bankDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  mode.setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
  const config = bankConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = bankDb(config.dbFile);
  const deps = { config, db, oauth: new OAuthService(db, config) };
  const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  return {
    adminUrl: `http://127.0.0.1:${admin}/`,
    mcpUrl: `http://127.0.0.1:${pub}/mcp`,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('QC-h2-4: "Anything in TensorBank" refuses reads too', () => {
  it('search works, then the anti-job: search and saves refused through the gateway', async () => {
    const key = randomBytes(32);
    const bank = await startBank(key);
    closers.push(() => bank.close());
    h = await harness({
      env: { TS_HALL: 'on', TS_BANK_ADMIN_URL: bank.adminUrl, TS_BANK_MCP_URL: bank.mcpUrl },
      beforeOpen: (dir) => {
        fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
      },
    });
    const a = await h.addAgent({ name: 'Fenna', vendor: 'xai', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    const before = await h.tool(c, 'search', { query: 'launch notes' });
    expect(before.error).toBeUndefined();
    expect((await h.api('POST', '/api/v1/hall/anti-jobs', { agent: a.id, words: 'Never touches my memory.', enforce: { kind: 'tag', tag: 'bank' } })).status).toBe(200);
    const read = await h.tool(c, 'search', { query: 'launch notes' });
    expect(read.error).toBe('FORBIDDEN');
    const save = await h.tool(c, 'tensorbank_save_memory', { title: 'Plan', content_md: 'First version of the plan.' });
    expect(save.error).toBe('FORBIDDEN');
  });
});

describe('QC-h2-5: the detectors’ snapshot reads by index, bounded', () => {
  it('every query’s plan: no table scanned whole but the roster-sized ones; and a big history doesn’t slow it', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const db = h.sq.db;
    // (A view's own rows, read back from its co-routine, are no table: its slots' reads are checked line by line.)
    const small = new Set<string>([...SMALL_TABLES, 'CONSTANT', 'hall_edge_days', 'hall_edge_hist', 'hall_loops']);
    for (const [name, sql] of Object.entries(GATHER_SQL)) {
      const args = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 0);
      const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail);
      for (const line of plan) {
        const m = /^SCAN (\w+)/.exec(line);
        if (!m) continue;
        const ok = small.has(m[1]!) || /USING (COVERING )?INDEX/.test(line);
        expect(ok, `${name}: ${line}`).toBe(true);
      }
    }
    // 50,000 old work results and 2,000 loops: gather stays quick.
    const [a, b] = await agents(2);
    const iso = (ms: number) => new Date(ms).toISOString();
    db.prepare("INSERT INTO work_items (id, title, goal, criteria, criteria_rev, created_by, assignee_id, reviewer_id, state, rev, created_at, updated_at) VALUES ('wrk_q', 't', 'g', 'c', 1, ?, ?, ?, 'working', 1, ?, ?)").run(h.sq.ownerId(), a, b, iso(0), iso(0));
    const res = db.prepare("INSERT INTO work_results (id, work_id, seq, author_id, criteria_rev, artifacts, summary, limitations, digest, created_at) VALUES (?, 'wrk_q', ?, ?, 1, '[]', 's', 'l', 'd', ?)");
    const loop = db.prepare("INSERT INTO hall_loops (thread_id, a_id, b_id, start_ms, end_ms, turns, rounds, ended, approx) VALUES (?, ?, ?, ?, ?, 4, 2, 'open', 0)");
    db.transaction(() => {
      for (let i = 0; i < 50_000; i++) res.run(`res_${i}`, i + 1, i % 2 ? a : b, iso(Date.parse('2025-01-01') + i * 1000));
      for (let i = 0; i < 2000; i++) loop.run(`thr_${i}`, a! < b! ? a : b, a! < b! ? b : a, h.sq.now() - HOUR - i * 1000, h.sq.now() - i * 1000);
    })();
    const t0 = performance.now();
    gather(h.sq);
    expect(performance.now() - t0).toBeLessThan(2000);
  }, 120_000);
});

describe('QC-h2-6, -7, -8: the ingest’s write-lock sections are bounded; busy rebuilds still publish; health waits for them', () => {
  it('QC-h2-6: a busy day is rebuilt a chunk at a time, published when whole; loop pruning uses its index', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    const db = h.sq.db;
    const day0 = Date.parse(`${utcDay(h.sq.now() - DAY_MS)}T01:00:00Z`);
    db.transaction(() => {
      for (let i = 0; i < 5000; i++) hop({ from: a!, to: b!, thread: `thr_d${i % 50}`, at: day0 + i });
    })();
    db.prepare('INSERT OR IGNORE INTO hall_dirty_days (day) VALUES (?)').run(utcDay(day0));
    const published = () => (db.prepare('SELECT COALESCE(SUM(hops), 0) AS n FROM hall_edge_days WHERE day = ?').get(utcDay(day0)) as { n: number }).n;
    expect(recomputeDirty(db, h.sq.now(), 14, 0)).toBe(1); // one transaction, one chunk of DAY_CHUNK hops
    expect(published()).toBe(0); // not published until whole
    expect(db.prepare('SELECT COUNT(*) AS n FROM hall_day_build').get()).toEqual({ n: 1 });
    while (recomputeDirty(db, h.sq.now(), 14, 0) > 0);
    expect(published()).toBe(5000);
    expect(DAY_CHUNK).toBeLessThanOrEqual(2000);
    const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT thread_id FROM hall_loops WHERE end_ms < ? LIMIT 2000').all(0) as { detail: string }[]).map((r) => r.detail).join(' ');
    expect(plan).toMatch(/hall_loops_end/);
  }, 60_000);

  it('QC-h2-7: a conversation that keeps changing is still published; its old loops stay until then', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    const db = h.sq.db;
    const t0 = h.sq.now() - DAY_MS;
    for (let i = 0; i < 4; i++) hop({ from: i % 2 ? b! : a!, to: i % 2 ? a! : b!, thread: 'thr_busy', at: t0 + i * MIN });
    while (foldLoops(db, h.sq.now()) > 0);
    const loops = () => db.prepare("SELECT turns FROM hall_loops WHERE thread_id = 'thr_busy'").all();
    expect(loops()).toEqual([{ turns: 4 }]);
    db.transaction(() => {
      for (let i = 0; i < LOOP_LIMITS.chunk * 2; i++) hop({ from: i % 2 ? b! : a!, to: i % 2 ? a! : b!, thread: 'thr_busy', at: t0 + HOUR + i });
    })();
    // Each pass, another hop lands: the rebuild carries on (no restart), and the old loops show meanwhile.
    for (let pass = 0; pass < 4; pass++) {
      foldLoops(db, h.sq.now(), 0);
      if (pass === 0) expect(loops()).toEqual([{ turns: 4 }]);
      hop({ from: a!, to: b!, thread: 'thr_busy', at: t0 + 2 * HOUR + pass });
    }
    expect((loops() as { turns: number }[])[0]!.turns).toBeGreaterThan(4);
  }, 60_000);

  it('QC-h2-8: pending loop rebuilds hold back findings and the weekly check', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    hop({ from: a!, to: b!, thread: 'thr_p', at: h.sq.now() - MIN });
    // The ingest's other parts are done; only the loops aren't.
    h.sq.db.prepare('DELETE FROM hall_dirty_days').run();
    h.sq.db.prepare("UPDATE settings SET v = (SELECT MAX(rowid) FROM messages) WHERE k = 'hall_msg_cursor'").run();
    expect(ingestBehind(h.sq.db)).toBe(true);
    expect(runDetectors(h.sq).ran).toBe(false);
    expect(runWeekly(h.sq)).toBeNull();
  });
});

describe('QC-h2-9: busy Bank counts retry in their own process', () => {
  it('locked when counted, freed later: the count lands with no further call', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a] = await agents(1);
    const other = new Database(h.sq.db.name);
    other.prepare('BEGIN IMMEDIATE').run();
    countBankCall(h.sq, a!, 'read');
    await new Promise((r) => setTimeout(r, 300));
    expect(queuedBankCounts()).toBe(1);
    other.prepare('COMMIT').run();
    other.close();
    await new Promise((r) => setTimeout(r, 2500));
    expect(queuedBankCounts()).toBe(0);
    expect(h.sq.db.prepare('SELECT reads FROM hall_bank_days WHERE agent_id = ?').get(a)).toEqual({ reads: 1 });
  }, 20_000);
});

describe('QC-h2-12, -13: the weekly check covers its named week; non-message activity has a week too', () => {
  it('zoned Sunday 18:00, DST included; Monday’s traffic isn’t in the week to Sunday', async () => {
    expect(zonedMs('2026-11-01', 18, 'America/New_York')).toBe(Date.parse('2026-11-01T23:00:00Z'));
    expect(zonedMs('2026-03-08', 18, 'America/New_York')).toBe(Date.parse('2026-03-08T22:00:00Z'));
    expect(weekSpan('2026-11-08', 'America/New_York')).toEqual({ from: Date.parse('2026-11-01T23:00:00Z'), to: Date.parse('2026-11-08T23:00:00Z') });
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    const week = '2026-11-15';
    hop({ from: a!, to: b!, thread: 'thr_w1', at: Date.parse('2026-11-15T17:00:00Z') });
    hop({ from: a!, to: b!, thread: 'thr_w2', at: Date.parse('2026-11-16T10:00:00Z') });
    expect(buildWeekly(h.sq, week).this_week.hops).toBe(1);
  });

  it('a Square with findings but no messages gets its report', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    // Opened inside the week reported (a4-12: activity only after it brings no report for it).
    const { from } = weekSpan(weekDue(h.sq.now(), ownerZone(h.sq.db)), ownerZone(h.sq.db));
    applyFindings(h.sq.db, from + 3_600_000, [{ detector: 'unproven', severity: 'watch', subject_kind: 'agent', subject_id: 'prn_x', evidence: { agent: 'prn_x' } }]);
    expect(runWeekly(h.sq)).toMatch(/^hrp_/);
  });
});

const agentIn = (id: string, more: Partial<HealthAgent> = {}): HealthAgent => ({ id, name: id, kind: 'agent', vendor: 'google', status: 'active', reachability: ['pull'], rules: [], created_ms: 0, last_seen_ms: 0, qualified: true, ...more });

describe('QC-h2-14, -16, -17, -18, -20: the detectors judge what the Square actually does', () => {
  it('QC-h2-14: a connection with an unheld write is irreversible; held, or Google off, isn’t', () => {
    const base = { ...emptyInput(Date.now()), agents: [agentIn('a')], googleOn: true };
    const conn = (cap: string) => [{ id: 'cnx_1', provider: 'google', agents: ['a'], capabilities: { drive_write: cap } }];
    expect(RULES.irreversible({ ...base, connections: conn('on') }, t)).toMatchObject([{ evidence: { connections: ['cnx_1'] } }]);
    expect(RULES.irreversible({ ...base, connections: conn('held') }, t)).toEqual([]);
    expect(RULES.irreversible({ ...base, googleOn: false, connections: conn('on') }, t)).toEqual([]);
    expect(RULES.irreversible({ ...base, agents: [agentIn('a', { rules: [{ effect: 'deny', action: 'connection.write', target: '*' }] })], connections: conn('on') }, t)).toEqual([]);
  });

  it('QC-h2-16: twenty runs nobody read are not ready to graduate', () => {
    const now = Date.now();
    const runs = Array.from({ length: 20 }, (_, i) => ({ at_ms: now - i * DAY_MS, sent: true, read: false, acted: false }));
    const x = { ...emptyInput(now), schedules: [{ id: 'sch_1', name: 'D', agent: 'a', enabled: true, per_day: 1, max_day_runs: 1, updated_ms: now - 60 * DAY_MS, runs }] };
    expect(RULES.ready_to_graduate(x, t)).toEqual([]);
  });

  it('QC-h2-20: the owner’s own open questions are no fan-out finding', () => {
    expect(RULES.fan_out({ ...emptyInput(Date.now(), 'prn_owner'), agents: [agentIn('a')], openAsks: { prn_owner: 9 } }, t)).toEqual([]);
    expect(RULES.fan_out({ ...emptyInput(Date.now(), 'prn_owner'), agents: [agentIn('a')], openAsks: { a: 9 } }, t)).toHaveLength(1);
  });

  it('QC-h2-15, -17, -18: gather: a run followed by a work result acted; the quiet window follows its limit; wake tries keep their times', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a] = await agents(1);
    const db = h.sq.db;
    const now = h.sq.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const sch = (await h.api('POST', '/api/v1/schedules', { agent_id: a, name: 'Digest', prompt: 'p', rule: { type: 'daily', at: '07:30' } })).body as { id?: string; schedule?: { id: string } };
    const sid = sch.schedule?.id ?? sch.id!;
    db.prepare("INSERT INTO notices (id, principal_id, kind, subject, text, created_at, read_at) VALUES ('ntc_1', ?, 'schedule', 's', 't', ?, ?)").run(a, iso(now - 2 * HOUR), iso(now - 2 * HOUR));
    db.prepare("INSERT INTO schedule_runs (id, schedule_id, due_ms, at, state, notice_id) VALUES ('srn_1', ?, ?, ?, 'sent', 'ntc_1')").run(sid, now - 2 * HOUR, iso(now - 2 * HOUR));
    db.prepare("INSERT INTO work_items (id, title, goal, criteria, criteria_rev, created_by, assignee_id, state, rev, created_at, updated_at) VALUES ('wrk_s', 't', 'g', 'c', 1, ?, ?, 'working', 1, ?, ?)").run(h.sq.ownerId(), a, iso(now), iso(now));
    db.prepare("INSERT INTO work_results (id, work_id, seq, author_id, criteria_rev, artifacts, summary, limitations, digest, created_at) VALUES ('res_s', 'wrk_s', 1, ?, 1, '[]', 's', 'l', 'd', ?)").run(a, iso(now - HOUR));
    // Traffic 20 days ago: inside a 30-day quiet window, outside a 7-day one.
    db.prepare("INSERT INTO hall_edge_days (day, from_id, to_id, kind, hops, answered, returned, read, delivered, waiting, failed, rejected, expired, declined, canceled, held, approx, bytes) VALUES (?, ?, ?, 'ask', 3, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0)").run(utcDay(now - 20 * DAY_MS), a, h.sq.ownerId());
    // Wake tries: two failures, an hour's pause, four more.
    const tryIns = db.prepare('INSERT INTO hall_wake_tries (agent_id, at_ms, ok) VALUES (?, ?, 0)');
    for (const at of [now - 2 * HOUR, now - 2 * HOUR + MIN, now - HOUR, now - HOUR + MIN, now - HOUR + 2 * MIN, now - HOUR + 3 * MIN]) tryIns.run(a, at);
    const x30 = gather(h.sq, { ...t, quietDays: 30 });
    expect(x30.schedules.find((s) => s.id === sid)!.runs[0]).toMatchObject({ read: true, acted: true });
    expect(x30.trafficRecent[a!]).toBe(3);
    expect(gather(h.sq, { ...t, quietDays: 7 }).trafficRecent[a!]).toBeUndefined();
    expect(x30.wakeFails.map((w) => w.at_ms)).toEqual([now - 2 * HOUR, now - 2 * HOUR + MIN, now - HOUR, now - HOUR + MIN, now - HOUR + 2 * MIN, now - HOUR + 3 * MIN]);
    expect(RULES.retry_storm(x30, t)).toEqual([]); // at most 4 in any 10 minutes
  });
});

describe('QC-h2-19: lists page with cursors that follow their whole order', () => {
  it('findings, a page at a time, with nothing skipped or repeated', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const found = Array.from({ length: 7 }, (_, i) => ({ detector: (['unproven', 'rework', 'quiet'] as const)[i % 3]!, severity: (['watch', 'watch', 'info'] as const)[i % 3]!, subject_kind: 'agent' as const, subject_id: `prn_${i}`, evidence: { agent: `prn_${i}` } }));
    applyFindings(h.sq.db, h.sq.now(), found);
    const all = listFindings(h.sq, { limit: 100 }).findings.map((f) => f.id);
    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const r = await h.api('GET', `/api/v1/hall/findings?limit=2${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      expect(r.status).toBe(200);
      seen.push(...(r.body.findings as { id: string }[]).map((f) => f.id));
      before = (r.body.next as string | null) ?? undefined;
      if (!before) break;
    }
    expect(seen).toEqual(all);
  });
});
