import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isSquareError, newId } from '@tensorsquare/contracts';
import { taskForAsker, taskForRecipient } from '../src/a2a/tasks.js';
import { backupAndPrune, backupsDir, createBackup, listBackups } from '../src/backup/backups.js';
import { holdVendor } from '../src/hall/budget.js';
import { failureList } from '../src/hall/bench/grades.js';
import { progressJudgings, setJudge } from '../src/hall/bench/judge.js';
import { runBenchPass, START } from '../src/hall/bench/runs.js';
import { runList } from '../src/hall/bench/views.js';
import { ladderView } from '../src/hall/shape/ladder.js';
import { runHallShape } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC round ab4 (a single reviewer's report): a test for each confirmed item the Square's own code
// can show, run on the code before its fixes first. QC-ab4-9 is with the dispatcher's tests, QC-ab4-6 and -19 with the real Bank
// (abqc-r4-bank.test.ts), QC-ab4-14 in packages/history; the scripts' items are in deploy/test/restore-harness.sh.

let h: Harness;
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const MIN = 60_000;
const DAY = 86_400_000;
const count = (sql: string, ...args: unknown[]) => (h.sq.db.prepare(sql).get(...args) as { n: number }).n;
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
async function toWindow() {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0, 0);
  if (t <= now) t += DAY;
  await later(t - now);
}
const pass = async () => {
  await h.worker.maintain();
  return runBenchPass(h.sq);
};
async function post(p: string, body: unknown = {}) {
  const r = await h.api('POST', p, body);
  expect(r.status, `${p} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}
const code = async (fn: () => unknown): Promise<string | null> => {
  try {
    await fn();
    return null;
  } catch (e) {
    return isSquareError(e) ? e.code : (e as Error).message;
  }
};
async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const x = await h.addAgent({ name: 'Analyst', vendor: 'google', reachability: ['pull'], role: 'assistant' });
  return { a, c, x };
}
async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'A job', instruction: 'Do the job.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
const mediate = async (from: string, to: string, mode = 'pass_through') => expect((await h.api('PUT', '/api/v1/mediation', { from_id: from, to_id: to, mode })).status).toBe(200);
const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 3, minutes_cap: 30, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
const edge = (o: Partial<PlanEdge> = {}): PlanEdge => ({ id: 'wr', from: 'w', to: 'r', kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'check', expected_minutes: null, daily_cap: null, ...o });
async function plan(doc: PlanDoc) {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const saved = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return made.body.id as string;
}
async function apply(id: string) {
  fresh();
  const pre = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string };
  await post(`/api/v1/hall/plans/${id}/apply`, { version: pre.version, digest: pre.digest });
}
async function resave(id: string, doc: PlanDoc) {
  fresh();
  const p = ((await h.api('GET', `/api/v1/hall/plans/${id}`)).body as { plan: { rev: number } }).plan;
  const saved = await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: p.rev });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}
const inBench = (agentId: string, thread = `thr_bench_${agentId.slice(-6)}`) => {
  h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES (?, 'run', 'hrn_x', 1, 15, ?)").run(thread, h.sq.now() + 60 * MIN);
  h.sq.db.prepare('INSERT INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)').run(thread, agentId);
};
const runOf = (thread: string) => h.sq.db.prepare('SELECT id, ended_ms, end_reason, verdict FROM hall_loop_runs WHERE thread_id = ?').get(thread) as { id: string; ended_ms: number | null; end_reason: string | null; verdict: string | null } | undefined;
/** An event-woken loop from a (writer) to c (reviewer) that ends when its opening question is answered. */
async function eventLoop(a: { id: string }, c: { id: string }) {
  await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge()], loops: [loopOf({ wake: 'event', stop: 'check_passes', check: { kind: 'answered' } })] })));
}
const requestOf = (thread: string, recipient: string) => (h.sq.db.prepare('SELECT id FROM requests WHERE thread_id = ? AND recipient_id = ?').get(thread, recipient) as { id: string }).id;

const shipHistory = async () => {
  h.sq.journal.sealDue(true);
  await h.sq.journal.shipPending();
};
const modeOf = (from: string, to: string) => (h.sq.db.prepare('SELECT mode FROM relationships WHERE from_id = ? AND to_id = ?').get(from, to) as { mode: string } | undefined)?.mode ?? null;

describe('QC-ab4-4: the bundled vault key must open what the Square holds sealed under it', () => {
  it('the right key opens every vault secret and feed token; another key is named as the problem, nothing opened shown', async () => {
    await setup();
    const now = new Date(h.sq.now()).toISOString();
    h.sq.db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_v', 'model', 'api', 'Model', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(now, now);
    h.sq.vault.put('con_v', 'api_key', 'not-a-real-secret-value-1234');
    h.sq.db.prepare('INSERT INTO settings (k, v, updated_at) VALUES (?, ?, ?)').run('feed_dispatch_token:fed_x', JSON.stringify({ sealed: h.sq.vault.sealDetached('feed-dispatch:fed_x', 'github_pat_notreal'), stored_at: now }), now);
    const b = createBackup(h.sq, 'worker');
    const db = path.join(backupsDir(h.sq), b.id, 'square.db');
    const key = Buffer.from(fs.readFileSync(path.join(h.sq.config.secretsDir, 'vault.key'), 'utf8').trim(), 'base64');
    const { vaultKeyProblems } = await import('../src/backup/vaultcheck.js');
    expect(vaultKeyProblems(db, key)).toEqual([]);
    const wrong = vaultKeyProblems(db, randomBytes(32));
    expect(wrong.join('\n')).toMatch(/vault key/);
    expect(wrong.join('\n')).not.toMatch(/not-a-real|github_pat/);
  });
});

describe('QC-ab4-5: a verification that throws is recorded as failed, so failed backups stay limited', () => {
  it('a segment receipt that can’t be read: a problem, not an exception; repeated backups keep at most three failed', async () => {
    const { a, c } = await setup();
    for (let i = 0; i < 3; i++) h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Question ${i}` });
    await shipHistory();
    const hdb = h.sq.journal.db;
    for (const t of hdb.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]) hdb.exec(`DROP TRIGGER "${t.name}"`);
    hdb.prepare("UPDATE segments SET receipt = '{not json' WHERE receipt IS NOT NULL").run();
    for (let i = 0; i < 5; i++) {
      h.clock.advance(30 * MIN);
      const r = await backupAndPrune(h.sq, 'worker');
      expect(r.verified).toBe(false);
    }
    expect(listBackups(h.sq).length).toBeLessThanOrEqual(3);
    expect(listBackups(h.sq).every((b) => b.verified === false)).toBe(true);
  }, 30_000);
});

describe('QC-ab4-7: Undo leaves a line the owner set again after Apply', () => {
  it('Apply holds a pair; the owner lets it through, then holds it again: Undo leaves the owner’s hold', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge({ autonomy: 2 })] }));
    await apply(id);
    expect(modeOf(a.id, c.id)).toBe('hold');
    h.clock.advance(MIN);
    await shipHistory();
    await mediate(a.id, c.id, 'pass_through');
    h.clock.advance(MIN);
    await shipHistory();
    await mediate(a.id, c.id, 'hold');
    await shipHistory();
    fresh();
    const r = await h.api('POST', `/api/v1/hall/plans/${id}/undo`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(modeOf(a.id, c.id)).toBe('hold');
  });
});

describe('QC-ab4-8: a judging is asked only of the set’s judge as it is now', () => {
  it('the judge cleared while its judging waits: the former judge is never asked', async () => {
    const { a, c } = await setup();
    setJudge(h.sq, owner(), { judge_id: c.id });
    const t = await task({ entry_id: a.id });
    await toWindow();
    const [r] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
    await pass();
    const req = (h.sq.db.prepare('SELECT request_id FROM hall_runs WHERE id = ?').get(r) as { request_id: string }).request_id;
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: req, text: 'The answer.' });
    // The judge's vendor held (a rate limit): its judging waits queued.
    holdVendor(h.sq.db, 'anthropic', 'rate_limit', { now: h.sq.now() });
    await pass();
    expect(h.sq.db.prepare('SELECT state FROM hall_judgings WHERE run_id = ?').get(r)).toEqual({ state: 'queued' });
    setJudge(h.sq, owner(), { judge_id: null });
    h.sq.db.prepare('DELETE FROM hall_budget_holds').run();
    await progressJudgings(h.sq, owner());
    expect((h.sq.db.prepare('SELECT state FROM hall_judgings WHERE run_id = ?').get(r) as { state: string }).state).not.toBe('asked');
    expect(count('SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.recipient_id = ? AND m.sender_id = ?', c.id, h.sq.ownerId())).toBe(0);
  });
});

describe('QC-ab4-10: rejecting a held clarification ends its request', () => {
  it('the answerer’s question back, held and rejected: the request isn’t left waiting for an answer to it', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await mediate(c.id, a.id, 'hold');
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Please do the thing.' });
    const req = requestOf(sent.thread_id, c.id);
    h.sq.inbox(P(c.id), { claim: true });
    const back = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'reply', requestId: req, text: 'Which thing?', needsInput: true });
    expect(back.deliveries[0]!.state).toBe('held');
    await h.sq.reject(owner(), back.message_id);
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(req) as { state: string }).state).toBe('rejected');
    // Over for the answerer too (its A2A task), not shown as waiting for it.
    const row = h.sq.db.prepare('SELECT * FROM requests WHERE id = ?').get(req) as Parameters<typeof taskForRecipient>[1];
    expect(taskForRecipient(h.sq, row, { historyLength: 0 }).status.state).toBe('TASK_STATE_REJECTED');
  });
});

describe('QC-ab4-11: a loop passes only on an answer its asker can be handed now', () => {
  it('the answer queued, then the line tightened to hold before the sweep: the run stays open', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await mediate(c.id, a.id);
    await eventLoop(a, c);
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Draft attached.' });
    h.sq.inbox(P(c.id), { claim: true });
    const reply = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'reply', requestId: requestOf(sent.thread_id, c.id), text: 'Accepted.' });
    expect(reply.deliveries[0]!.state).toBe('queued');
    await mediate(c.id, a.id, 'hold');
    runHallShape(h.sq);
    expect(runOf(sent.thread_id)!.ended_ms).toBeNull();
  });
});

describe('QC-ab4-12: A2A never reports an answer it can’t give yet as completed', () => {
  it('an answer waiting (its vendor held in bench work): the asker’s task is still working', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await mediate(c.id, a.id);
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'A question.' });
    const req = requestOf(sent.thread_id, c.id);
    h.sq.inbox(P(c.id), { claim: true });
    const reply = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'reply', requestId: req, text: 'The answer.' });
    vi.spyOn(h.sq, 'collectAnswer').mockReturnValue({ message_id: reply.message_id, text: '', delivery: 'queued' } as ReturnType<Harness['sq']['collectAnswer']>);
    try {
      const task = taskForAsker(h.sq, P(a.id), h.sq.requestFor(P(a.id), req)!, { peek: true });
      expect(task.status.state).toBe('TASK_STATE_WORKING');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('QC-ab4-13: an empty A2A result is a failed push, never a delivery', () => {
  it('SendMessage answered with neither a message nor a task: still waiting, its attempt counted', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const app = express();
    app.post('/a2a', express.json(), (req, res) => res.json({ jsonrpc: '2.0', id: (req.body as { id: number }).id, result: {} }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const f = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const g = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['a2a_push'], a2a_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a` });
    await mediate(f.id, g.id);
    const sent = h.sq.submit({ sender: P(f.id), binding: 'mcp', intent: 'ask', to: [g.id], text: 'Are you there?' });
    await h.worker.network();
    expect(h.sq.db.prepare('SELECT state, attempts FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(sent.message_id, g.id)).toMatchObject({ state: 'queued', attempts: 1 });
  });
});

describe('QC-ab4-16: every end the helper queues carries the run’s own time', () => {
  it('helper.ps1: no Add-Outbox call leaves the elapsed time out (a run never started has 0)', () => {
    const script = fs.readFileSync(path.join(import.meta.dirname, '../src/helper/helper.ps1'), 'utf8');
    const calls = script.split('\n').filter((l) => /Add-Outbox \$/.test(l));
    expect(calls.length).toBeGreaterThan(4);
    expect(calls.filter((l) => /Add-Outbox \$\S+ (\$code|-?\d+)\s*(\}\s*)?$/.test(l.replace(/#.*$/, '').trim()))).toEqual([]);
  });
});

describe('QC-ab4-17: the bench start cursor never skips a run sharing a time with the last one looked at', () => {
  it('blocked runs then a tie across the scan bound: the eligible one starts within two passes', async () => {
    const { a, c } = await setup();
    const ta = await task({ entry_id: a.id, title: 'For Codex' });
    const tc = await task({ entry_id: c.id, title: 'For Claude' });
    await toWindow();
    const ids: string[] = [];
    for (const t of [ta, ta, tc]) {
      ids.push(((await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[])[0]!);
      await new Promise((r) => setTimeout(r, 5));
    }
    const at = h.sq.now();
    h.sq.db.prepare('UPDATE hall_runs SET queued_ms = ? WHERE id = ?').run(at - 10, ids[0]);
    h.sq.db.prepare('UPDATE hall_runs SET queued_ms = ? WHERE id IN (?, ?)').run(at - 5, ids[1], ids[2]);
    expect([ids[1]! < ids[2]!]).toEqual([true]);
    holdVendor(h.sq.db, 'openai', 'rate_limit', { now: h.sq.now() });
    const keep = START.candidates;
    (START as { candidates: number }).candidates = 2;
    try {
      await pass();
      await pass();
    } finally {
      (START as { candidates: number }).candidates = keep;
    }
    expect((h.sq.db.prepare('SELECT state FROM hall_runs WHERE id = ?').get(ids[2]) as { state: string }).state).not.toBe('queued');
  });
});

describe('QC-ab4-18: the trust streak is counted whole, and its runs can be read', () => {
  it('21 verified runs in a row: 21, and every one of them listed', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge()], ladders: [{ node: 'w' }] })));
    const ins = h.sq.db.prepare("INSERT INTO hall_ladder_runs (id, agent_id, rung, ref, verified, source, at_ms) VALUES (?, ?, 1, ?, 1, 'owner', ?)");
    for (let i = 0; i < 21; i++) ins.run(newId('hallLadderRun'), a.id, `thr_streak_${i}`, h.sq.now() + i);
    expect(ladderView(h.sq, a.id)!.in_a_row).toBe(21);
    const seen: string[] = [];
    let next: string | null = null;
    for (let page = 0; page < 5; page++) {
      const r = await h.api('GET', `/api/v1/hall/ladders/${a.id}/runs${next ? `?before=${encodeURIComponent(next)}` : ''}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      seen.push(...(r.body.runs as { ref: string }[]).map((x) => x.ref));
      next = r.body.next as string | null;
      if (!next) break;
    }
    expect(new Set(seen).size).toBe(21);
  });
});

describe('QC-ab4-20: Hall history pages never skip a row sharing the boundary time', () => {
  it('runs and failures, two rows in one millisecond, one a page: both reached', async () => {
    const { a } = await setup();
    const t = await task({ entry_id: a.id });
    const ids = [((await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[])[0]!, ((await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[])[0]!];
    h.sq.db.prepare('UPDATE hall_runs SET queued_ms = 1000 WHERE id IN (?, ?)').run(ids[0], ids[1]);
    const p1 = runList(h.sq, { limit: 1 });
    const p2 = runList(h.sq, { limit: 1, before: p1.next as never });
    expect(new Set([...p1.runs, ...p2.runs].map((r) => (r as { id: string }).id))).toEqual(new Set(ids));
    const ins = h.sq.db.prepare("INSERT INTO hall_failures (id, agent_id, note, created_ms) VALUES (?, ?, 'x', 2000)");
    ins.run('hfl_tie_1', a.id);
    ins.run('hfl_tie_2', a.id);
    const f1 = failureList(h.sq, { limit: 1 });
    const f2 = failureList(h.sq, { limit: 1, before: f1.next as never });
    expect(new Set([...f1.failures, ...f2.failures].map((f) => (f as { id: string }).id))).toEqual(new Set(['hfl_tie_1', 'hfl_tie_2']));
  });
});
