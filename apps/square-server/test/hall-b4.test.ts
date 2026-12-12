import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { SquareError } from '@tensorsquare/contracts';
import { budgetMeter, holdVendor } from '../src/hall/budget.js';
import { progressJudgings } from '../src/hall/bench/judge.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { nextJob } from '../src/hall/research/jobs.js';
import type { PlanDoc, PlanEdge } from '../src/hall/shape/plan.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// TensorHall broad QC round 4 (budget, the test bench and containment). The turn matrix:
// every way the Hall causes an agent turn, as a table, a test per row; then each finding's own regression test. Each
// finding's test fails if its finding comes back.

let h: Harness;
let srv: Server | null = null;
afterEach(async () => {
  await h?.close();
  if (srv) await new Promise((r) => srv!.close(r));
  srv = null;
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const MIN = 60_000;
const count = (sql: string, ...args: unknown[]) => (h.sq.db.prepare(sql).get(...args) as { n: number }).n;
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
async function toWindow() {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0, 0);
  if (t <= now) t += 86_400_000;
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
type Ag = { a: { id: string; key: string }; c: { id: string; key: string }; x: { id: string; key: string } };
async function setup(): Promise<Ag> {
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
const runOf = (id: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as { state: string; end_reason: string | null; thread_id: string | null; request_id: string | null; budget_entry_id: string | null };
const ledger = () => h.sq.db.prepare('SELECT kind, vendor, ref FROM hall_budget_entries ORDER BY vendor').all() as { kind: string; vendor: string; ref: string }[];
const hold = (vendor: string) => holdVendor(h.sq.db, vendor, 'rate_limit', { now: h.sq.now() });
const unhold = () => h.sq.db.prepare('DELETE FROM hall_budget_holds').run();
/** A model endpoint that counts what reaches it. */
async function modelEndpoint(agentIds: string[]): Promise<{ id: string; hits: () => number }> {
  let hits = 0;
  const app = express();
  app.post('/v1/chat/completions', express.json(), (_req, res) => {
    hits++;
    res.json({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 5 } });
  });
  srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv!.once('listening', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const r = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'M', config: { base_url: `${base}/v1`, models: ['m1'], budget: { calls_per_day: 100, tokens_per_day: 100_000, max_tokens_per_call: 50 } }, capabilities: { call: 'on' }, agents: agentIds });
  const id = (r.body.connection as { id: string }).id;
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'api_key' });
  const token = new URL(link.body.url as string).hash.slice(1);
  expect((await h.api('POST', '/api/v1/secret-entry', { token, value: 'sk-test-0123456789abcdef' })).status).toBe(200);
  h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
  return { id, hits: () => hits };
}
const modelCall = async (key: string, id: string) => h.tool(await h.mcp(key), 'square_use', { connection: id, op: 'model.call', args: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] } });
/** A running run of a task (entry a, others as given), started in tonight's window. */
async function running(ag: Ag, others: string[] = []): Promise<string> {
  const t = await task({ entry_id: ag.a.id, others });
  const [run] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
  await toWindow();
  await pass();
  expect(runOf(run!).state).toBe('running');
  return run!;
}

// ---- The turn matrix: every agent turn the Hall causes, and what admits it ---------------------------------------------

describe('Turn matrix (QC-b4-1/2/3): every agent turn the Hall causes goes through admit() and its vendor’s hold', () => {
  it('T1 a run’s question to its agent: its vendor held, the run waits and nothing is charged', async () => {
    const ag = await setup();
    const t = await task({ entry_id: ag.a.id });
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
    await toWindow();
    hold('openai');
    await pass();
    expect(runOf(run!).state).toBe('queued');
    expect(ledger()).toEqual([]);
  });

  it('T2 every other agent taking part: its vendor held or its night used up, the run waits; else each vendor is charged, the run counted once', async () => {
    const ag = await setup();
    const t = await task({ entry_id: ag.a.id, others: [ag.c.id] });
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
    await toWindow();
    hold('anthropic');
    await pass();
    expect(runOf(run!).state).toBe('queued');
    expect(ledger()).toEqual([]);
    unhold();
    await pass();
    expect(runOf(run!).state).toBe('running');
    expect(ledger()).toEqual([
      { kind: 'run', vendor: 'anthropic', ref: `part:${run}` },
      { kind: 'run', vendor: 'openai', ref: run },
    ]);
    const m = budgetMeter(h.sq.db, h.sq.now());
    expect(m.runs.tonight).toBe(1);
    expect(m.vendors).toEqual([
      { vendor: 'anthropic', tonight: 1, per_vendor_night: 10 },
      { vendor: 'openai', tonight: 1, per_vendor_night: 10 },
    ]);
    // Anthropic's night used up (by runs it led): another run it would take part in waits.
    h.sq.db.prepare("INSERT INTO hall_budget_days (night, vendor, week, runs) VALUES (?, 'anthropic', ?, 10) ON CONFLICT(night, vendor) DO UPDATE SET runs = 10").run(m.night, m.week);
    await post(`/api/v1/hall/runs/${run}/cancel`);
    const [second] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
    await pass();
    expect(runOf(second!).state).toBe('queued');
  });

  it('T3 anything else sent in bench work (a follow-up, a member to another, a retry): held at dispatch while its vendor is held', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: ag.a.id, to_id: ag.c.id, mode: 'pass_through' })).status).toBe(200);
    const run = await running(ag, [ag.c.id]);
    const r = runOf(run);
    h.sq.inbox(P(ag.a.id), { claim: true });
    const follow = h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'ask', threadId: r.thread_id!, to: [ag.c.id], text: 'Please check my draft.' });
    // Another Anthropic agent, outside any run, asked by one outside it too.
    const other = await h.addAgent({ name: 'Claude Two', vendor: 'anthropic', reachability: ['pull'] });
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: ag.x.id, to_id: other.id, mode: 'pass_through' })).status).toBe(200);
    const outside = h.sq.submit({ sender: P(ag.x.id), binding: 'mcp', intent: 'ask', to: [other.id], text: 'Not in any run.' });
    const d = (m: { message_id: string }, to = ag.c.id, from = ag.a.id) => ({ message_id: m.message_id, recipient_id: to, sender_id: from, kind: 'ask' as const });
    expect(h.sq.pushAllowed(d(follow))).toBe(true);
    expect(h.sq.pushAllowed(d(outside, other.id, ag.x.id))).toBe(true);
    // A 429 from Anthropic in bench work: its vendor held. The follow-up (and its retries) wait; outside bench work, no.
    hold('anthropic');
    expect(h.sq.pushAllowed(d(follow))).toBe(false);
    expect(h.sq.pushAllowed(d(outside, other.id, ag.x.id))).toBe(true);
    unhold();
    expect(h.sq.pushAllowed(d(follow))).toBe(true);
  });

  it('T4 a judge’s question: its vendor held, the judging waits queued, nothing asked', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: ag.c.id })).status).toBe(200);
    const run = await running(ag);
    h.sq.inbox(P(ag.a.id), { claim: true });
    h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'reply', requestId: runOf(run).request_id!, text: 'Done.' });
    hold('anthropic');
    await pass();
    expect(runOf(run).end_reason).toBe('answered');
    expect(h.sq.db.prepare('SELECT state, thread_id FROM hall_judgings WHERE run_id = ?').get(run)).toEqual({ state: 'queued', thread_id: null });
    expect(ledger().filter((e) => e.kind === 'judge')).toEqual([]);
  });

  it('T5 an analyst job: its vendor held, no job is given out', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id })).status).toBe(200);
    const ids = [await task({ entry_id: ag.a.id, title: 'V1' }), await task({ entry_id: ag.a.id, title: 'V2' }), await task({ entry_id: ag.a.id, title: 'H1', held_out: true }), await task({ entry_id: ag.a.id, title: 'H2', held_out: true })];
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, use_analyst: true });
    await toWindow();
    hold('google');
    expect(nextJob(h.sq, P(ag.x.id))).toMatchObject({ job: null });
    unhold();
    expect(nextJob(h.sq, P(ag.x.id))).toMatchObject({ job: { kind: 'prompt_fix' } });
  });

  it('T6 an analyst holding a job calls a model connection: refused, nothing reaches the model; after the job, allowed', async () => {
    const ag = await setup();
    const m = await modelEndpoint([ag.x.id]);
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id })).status).toBe(200);
    const ids = [await task({ entry_id: ag.a.id, title: 'V1' }), await task({ entry_id: ag.a.id, title: 'V2' }), await task({ entry_id: ag.a.id, title: 'H1', held_out: true }), await task({ entry_id: ag.a.id, title: 'H2', held_out: true })];
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, use_analyst: true });
    await toWindow();
    const job = nextJob(h.sq, P(ag.x.id)) as { job: { id: string } };
    expect(job.job.id).toBeTruthy();
    const refused = await modelCall(ag.x.key, m.id);
    expect([refused.error, String(refused.message)]).toEqual(['FORBIDDEN', expect.stringMatching(/analyst job/)]);
    expect(m.hits()).toBe(0);
    // Its lease over (taken back): the agent's own calls go again.
    h.sq.db.prepare("UPDATE hall_jobs SET state = 'canceled' WHERE id = ?").run(job.job.id);
    expect((await modelCall(ag.x.key, m.id)).error).toBeUndefined();
    expect(m.hits()).toBe(1);
  });

  it('T7 an agent in a test run (or contained after it) calls a model connection: refused, nothing reaches the model', async () => {
    const ag = await setup();
    const m = await modelEndpoint([ag.a.id]);
    await running(ag);
    const refused = await modelCall(ag.a.key, m.id);
    expect([refused.error, String(refused.message)]).toEqual(['FORBIDDEN', expect.stringMatching(/test run/)]);
    expect(m.hits()).toBe(0);
  });

  it('T8 a comparison’s runs (and so an experiment’s, a plan A/B’s and Try on bench’s) start as T1 and T2 do', async () => {
    const ag = await setup();
    const tasks = [await task({ entry_id: ag.a.id, others: [ag.c.id], title: 'One' }), await task({ entry_id: ag.a.id, others: [ag.c.id], title: 'Two' })];
    const cid = ((await post('/api/v1/hall/comparisons', { title: 'W', kind: 'words', a: {}, b: { brief: 'Shorter.' }, task_ids: tasks })).comparison as { id: string }).id;
    await toWindow();
    hold('anthropic');
    await pass();
    expect(count("SELECT COUNT(*) AS n FROM hall_runs WHERE comparison_id = ? AND state != 'queued'", cid)).toBe(0);
    expect(ledger()).toEqual([]);
  });

  it('T9 a plan’s loop run (the owner’s own work, not a test): never on the test budget, so it runs by day as before', async () => {
    const ag = await setup();
    fresh();
    const doc: PlanDoc = {
      schema: 'hall.plan/1',
      name: 'Loop',
      notes: '',
      template: 'chain',
      nodes: [{ id: 'you', who: { kind: 'owner' } }, { id: 'w', who: { kind: 'agent', agent_id: ag.a.id } }, { id: 'r', who: { kind: 'agent', agent_id: ag.c.id } }],
      edges: [],
      loops: [{ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 3, minutes_cap: 30, daily_cap: 4, wake: 'run_now', wake_at: null, step_down: true }],
      ladders: [],
    };
    const plan = (await post('/api/v1/hall/plans', { from: 'template', template: 'chain' })).id as string;
    expect((await h.api('PUT', `/api/v1/hall/plans/${plan}`, { doc, rev: 1 })).status).toBe(200);
    const pre = (await h.api('GET', `/api/v1/hall/plans/${plan}/preview`)).body as { version: number; digest: string };
    await post(`/api/v1/hall/plans/${plan}/apply`, { version: pre.version, digest: pre.digest });
    hold('openai');
    expect((await post(`/api/v1/hall/loops/${encodeURIComponent(`${plan}:l1`)}/run`)).thread_id).toBeTruthy();
    expect(ledger()).toEqual([]);
  });
});

// ---- Each finding's own test -------------------------------------------------------------------------------------------

describe('QC-b4-4: a run stopped before its agent got the question gives its charge back', () => {
  it('paused, or stopped by the owner, unread: refunded; read, then stopped: kept', async () => {
    const ag = await setup();
    const first = await running(ag);
    expect(ledger()).toHaveLength(1);
    await post('/api/v1/pause', { paused: true });
    expect(runOf(first).end_reason).toBe('paused');
    expect(ledger()).toEqual([]);
    expect(budgetMeter(h.sq.db, h.sq.now()).runs.tonight).toBe(0);
    await post('/api/v1/pause', { paused: false });
    const t = await task({ entry_id: ag.a.id, title: 'Again' });
    const [second] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
    await pass();
    expect(runOf(second!).state).toBe('running');
    await post(`/api/v1/hall/runs/${second}/cancel`);
    expect(ledger()).toEqual([]);
    const [third] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
    await pass();
    h.sq.inbox(P(ag.a.id), { claim: true });
    await post(`/api/v1/hall/runs/${third}/cancel`);
    expect(ledger()).toEqual([{ kind: 'run', vendor: 'openai', ref: third }]);
  });
});

describe('QC-b4-5, QC-b4-6: a plan version is compared only when stricter or equal, and runs as it was compared', () => {
  const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
  const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
  const line = (o: Partial<PlanEdge> = {}): PlanEdge => ({ id: 'wr', from: 'w', to: 'r', kind: 'transfer', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'check', expected_minutes: null, daily_cap: null, ...o });
  const plan = async (doc: PlanDoc) => {
    fresh();
    const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
    const saved = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    return { id: made.body.id as string, version: saved.body.version as number };
  };
  const apply = async (id: string) => {
    fresh();
    const pre = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string };
    await post(`/api/v1/hall/plans/${id}/apply`, { version: pre.version, digest: pre.digest });
  };

  it('QC-b4-5: keeping a capped line but dropping its cap is loosening: refused, naming it', async () => {
    const ag = await setup();
    const tasks = [await task({ entry_id: ag.a.id, title: 'One' }), await task({ entry_id: ag.a.id, title: 'Two' })];
    await apply((await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), edges: [line({ daily_cap: 1 })] }))).id);
    const uncapped = await plan(docOf({ name: 'Uncapped', nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), edges: [line()] }));
    const r = await h.api('POST', '/api/v1/hall/comparisons', { title: 'No cap?', kind: 'plan', a: {}, b: { plan_id: uncapped.id, version: uncapped.version }, task_ids: tasks });
    expect([r.status, r.body.message]).toEqual([409, 'This version lets Codex send Claude any number of messages a day, which your Square caps at 1 today; comparisons can only test stricter plans.']);
    expect(count('SELECT COUNT(*) AS n FROM hall_runs')).toBe(0);
  });

  it('QC-b4-6: every hold the version requires goes with its runs; one the Square has since made it loosen is fenced at its start', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: ag.a.id, to_id: ag.c.id, mode: 'hold' })).status).toBe(200);
    const tasks = [await task({ entry_id: ag.a.id, title: 'One' }), await task({ entry_id: ag.a.id, title: 'Two' })];
    // Holds Codex → Claude, as the Square does today: equal, so allowed, and the hold goes with the runs anyway.
    const held = await plan(docOf({ name: 'Held', nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), edges: [line({ autonomy: 2, checked_by: 'nobody' })] }));
    const cid = ((await post('/api/v1/hall/comparisons', { title: 'Held?', kind: 'plan', a: {}, b: { plan_id: held.id, version: held.version }, task_ids: tasks })).comparison as { id: string }).id;
    const rules = (h.sq.db.prepare("SELECT plan_rules FROM hall_runs WHERE comparison_id = ? AND version = 'B'").all(cid) as { plan_rules: string }[]).map((r) => JSON.parse(r.plan_rules) as { holds: string[] });
    expect(rules.every((r) => r.holds.includes(`${ag.a.id}>${ag.c.id}`))).toBe(true);
    // Before the night, the owner caps Codex → Claude at 1 a day (a plan applied): version B, with no cap, now loosens.
    await apply((await plan(docOf({ name: 'Capped', nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), edges: [line({ autonomy: 2, checked_by: 'nobody', daily_cap: 1 })] }))).id);
    await toWindow();
    for (let i = 0; i < 6; i++) {
      await pass();
      h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', ended_ms = ? WHERE comparison_id = ? AND state = 'running'").run(h.sq.now(), cid);
      h.sq.db.prepare('UPDATE hall_bench_threads SET open = 0, contain_until_ms = 0').run();
      await later(MIN);
    }
    const b = h.sq.db.prepare("SELECT state, end_reason, thread_id FROM hall_runs WHERE comparison_id = ? AND version = 'B'").all(cid) as { state: string; end_reason: string; thread_id: string | null }[];
    expect(b).toEqual([
      { state: 'canceled', end_reason: 'canceled', thread_id: null },
      { state: 'canceled', end_reason: 'canceled', thread_id: null },
    ]);
    expect(count("SELECT COUNT(*) AS n FROM hall_runs WHERE comparison_id = ? AND version = 'A' AND thread_id IS NOT NULL", cid)).toBe(2);
  });
});

describe('QC-b4-7: custody lag (or a pause) while asking a judge leaves the judging queued, asked once it clears', () => {
  it('the first try is refused by custody and rolled back; the next pass asks it', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: ag.c.id })).status).toBe(200);
    const run = await running(ag);
    h.sq.inbox(P(ag.a.id), { claim: true });
    h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'reply', requestId: runOf(run).request_id!, text: 'Done.' });
    // The run ends (answered) and its judging is queued (its judge's vendor held for this pass, so it isn't asked yet).
    hold('anthropic');
    await pass();
    unhold();
    const state = () => (h.sq.db.prepare('SELECT state FROM hall_judgings WHERE run_id = ?').get(run) as { state: string }).state;
    expect(state()).toBe('queued');
    // Asking it meets custody lag.
    const j = h.sq.journal as unknown as { assertLagWithinBounds: () => void };
    const real = j.assertLagWithinBounds.bind(j);
    j.assertLagWithinBounds = () => {
      throw new SquareError('CUSTODY_LAG', 'History is waiting to reach custody.');
    };
    try {
      await progressJudgings(h.sq, owner());
    } finally {
      j.assertLagWithinBounds = real;
    }
    expect(state()).toBe('queued');
    expect(ledger().filter((e) => e.kind === 'judge')).toEqual([]);
    await progressJudgings(h.sq, owner());
    expect(state()).toBe('asked');
  });
});
