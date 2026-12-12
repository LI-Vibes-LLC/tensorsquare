import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { addAntiJob } from '../src/hall/health/antijobs.js';
import { inOpenBench, openBenchOf } from '../src/hall/bench/sendcheck.js';
import { ingestBehind, runHallIngest } from '../src/hall/ingest.js';
import type { Square } from '../src/square.js';
import { createAgent, getPrincipal, type Principal, NO_SESSION } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// TensorHall broad QC round 3 (data, export, restore and recovery): each finding's test fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const MIN = 60_000;
const count = (db: Square['db'], sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
const settle = (sq: Square) => {
  for (let i = 0; i < 20 && (i === 0 || ingestBehind(sq.db)); i++) runHallIngest(sq);
};

type Tables = Record<string, Record<string, unknown>[]>;
/** This Square's export, as bytes; rewritten (its manifest's hash made again) into an older version's shape if asked. */
async function exportBytes(rewrite?: (t: Tables) => void): Promise<Buffer> {
  const made = await h.api('POST', '/api/v1/exports');
  const id = (made.body.manifest as { id: string }).id;
  const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
  if (!rewrite) return bytes;
  const b = JSON.parse(gunzipSync(bytes).toString('utf8')) as { manifest: { sha256: string }; tables: Tables } & Record<string, unknown>;
  rewrite(b.tables);
  const { manifest, ...body } = b;
  manifest.sha256 = createHash('sha256').update(Buffer.from(JSON.stringify(body))).digest('hex');
  return gzipSync(Buffer.from(JSON.stringify(b)));
}
/** Restores into a fresh Square (the Hall on) and runs `check` on it. */
async function restored(bytes: Buffer, check: (target: Square) => void): Promise<void> {
  const { openSquare, closeSquare } = await import('../src/boot.js');
  const { loadConfig } = await import('../src/config.js');
  const { restoreBundle } = await import('../src/backup/restore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-b3-'));
  const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7995', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
  try {
    restoreBundle(target, bytes);
    check(target);
  } finally {
    closeSquare(target);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
async function pair() {
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] });
  return { a, b };
}
/** A question a asks b, read and answered: finished traffic. */
async function answered(a: { id: string }, b: { id: string }): Promise<string> {
  const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'A finished question' });
  await later(MIN);
  h.sq.inbox(P(b.id), { claim: true });
  await later(MIN);
  h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Done' });
  return q.message_id;
}

describe('QC-b3-1: a restore of a pre-Hall export counts its finished traffic as history', () => {
  it('a read and answered question restores as rebuilt history, never as waiting', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    const mid = await answered(a, b);
    // The export as a Square from before the Hall (schema 55) made it: no Hall table, no Hall setting.
    const bytes = await exportBytes((t) => {
      for (const k of Object.keys(t)) if (k.startsWith('hall_')) delete t[k];
      t.settings = (t.settings ?? []).filter((r) => !String(r.k).startsWith('hall_'));
    });
    await restored(bytes, (target) => {
      settle(target);
      const hop = target.db.prepare('SELECT outcome, approx FROM hall_hops WHERE message_id = ? AND recipient_id = ?').get(mid, b.id) as { outcome: string; approx: number };
      expect(hop.approx).toBe(1);
      expect(hop.outcome).not.toBe('waiting');
      expect(target.db.prepare("SELECT v FROM settings WHERE k = 'hall_since_message'").get()).toEqual({ v: (target.db.prepare('SELECT id FROM messages ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id });
    });
  });

  it('a Hall-era export keeps its own marker: traffic it recorded as it happened stays exact', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    const mid = await answered(a, b);
    settle(h.sq);
    await restored(await exportBytes(), (target) => {
      settle(target);
      expect((target.db.prepare('SELECT approx FROM hall_hops WHERE message_id = ? AND recipient_id = ?').get(mid, b.id) as { approx: number }).approx).toBe(0);
    });
  });
});

describe('QC-b3-2: a restore of a pre-slot export keeps its rollups', () => {
  it('day totals, histograms and loops from before migration 64 are kept, even with their hops long gone', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    await answered(a, b);
    settle(h.sq);
    const OLD = '2025-06-01'; // a day kept only as totals: its hops are past the 400 days kept
    const old = (rows: unknown[]) => (rows as Record<string, unknown>[]).map((r) => ({ ...r, day: OLD }));
    const today = h.sq.db.prepare('SELECT * FROM hall_edge_days ORDER BY day, from_id, to_id, kind').all();
    const todayHist = h.sq.db.prepare('SELECT * FROM hall_edge_hist ORDER BY day, from_id, to_id, kind, measure, bucket').all();
    expect(today.length).toBeGreaterThan(0);
    expect(todayHist.length).toBeGreaterThan(0);
    const loop = { thread_id: 'thr_legacyloop', a_id: a.id, b_id: b.id, start_ms: h.sq.now() - 60 * MIN, end_ms: h.sq.now() - 50 * MIN, turns: 6, rounds: 3, ended: 'answered' };
    // As a Square on migration 63 exported it: one table each, no slots, no pointers; and that old day besides.
    const bytes = await exportBytes((t) => {
      t.hall_edge_days = [...old(today), ...today] as Record<string, unknown>[];
      t.hall_edge_hist = [...old(todayHist), ...todayHist] as Record<string, unknown>[];
      t.hall_loops = [...(h.sq.db.prepare('SELECT * FROM hall_loops').all() as Record<string, unknown>[]), loop];
      for (const k of ['hall_edge_days_a', 'hall_edge_days_b', 'hall_edge_hist_a', 'hall_edge_hist_b', 'hall_day_live', 'hall_loops_a', 'hall_loops_b', 'hall_loop_live']) delete t[k];
    });
    await restored(bytes, (target) => {
      settle(target);
      expect(target.db.prepare('SELECT * FROM hall_edge_days WHERE day = ? ORDER BY from_id, to_id, kind').all(OLD)).toEqual(old(today));
      expect(target.db.prepare('SELECT * FROM hall_edge_hist WHERE day = ? ORDER BY from_id, to_id, kind, measure, bucket').all(OLD)).toEqual(old(todayHist));
      // Today's totals are recomputed from their hops, with one change every restore makes (A3, QC-a2-rc2-50): what was
      // still waiting to be delivered comes back held for the owner, so today's held count may grow; the rest is as it was.
      const unheld = (rows: unknown[]) => (rows as Record<string, unknown>[]).map(({ held: _held, ...r }) => r);
      expect(unheld(target.db.prepare('SELECT * FROM hall_edge_days WHERE day != ? ORDER BY day, from_id, to_id, kind').all(OLD))).toEqual(unheld(today));
      expect(target.db.prepare("SELECT turns, rounds, ended FROM hall_loops WHERE thread_id = 'thr_legacyloop'").get()).toEqual({ turns: 6, rounds: 3, ended: 'answered' });
    });
  });
});

describe('QC-b3-3: an effect held again keeps both decisions across an export and restore', () => {
  async function reheld() {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await pair();
    const db = h.sq.db;
    const t = h.sq.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_q', 'http', 'api', 'T', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(iso(t), iso(t));
    db.prepare("INSERT INTO effects (id, connection_id, actor_id, op, args, args_hash, status, created_at, updated_at) VALUES ('eff_q', 'con_q', ?, 'post', '{}', 'h', 'held', ?, ?)").run(a.id, iso(t), iso(t));
    // Approved, its run failed, held again: a new wait.
    db.prepare("UPDATE effects SET status = 'executing', decided_at = ?, updated_at = ? WHERE id = 'eff_q'").run(iso(t + 5 * MIN), iso(t + 5 * MIN));
    db.prepare("UPDATE effects SET status = 'held', decided_at = NULL, updated_at = ? WHERE id = 'eff_q'").run(iso(t + 6 * MIN));
    expect(count(db, "SELECT COUNT(*) AS n FROM hall_owner_time WHERE message_id = 'eff_q'")).toBe(1);
  }
  // (The restore's withdrawal is stamped with the restored Square's own clock: the two are compared as a set.)
  const decisions = (target: Square) => (target.db.prepare("SELECT decision FROM hall_owner_time WHERE message_id = 'eff_q' ORDER BY decision").all() as { decision: string }[]).map((r) => r.decision);

  it('the restore’s withdrawal of the held effect is its own decision, after the approval', async () => {
    await reheld();
    await restored(await exportBytes(), (target) => {
      expect(target.db.prepare("SELECT status FROM effects WHERE id = 'eff_q'").get()).toEqual({ status: 'canceled' });
      expect(decisions(target)).toEqual(['approved', 'withdrawn']);
    });
  });

  it('an export from before hall_effect_held went with it is told by its earlier decision', async () => {
    await reheld();
    await restored(
      await exportBytes((t) => {
        delete t.hall_effect_held;
      }),
      (target) => expect(decisions(target)).toEqual(['approved', 'withdrawn']),
    );
  });
});

describe('QC-b3-4: a new agent takes every standing deny, or isn’t added', () => {
  it('at most 200 enforced anti-jobs for all agents: the 201st is refused in plain words, and a new agent takes them all', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    for (let i = 0; i < 199; i++) addAntiJob(h.sq, owner(), { agent: null, words: `Never writes (${i}).`, enforce: { kind: 'tag', tag: 'write' } });
    addAntiJob(h.sq, owner(), { agent: null, words: 'Never uses TensorBank.', enforce: { kind: 'tag', tag: 'bank' } });
    expect(() => addAntiJob(h.sq, owner(), { agent: null, words: 'Never shares.', enforce: { kind: 'tag', tag: 'share' } })).toThrow(/already have 200 enforced anti-jobs for all agents/);
    // One for one agent, or advice only, is still fine.
    expect(() => addAntiJob(h.sq, owner(), { agent: null, words: 'Be kind.' })).not.toThrow();
    const id = (await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] })).id;
    const denies = P(id).rules.filter((r) => r.effect === 'deny').map((r) => r.action);
    expect(denies).toEqual(expect.arrayContaining(['tag:write', 'tag:bank']));
    expect(count(h.sq.db, 'SELECT COUNT(*) AS n FROM hall_rule_needs WHERE agent_id = ?', id)).toBe(200);
  });

  it('more in force than that (a restore, an older version), or one unreadable: the agent isn’t added, saying why', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const ins = h.sq.db.prepare("INSERT INTO hall_anti_jobs (id, agent_id, words, enforce, rules_added, created_ms) VALUES (?, NULL, ?, ?, '[]', ?)");
    for (let i = 0; i < 200; i++) ins.run(`haj_${String(i).padStart(26, '0')}`, `Never writes (${i}).`, JSON.stringify({ kind: 'tag', tag: 'write' }), i);
    // The 201st, the newest: more than any agent can hold (the old code took them all, or silently cut past 500).
    ins.run(`haj_${'z'.repeat(26)}`, 'Never uses TensorBank.', JSON.stringify({ kind: 'tag', tag: 'bank' }), 10_000);
    const add = () => createAgent(h.sq.db, h.sq.sealer, { name: 'Late', vendor: 'xai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture') });
    expect(add).toThrow(/More than 200 enforced anti-jobs for all agents are in force/);
    expect(count(h.sq.db, "SELECT COUNT(*) AS n FROM principals WHERE name = 'Late'")).toBe(0);
    h.sq.db.prepare("DELETE FROM hall_anti_jobs WHERE words LIKE 'Never writes (1%'").run();
    // An unreadable one (a restore of something this version can't apply): refused, naming it, never skipped.
    ins.run(`haj_${'y'.repeat(26)}`, 'Never does the odd thing.', JSON.stringify({ kind: 'tag', tag: 'no-such-tag' }), 20_000);
    expect(add).toThrow(/“Never does the odd thing\.” for all agents can’t be read/);
    expect(count(h.sq.db, "SELECT COUNT(*) AS n FROM principals WHERE name = 'Late'")).toBe(0);
    h.sq.db.prepare(`DELETE FROM hall_anti_jobs WHERE id = 'haj_${'y'.repeat(26)}'`).run();
    const id = add().principal.id;
    expect(P(id).rules.some((r) => r.effect === 'deny' && r.action === 'tag:bank')).toBe(true);
  });
});

describe('QC-b3-5: containment is found from the live bench threads, never an agent’s history', () => {
  it('with 10,000 closed bench threads behind an agent: the same answers, and plans that start from the open and containing threads', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await pair();
    const db = h.sq.db;
    const now = h.sq.now();
    const thr = db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms, contain_until_ms) VALUES (?, 'run', ?, ?, 15, ?, ?)");
    const mem = db.prepare('INSERT INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)');
    db.transaction(() => {
      for (let i = 0; i < 10_000; i++) {
        thr.run(`thr_old${i}`, `hrn_old${i}`, 0, now - 10 * MIN, now - 5 * MIN);
        mem.run(`thr_old${i}`, a.id);
      }
    })();
    db.exec('ANALYZE');
    expect(openBenchOf(db, a.id)).toBeNull();
    expect(inOpenBench(db, a.id, now)).toBeNull();
    thr.run('thr_contained', 'hrn_c', 0, now - MIN, now + 10 * MIN);
    mem.run('thr_contained', a.id);
    expect(openBenchOf(db, a.id)).toBeNull();
    expect(inOpenBench(db, a.id, now)).toBe('thr_contained');
    thr.run('thr_open', 'hrn_o', 1, now + MIN, null);
    mem.run('thr_open', a.id);
    expect(openBenchOf(db, a.id)).toBe('thr_open');
    // What each lookup reads: the live threads by their own index, then the membership by its whole primary key.
    const plans: string[][] = [];
    const prep = db.prepare.bind(db);
    (db as { prepare: unknown }).prepare = (sql: string) => {
      if (/hall_bench_members/.test(sql)) plans.push((prep(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 0)) as { detail: string }[]).map((r) => r.detail));
      return prep(sql);
    };
    try {
      openBenchOf(db, 'prn_none');
      inOpenBench(db, 'prn_none', now);
    } finally {
      (db as { prepare: unknown }).prepare = prep;
    }
    expect(plans).toHaveLength(3);
    for (const p of plans) {
      expect(p[0]).toMatch(/^SEARCH t USING (COVERING )?INDEX hall_bench_threads_(open|contain) \((open=\?|contain_until_ms>\?)\)$/);
      // A probe by both columns (the primary key, or the agent index with the thread too): one row, never a walk.
      expect(p[1]).toMatch(/^SEARCH m USING (PRIMARY KEY \(thread_id=\? AND principal_id=\?\)|COVERING INDEX hall_bench_members_principal \(principal_id=\? AND thread_id=\?\))$/);
      expect(p.join(' ')).not.toMatch(/hall_bench_members_principal \(principal_id=\?\)/);
    }
  });
});
