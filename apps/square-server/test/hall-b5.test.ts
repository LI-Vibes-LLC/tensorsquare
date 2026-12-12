import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { holdVendor } from '../src/hall/budget.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { readPack } from '../src/hall/packs.js';
import { nextJob, submitJob } from '../src/hall/research/jobs.js';
import { CONTRACT_CHANGED, runHallShape, startRun as startLoopRun } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// TensorHall broad QC round 5 (the adversarial sweep): each finding's test fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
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
const runOf = (id: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as { state: string; end_reason: string | null; thread_id: string | null; request_id: string | null };
const setStatus = async (id: string, status: 'disabled' | 'active') => {
  fresh();
  const r = await h.api('PATCH', `/api/v1/agents/${id}`, { status });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 3, minutes_cap: 30, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
const line = (o: Partial<PlanEdge> = {}): PlanEdge => ({ id: 'wr', from: 'w', to: 'r', kind: 'transfer', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'check', expected_minutes: null, daily_cap: null, ...o });
async function plan(doc: PlanDoc) {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const saved = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return { id: made.body.id as string, version: saved.body.version as number };
}
async function apply(id: string) {
  fresh();
  const pre = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string };
  await post(`/api/v1/hall/plans/${id}/apply`, { version: pre.version, digest: pre.digest });
}
const failHistory = () => {
  const j = h.sq.journal as unknown as { append: (e: unknown) => unknown };
  const orig = j.append.bind(j);
  j.append = () => {
    throw new Error('history unavailable');
  };
  return () => {
    j.append = orig;
  };
};

describe('QC-b5-1: disabling or removing an agent ends or fences every kind of its live Hall work', () => {
  it('a queued run, a running run it takes part in, its judging: ended; enabling it again revives none', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: ag.x.id })).status).toBe(200);
    const queued = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id, title: 'Mine' })] })).queued as string[];
    await setStatus(ag.a.id, 'disabled');
    expect(runOf(queued[0]!)).toMatchObject({ state: 'canceled' });
    await setStatus(ag.a.id, 'active');
    await toWindow();
    await pass();
    expect(runOf(queued[0]!)).toMatchObject({ state: 'canceled', thread_id: null });
    // A run with Claude taking part, running: Claude disabled, the run ends there, its thread fenced.
    const [running] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id, others: [ag.c.id], title: 'Together' })] })).queued as string[];
    await pass();
    const r = runOf(running!);
    expect(r.state).toBe('running');
    await setStatus(ag.c.id, 'disabled');
    expect(runOf(running!)).toMatchObject({ state: 'ended', end_reason: 'canceled' });
    expect(h.sq.db.prepare('SELECT open FROM hall_bench_threads WHERE thread_id = ?').get(r.thread_id)).toEqual({ open: 0 });
    await setStatus(ag.c.id, 'active');
    await pass();
    expect(runOf(running!).state).toBe('ended');
  });

  it('an analyst job it holds is taken back: the old lease’s result is refused after it is enabled again', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id })).status).toBe(200);
    const ids = [await task({ entry_id: ag.a.id, title: 'V1' }), await task({ entry_id: ag.a.id, title: 'V2' }), await task({ entry_id: ag.a.id, title: 'H1', held_out: true }), await task({ entry_id: ag.a.id, title: 'H2', held_out: true })];
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, use_analyst: true });
    await toWindow();
    const taken = (nextJob(h.sq, P(ag.x.id)) as { job: { id: string; lease: string } }).job;
    const job = taken.id;
    await setStatus(ag.x.id, 'disabled');
    expect(h.sq.db.prepare('SELECT state, analyst_id FROM hall_jobs WHERE id = ?').get(job)).toEqual({ state: 'queued', analyst_id: null });
    await setStatus(ag.x.id, 'active');
    let code = '';
    try {
      submitJob(h.sq, P(ag.x.id), { job_id: job, lease: taken.lease, result: { candidates: [{ brief: 'Shorter.', addresses: 'x' }] } });
    } catch (e) {
      code = isSquareError(e) ? e.code : 'other';
    }
    expect(code).toBe('NOT_FOUND');
    expect(count("SELECT COUNT(*) AS n FROM hall_trials WHERE source = 'analyst'")).toBe(0);
  });

  it('a loop run it is in ends; enabled again, it can’t accept that run', async () => {
    const ag = await setup();
    const p = await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), loops: [loopOf()] }));
    await apply(p.id);
    const thread = (await post(`/api/v1/hall/loops/${encodeURIComponent(`${p.id}:l1`)}/run`)).thread_id as string;
    await setStatus(ag.c.id, 'disabled');
    expect(h.sq.db.prepare('SELECT end_reason FROM hall_loop_runs WHERE thread_id = ?').get(thread)).toEqual({ end_reason: 'owner_stopped' });
    await setStatus(ag.c.id, 'active');
    expect((await h.tool(await h.mcp(ag.c.key), 'hall_loop_accept', { thread_id: thread })).ended).not.toBe(true);
  });
});

describe('QC-b5-2: a held vendor’s agent gets no bench delivery by pulling either', () => {
  it('its inbox leaves the follow-up waiting while its vendor is held, and hands it over after', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: ag.a.id, to_id: ag.c.id, mode: 'pass_through' })).status).toBe(200);
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id, others: [ag.c.id] })] })).queued as string[];
    await toWindow();
    await pass();
    h.sq.inbox(P(ag.a.id), { claim: true });
    const follow = h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'ask', threadId: runOf(run!).thread_id!, to: [ag.c.id], text: 'Please check my draft.' });
    holdVendor(h.sq.db, 'anthropic', 'rate_limit', { now: h.sq.now() });
    expect(h.sq.inbox(P(ag.c.id), { claim: true }).map((i) => i.message_id)).not.toContain(follow.message_id);
    expect(h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(follow.message_id, ag.c.id)).toEqual({ state: 'queued' });
    h.sq.db.prepare('DELETE FROM hall_budget_holds').run();
    expect(h.sq.inbox(P(ag.c.id), { claim: true }).map((i) => i.message_id)).toContain(follow.message_id);
  });

  it('nor an answer it collects (the asker’s vendor held)', async () => {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: ag.a.id, to_id: ag.c.id, mode: 'pass_through' })).status).toBe(200);
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: ag.c.id, to_id: ag.a.id, mode: 'pass_through' })).status).toBe(200);
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id, others: [ag.c.id] })] })).queued as string[];
    await toWindow();
    await pass();
    h.sq.inbox(P(ag.a.id), { claim: true });
    const q = h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'ask', threadId: runOf(run!).thread_id!, to: [ag.c.id], text: 'Is this right?' });
    h.sq.inbox(P(ag.c.id), { claim: true });
    h.sq.submit({ sender: P(ag.c.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Yes.' });
    holdVendor(h.sq.db, 'openai', 'rate_limit', { now: h.sq.now() });
    const req = h.sq.db.prepare('SELECT * FROM requests WHERE id = ?').get(q.requests[0]!.id) as Parameters<Harness['sq']['collectAnswer']>[1];
    expect(h.sq.collectAnswer(P(ag.a.id), req)).toMatchObject({ text: '', delivery: 'queued' });
    h.sq.db.prepare('DELETE FROM hall_budget_holds').run();
    expect(h.sq.collectAnswer(P(ag.a.id), req)).toMatchObject({ text: 'Yes.', delivery: 'read' });
  });
});

describe('QC-b5-3: a loop run’s contract is one snapshot', () => {
  it('an Apply swapping the roles between reading the loop and the send’s lock: nothing sent, nothing recorded', async () => {
    const ag = await setup();
    const p = await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), loops: [loopOf()] }));
    await apply(p.id);
    const loopId = `${p.id}:l1`;
    const real = h.sq.submit.bind(h.sq);
    const messages = count('SELECT COUNT(*) AS n FROM messages');
    (h.sq as unknown as { submit: unknown }).submit = (input: Parameters<Harness['sq']['submit']>[0]) => {
      h.sq.db.prepare('UPDATE hall_plan_loops SET writer_id = ?, reviewer_id = ? WHERE id = ?').run(ag.c.id, ag.a.id, loopId);
      return real(input);
    };
    let err = '';
    try {
      startLoopRun(h.sq, owner(), loopId, { by: 'owner' });
    } catch (e) {
      err = (e as Error).message;
    } finally {
      delete (h.sq as unknown as { submit?: unknown }).submit;
    }
    expect(err).toBe(CONTRACT_CHANGED);
    expect(count('SELECT COUNT(*) AS n FROM hall_loop_runs')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM messages')).toBe(messages);
  });
});

describe('QC-b5-4: a scheduled occurrence runs once, even across a crash', () => {
  it('a crash right after the run started never starts it again that day', async () => {
    const ag = await setup();
    const p = await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), loops: [loopOf({ wake: 'schedule', wake_at: '09:00', minutes_cap: 5 })] }));
    await apply(p.id);
    h.sq.db.prepare('UPDATE hall_plan_loops SET next_ms = ?').run(h.sq.now() - MIN);
    // The process dies on the first write after the run's own transaction (none inside one fails).
    const db = h.sq.db;
    const prep = db.prepare.bind(db);
    (db as { prepare: unknown }).prepare = (sql: string) => {
      const st = prep(sql);
      if (!/^UPDATE hall_plan_loops SET next_ms/.test(sql)) return st;
      return new Proxy(st, { get: (t, k) => (k === 'run' ? (...args: unknown[]) => { if (!db.inTransaction) throw new Error('crash'); return t.run(...args); } : (t as unknown as Record<string | symbol, unknown>)[k]) });
    };
    try {
      try {
        runHallShape(h.sq);
      } catch {
        // the crash
      }
    } finally {
      (db as { prepare: unknown }).prepare = prep;
    }
    expect(count('SELECT COUNT(*) AS n FROM hall_loop_runs')).toBe(1);
    // Restarted after the run's time cap: the expired run is closed; the occurrence is not run again.
    await later(10 * MIN); // (the worker runs: history reaches custody, as after a restart)
    runHallShape(h.sq);
    expect(count('SELECT COUNT(*) AS n FROM hall_loop_runs')).toBe(1);
  });
});

describe('QC-b5-5: a comparison never tests a loop with another member (more turns in all)', () => {
  it('a version adding a member to the loop in force is refused, naming it', async () => {
    const ag = await setup();
    const tasks = [await task({ entry_id: ag.a.id, title: 'One' }), await task({ entry_id: ag.a.id, title: 'Two' })];
    await apply((await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id, e: ag.x.id }), loops: [loopOf({ round_cap: 1 })] }))).id);
    const more = await plan(docOf({ name: 'Three', nodes: nodesOf({ w: ag.a.id, r: ag.c.id, e: ag.x.id }), loops: [loopOf({ round_cap: 1, members: ['w', 'r', 'e'] })] }));
    const r = await h.api('POST', '/api/v1/hall/comparisons', { title: 'Three?', kind: 'plan', a: {}, b: { plan_id: more.id, version: more.version }, task_ids: tasks });
    expect([r.status, String(r.body.message)]).toEqual([409, expect.stringMatching(/adds Analyst to the loop of Codex and Claude/)]);
  });
});

describe('QC-b5-6: retiring a plan that only stops work happens even when history can’t be written', () => {
  it('a plan with only a Run-now loop retires with history failing, and is logged after', async () => {
    const ag = await setup();
    const p = await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), loops: [loopOf()] }));
    await apply(p.id);
    const restore = failHistory();
    let status = 0;
    try {
      fresh();
      status = (await h.api('POST', `/api/v1/hall/plans/${p.id}/retire`)).status;
    } finally {
      restore();
    }
    expect(status).toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM hall_plans WHERE id = ?').get(p.id)).toEqual({ state: 'retired' });
    expect(count('SELECT COUNT(*) AS n FROM hall_plan_loops')).toBe(0);
  });

  it('one that takes away a cap still needs history first (it widens)', async () => {
    const ag = await setup();
    const p = await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), edges: [line({ daily_cap: 3 })] }));
    await apply(p.id);
    const restore = failHistory();
    let status = 0;
    try {
      fresh();
      status = (await h.api('POST', `/api/v1/hall/plans/${p.id}/retire`)).status;
    } finally {
      restore();
    }
    expect(status).not.toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM hall_plans WHERE id = ?').get(p.id)).toEqual({ state: 'active' });
  });
});

describe('QC-b5-7: queued runs past the candidate bound are reached', () => {
  it('501 runs for a held vendor ahead of one for another: that one starts within two passes', async () => {
    const ag = await setup();
    const [first] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id, title: 'Many' })] })).queued as string[];
    const ins = h.sq.db.prepare("INSERT INTO hall_runs (id, task_id, state, entry_id, vendor, task_json, queued_ms, queued_by) SELECT ?, task_id, 'queued', entry_id, vendor, task_json, queued_ms + ?, queued_by FROM hall_runs WHERE id = ?");
    h.sq.db.transaction(() => {
      for (let i = 1; i <= 500; i++) ins.run(`hrn_bulk${String(i).padStart(22, '0')}`, i, first);
    })();
    h.clock.advance(MIN);
    const [other] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.c.id, title: 'Other' })] })).queued as string[];
    await toWindow();
    holdVendor(h.sq.db, 'openai', 'rate_limit', { now: h.sq.now() });
    await pass();
    await pass();
    expect(runOf(other!).state).toBe('running');
  });
});

describe('QC-b5-8: a malformed pack never echoes what it holds before it is screened', () => {
  it('a credential-shaped key with a bad value: refused as a credential, the key not echoed', () => {
    return (async () => {
      await setup();
      const key = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`;
      let message = '';
      try {
        readPack(h.sq, { schema: 'hall.pack/1', name: 'P', made: '2026-11-17', plan: {}, tasks: [], left_out: { [key]: -1 } });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/shaped like a password, key or token/);
      expect(message).not.toContain('ghp_');
    })();
  });
});

describe('QC-b5-9: a loop that ends when an automatic check passes ends there, with a good verdict', () => {
  it('without a check it is refused; with one, the Square ends the run once it passes', async () => {
    const ag = await setup();
    fresh();
    const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
    const bare = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc: docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), loops: [loopOf({ stop: 'check_passes' })] }), rev: 1 });
    expect([bare.status, String(bare.body.message)]).toEqual([400, expect.stringMatching(/choose which check/)]);
    const p = await plan(docOf({ nodes: nodesOf({ w: ag.a.id, r: ag.c.id }), loops: [loopOf({ stop: 'check_passes', check: { kind: 'answered' } })] }));
    await apply(p.id);
    const contract = (await h.tool(await h.mcp(ag.a.key), 'hall_contract')) as { contracts?: { loops: { stops_when: string }[] }[] };
    expect(JSON.stringify(contract)).toMatch(/the question that opened the run has been answered/);
    const thread = (await post(`/api/v1/hall/loops/${encodeURIComponent(`${p.id}:l1`)}/run`)).thread_id as string;
    runHallShape(h.sq);
    expect(h.sq.db.prepare('SELECT ended_ms FROM hall_loop_runs WHERE thread_id = ?').get(thread)).toEqual({ ended_ms: null });
    // The writer answers the owner's question: the check passes.
    const item = h.sq.inbox(P(ag.a.id), { claim: true }).find((i) => i.thread_id === thread)!;
    h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'reply', requestId: item.request!.id, text: 'Here it is.' });
    runHallShape(h.sq);
    expect(h.sq.db.prepare('SELECT end_reason, verdict FROM hall_loop_runs WHERE thread_id = ?').get(thread)).toEqual({ end_reason: 'check', verdict: 'good' });
  });
});
