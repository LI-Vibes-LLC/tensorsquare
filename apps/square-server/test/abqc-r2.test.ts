import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError, newId } from '@tensorsquare/contracts';
import { backupAndPrune, backupsDir, createBackup, listBackups, verifyBackup } from '../src/backup/backups.js';
import { costsView } from '../src/hall/bench/costs.js';
import { JUDGINGS, progressJudgings } from '../src/hall/bench/judge.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { nextJob, submitJob } from '../src/hall/research/jobs.js';
import { PLAYBOOKS } from '../src/hall/research/playbooks.js';
import { ladderView } from '../src/hall/shape/ladder.js';
import { endRunByOwner, runHallShape } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { returnHandoff, sendHandoff } from '../src/handoffs.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { putVersion } from '../src/work/artifacts.js';
import { harness, type Harness } from './helpers.js';

// End-to-end QC sweep, round 2: a test for each confirmed item that the Square's own code can show,
// run on the round-2 code first. M2-3 and M2-15 are with the dispatcher's tests (feed-dispatch.test.ts), M2-11
// with the real Bank (abqc-r2-bank.test.ts), M2-20 in apps/commons; the deploy scripts' items have their own tests
// (deploy/test/).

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
/** Two task sets (QC-ab4-8: a judging is asked only of its set's judge as it is now): the first task's set judged by one
 * judge; a second set, judged by the other, holding the second task, whose run is moved to it. */
function twoJudgeSets(first: string, firstJudge: string, secondJudge: string, second: string, runId: string): void {
  const iso = new Date(h.sq.now()).toISOString();
  h.sq.db.prepare('UPDATE hall_task_sets SET judge_id = ? WHERE id = (SELECT set_id FROM hall_tasks WHERE id = ?)').run(firstJudge, first);
  h.sq.db.prepare('INSERT INTO hall_task_sets (id, name, judge_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('set_second_judge', 'Second judge', secondJudge, iso, iso);
  h.sq.db.prepare('UPDATE hall_tasks SET set_id = ? WHERE id = ?').run('set_second_judge', second);
  h.sq.db.prepare('UPDATE hall_runs SET task_id = ?, task_json = NULL WHERE id = ?').run(second, runId);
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

describe('M2-1: only the designated recipient’s answer passes a loop’s answered check', () => {
  it('the writer asks its reviewer and one more; the other answers first: the run stays open until the reviewer does', async () => {
    const { a, c, x } = await setup();
    await mediate(a.id, c.id);
    await mediate(a.id, x.id);
    await eventLoop(a, c);
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id, x.id], text: 'Draft attached: both of you, please.' });
    expect(runOf(sent.thread_id)).toMatchObject({ ended_ms: null });
    h.sq.inbox(P(x.id), { claim: true });
    h.sq.submit({ sender: P(x.id), binding: 'mcp', intent: 'reply', requestId: requestOf(sent.thread_id, x.id), text: 'Looks fine to me.' });
    runHallShape(h.sq);
    expect(runOf(sent.thread_id)!.ended_ms).toBeNull();
    h.sq.inbox(P(c.id), { claim: true });
    h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'reply', requestId: requestOf(sent.thread_id, c.id), text: 'Accepted.' });
    runHallShape(h.sq);
    expect(runOf(sent.thread_id)).toMatchObject({ end_reason: 'check', verdict: 'good' });
  });
});

describe('M2-2: a message held by ordinary mediation never starts a live loop', () => {
  it('the writer’s opening question held for the owner’s review: no run started, none of the day’s runs used', async () => {
    const { a, c } = await setup();
    // The plan's own line says the owner approves what the writer sends the reviewer ("I approve it": mediation hold).
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge({ autonomy: 2 })], loops: [loopOf({ wake: 'event', stop: 'check_passes', check: { kind: 'answered' } })] })));
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Draft attached.' });
    expect(sent.deliveries[0]!.state).toBe('held');
    expect(count('SELECT COUNT(*) AS n FROM hall_loop_runs')).toBe(0);
  });
});

describe('M2-6: a reply held by bench containment never completes a live loop', () => {
  it('the reviewer, contained by a test run, answers the loop’s question: held, and the run stays open', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await mediate(c.id, a.id);
    await eventLoop(a, c);
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Draft attached.' });
    h.sq.inbox(P(c.id), { claim: true });
    inBench(c.id);
    const reply = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'reply', requestId: requestOf(sent.thread_id, c.id), text: 'Accepted.' });
    expect(reply.deliveries[0]!.state).toBe('held');
    runHallShape(h.sq);
    expect(runOf(sent.thread_id)!.ended_ms).toBeNull();
  });
});

describe('M2-21: a contained agent can’t hand back a live hand-off from outside its run', () => {
  it('refused, and the hand-off stays open (nothing marked returned)', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await mediate(c.id, a.id);
    const sent = sendHandoff(h.sq, P(a.id), { to: c.id, goal: 'Summarise the notes.' });
    h.sq.inbox(P(c.id), { claim: true });
    inBench(c.id);
    expect(await code(() => returnHandoff(h.sq, P(c.id), { message_id: sent.message_id, result: 'Done: three points.' }))).toBe('FORBIDDEN');
    expect(h.sq.db.prepare('SELECT state FROM message_handoffs WHERE message_id = ?').get(sent.message_id)).toEqual({ state: 'open' });
  });
});

describe('M2-7: ending a run by a plan change withdraws its opening question', () => {
  it('retiring the plan: the writer’s inbox no longer hands the question over', async () => {
    const { a, c } = await setup();
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf()] }));
    await apply(id);
    const out = await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`);
    fresh();
    await post(`/api/v1/hall/plans/${id}/retire`);
    expect(h.sq.inbox(P(a.id), { claim: true }).filter((i) => i.thread_id === out.thread_id)).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM requests WHERE thread_id = ? AND state IN ('held','queued','delivered','claimed','needs_input')", out.thread_id)).toBe(0);
  });

  it('removing the loop by applying a new version: the same', async () => {
    const { a, c } = await setup();
    const doc = docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf()] });
    const id = await plan(doc);
    await apply(id);
    const out = await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`);
    await resave(id, { ...doc, loops: [] });
    await apply(id);
    expect(h.sq.inbox(P(a.id), { claim: true }).filter((i) => i.thread_id === out.thread_id)).toEqual([]);
  });
});

describe('M2-14: a post’s task that comes back after the owner stopped the loop is cancelled, never followed', () => {
  it('Stop lands while the push is out; the endpoint answers with a working task', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const canceled: string[] = [];
    let onPush: () => void = () => undefined;
    let pushes = 0;
    const app = express();
    app.post('/a2a', express.json(), (req, res) => {
      const b = req.body as { id: number; method: string; params: { id?: string } };
      if (b.method === 'CancelTask') {
        canceled.push(b.params.id!);
        return void res.json({ jsonrpc: '2.0', id: b.id, result: { id: b.params.id, status: { state: 'TASK_STATE_CANCELED' } } });
      }
      if (b.method === 'GetTask') return void res.json({ jsonrpc: '2.0', id: b.id, result: { id: b.params.id, status: { state: 'TASK_STATE_WORKING' } } });
      onPush();
      res.json({ jsonrpc: '2.0', id: b.id, result: { task: { id: pushes++ === 0 ? 'request-task-m2-14' : 'post-task-m2-14', status: { state: 'TASK_STATE_WORKING' } } } });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const g = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['a2a_push'], a2a_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a` });
    await mediate(a.id, g.id);
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: g.id }), loops: [loopOf()] }));
    await apply(id);
    const out = await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`);
    h.sq.inbox(P(a.id), { claim: true });
    // The writer brings the reviewer into the run's conversation with a question (pushed; its task followed as a request's)...
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: out.thread_id as string, to: [g.id], text: 'Can you review a draft?' });
    await h.worker.network();
    // ...then sends it a plain message there (a post): Stop lands while that push is out.
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', threadId: out.thread_id as string, to: [g.id], text: 'A draft for you to look at.' });
    onPush = () => {
      onPush = () => undefined;
      endRunByOwner(h.sq, owner(), out.run_id as string, 'stop');
    };
    await h.worker.network();
    expect(count('SELECT COUNT(*) AS n FROM post_tasks WHERE thread_id = ?', out.thread_id)).toBe(0);
    await h.worker.network();
    expect(canceled).toContain('post-task-m2-14');
  });
});

describe('M2-8: the 7-day Costs view adds up seven daily rows', () => {
  it('a row from seven days ago (an eighth day) isn’t in the 7-day total, nor in its daily rows', async () => {
    await setup();
    const now = new Date(h.sq.now()).toISOString();
    h.sq.db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_m', 'model', 'api', 'Model', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(now, now);
    const day = (back: number) => new Date(h.sq.now() - back * DAY).toISOString().slice(0, 10);
    const ins = h.sq.db.prepare('INSERT INTO connection_usage (connection_id, day, calls, tokens, tokens_estimated) VALUES (?, ?, ?, ?, 0)');
    ins.run('con_m', day(7), 5, 500);
    ins.run('con_m', day(6), 2, 200);
    ins.run('con_m', day(0), 1, 100);
    expect(costsView(h.sq, 7).connections.find((x) => x.id === 'con_m')).toMatchObject({ calls: 3, tokens_reported: 300 });
    const rows = (await h.api('GET', '/api/v1/hall/costs/connections/con_m/days?days=7')).body.days as { day: string }[];
    expect(rows.map((r) => r.day)).toEqual([day(0), day(6)]);
  });
});

describe('M2-10: refusing an invalid analyst result is checked like accepting one', () => {
  it('contained between its first check and the refusal: refused as contained, the job left as it was', async () => {
    const { a, x } = await setup();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: x.id })).status).toBe(200);
    const ids = [await task({ entry_id: a.id, title: 'V1' }), await task({ entry_id: a.id, title: 'V2' }), await task({ entry_id: a.id, title: 'H1', held_out: true }), await task({ entry_id: a.id, title: 'H2', held_out: true })];
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, use_analyst: true });
    await toWindow();
    const j = nextJob(h.sq, P(x.id)) as { job: { id: string; lease: string } };
    const schema = PLAYBOOKS.prompt_fix.result;
    const parse = schema.safeParse.bind(schema);
    (schema as { safeParse: typeof parse }).safeParse = ((v: unknown) => {
      inBench(x.id);
      return parse(v);
    }) as typeof parse;
    try {
      expect(await code(() => submitJob(h.sq, P(x.id), { job_id: j.job.id, lease: j.job.lease, result: { candidates: [{ brief: 'x', extra: 'not in the playbook' }] } }))).toBe('FORBIDDEN');
    } finally {
      (schema as { safeParse: typeof parse }).safeParse = parse;
    }
    expect(h.sq.db.prepare('SELECT state FROM hall_jobs WHERE id = ?').get(j.job.id)).toEqual({ state: 'taken' });
  });
});

describe('M2-12: helper minutes are the run’s own time, not the time its end took to arrive', () => {
  const RUN = '33333333-3333-4333-8333-333333333333';
  const RUN2 = '44444444-4444-4444-8444-444444444444';
  it('an end reported the next morning counts as the process ran (or at most its allowed time)', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    const call = (body: unknown) => fetch(`${h.base}/api/helper/v1/runs`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const { createHash } = await import('node:crypto');
    const conn = { mcp_url: `${h.base}/mcp`, key_sha256: createHash('sha256').update(codex.key).digest('hex') };
    const minutes = () => costsView(h.sq, 7).agents.find((x) => x.agent.id === codex.id)!.helper;
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'One for you.' });
    expect((await call({ event: 'started', run_id: RUN, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn })).status).toBe(200);
    // Its end (no elapsed time: an older helper) arrives ten hours later: never more than the run was allowed.
    h.clock.advance(10 * 60 * MIN);
    expect((await call({ event: 'ended', run_id: RUN, exit_code: 0 })).status).toBe(200);
    expect(minutes().minutes).toBeLessThanOrEqual(7);
    // A helper that says how long the process ran: that is what counts. (History caught up with its custodian first: ten
    // hours on, a start waits while it is behind.)
    h.sq.journal.sealDue(true);
    await h.sq.journal.shipPending();
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'Another.' });
    expect((await call({ event: 'started', run_id: RUN2, agent_id: codex.id, tool: 'codex', minutes: 5, ...conn })).status).toBe(200);
    h.clock.advance(9 * 60 * MIN);
    expect((await call({ event: 'ended', run_id: RUN2, exit_code: 0, elapsed_ms: 3 * MIN })).status).toBe(200);
    expect(minutes()).toEqual({ runs: 2, minutes: expect.any(Number) });
    expect(minutes().minutes).toBeLessThanOrEqual(10);
  });
});

describe('M2-16: an artifact that comes back loses its missing-file exemption', () => {
  it('restored without a PNG, the same bytes uploaded again, then lost: the next backup is refused', async () => {
    const { a } = await setup();
    const m = await h.mcp(a.key);
    const workId = ((await h.api('POST', '/api/v1/work', { title: 'Shots', goal: 'Keep a picture', criteria: ['x'], assignee_id: a.id })).body.work as { id: string }).id;
    await h.tool(m, 'square_work_start', { work_id: workId });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
    const put = await h.tool(m, 'square_artifact_put', { work_id: workId, name: 'img.png', media_type: 'image/png', base64: bytes.toString('base64') });
    expect(put.error, JSON.stringify(put)).toBeUndefined();
    const made = await h.api('POST', '/api/v1/exports');
    const exportId = (made.body.manifest as { id: string }).id;
    const exported = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${exportId}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-abqc2-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7994', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      restoreBundle(target, exported);
      // The owner's agent uploads the very same bytes again (a new version of the same artifact).
      const art = target.db.prepare('SELECT id, work_id FROM artifacts LIMIT 1').get() as { id: string; work_id: string };
      const author = getPrincipal(target.db, a.id)!;
      target.db.prepare("UPDATE principals SET status = 'active' WHERE id = ?").run(a.id);
      const parent = (target.db.prepare('SELECT id FROM artifact_versions WHERE artifact_id = ? ORDER BY seq DESC LIMIT 1').get(art.id) as { id: string }).id;
      putVersion(target, author, { workId: art.work_id, artifactId: art.id, parentId: parent, mediaType: 'image/png', bytes });
      const sha = (target.db.prepare('SELECT sha256 FROM artifact_versions ORDER BY created_at DESC LIMIT 1').get() as { sha256: string }).sha256;
      const blob = path.join(target.config.dataDir, 'artifacts', sha.slice(0, 2), sha);
      expect(fs.existsSync(blob)).toBe(true);
      // Then lost again: a backup must say so.
      fs.chmodSync(blob, 0o600);
      fs.rmSync(blob);
      expect(() => createBackup(target, 'worker', { prune: false })).toThrow(/not in this backup|missing/);
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('M2-17: a conversation marked at a new rung counts at that rung', () => {
  it('marked good at rung 1, asked again after a promotion and marked failed: the failure is a run at rung 2', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge()], ladders: [{ node: 'w' }] })));
    const t = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'First question' }).thread_id;
    h.sq.db.prepare("UPDATE requests SET state = 'answered' WHERE asker_id = ?").run(a.id);
    await later(MIN);
    fresh();
    await post(`/api/v1/hall/ladders/${a.id}/marks`, { thread_id: t, verified: true });
    await later(MIN);
    h.sq.db.prepare('UPDATE hall_ladders SET rung = 2, since_ms = ? WHERE agent_id = ?').run(h.sq.now(), a.id);
    await later(MIN);
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t, to: [c.id], text: 'A new question here' });
    fresh();
    await post(`/api/v1/hall/ladders/${a.id}/marks`, { thread_id: t, verified: false });
    expect(ladderView(h.sq, a.id)!.runs).toEqual([expect.objectContaining({ ref: t, verified: false })]);
  });
});

describe('M2-18: a backup keeps the custody that shows its history was rolled back', () => {
  it('history.db rolled back past a shipped segment: the backup of it doesn’t verify', async () => {
    const { a, c } = await setup();
    const ship = async (n: number) => {
      for (let i = 0; i < n; i++) h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Q ${newId('message')}` });
      h.sq.journal.sealDue(true);
      await h.sq.journal.shipPending();
    };
    await ship(2);
    const kept = (h.sq.journal.db.prepare('SELECT MAX(last_seq) AS s FROM segments WHERE shipped_at IS NOT NULL').get() as { s: number }).s;
    await ship(2);
    // An older, valid history.db put back in place: everything after `kept` gone, as it was then.
    const hdb = h.sq.journal.db;
    for (const t of hdb.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as { name: string }[]) hdb.exec(`DROP TRIGGER "${t.name}"`);
    hdb.prepare('DELETE FROM events WHERE seq > ?').run(kept);
    hdb.prepare('DELETE FROM segments WHERE last_seq > ?').run(kept);
    hdb.prepare('DELETE FROM checkpoints WHERE head_seq > ?').run(kept);
    hdb.prepare('DELETE FROM timestamps WHERE head_seq > ?').run(kept);
    expect((await h.sq.journal.verify()).ok).toBe(false);
    const b = createBackup(h.sq, 'worker', { prune: false });
    expect((await verifyBackup(h.sq, b.id)).ok).toBe(false);
  });
});

describe('M2-22: judgings for a judge that can’t be asked never keep later ones waiting', () => {
  it('a scan’s worth queued for a busy judge ahead of one for a free judge: that one is asked within two passes', async () => {
    const { a, c, x } = await setup();
    const runs: string[] = [];
    const t = await task({ entry_id: a.id });
    await toWindow();
    for (let i = 0; i < 4; i++) {
      const [r] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
      await pass();
      const req = (h.sq.db.prepare('SELECT request_id FROM hall_runs WHERE id = ?').get(r) as { request_id: string }).request_id;
      h.sq.inbox(P(a.id), { claim: true });
      h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: req, text: `Answer ${i}` });
      await pass();
      runs.push(r!);
    }
    const ins = h.sq.db.prepare("INSERT INTO hall_judgings (id, run_id, judge_id, state, created_ms) VALUES (?, ?, ?, 'queued', ?)");
    runs.forEach((r, i) => ins.run(newId('hallJudging'), r, i < 3 ? x.id : c.id, i));
    // Each judging for its set's judge as it is now (QC-ab4-8 asks no other): the busy judge's set, and a set the free one judges.
    twoJudgeSets(t, x.id, c.id, await task({ entry_id: a.id }), runs[3]!);
    inBench(x.id);
    const scan = JUDGINGS.scan;
    (JUDGINGS as { scan: number }).scan = 3;
    try {
      await progressJudgings(h.sq, owner());
      await progressJudgings(h.sq, owner());
    } finally {
      (JUDGINGS as { scan: number }).scan = scan;
    }
    expect(h.sq.db.prepare('SELECT state FROM hall_judgings WHERE run_id = ?').get(runs[3])).toEqual({ state: 'asked' });
  });
});

describe('M2-24: a backup that failed verification never takes a retention slot from a good one', () => {
  it('yesterday: a good backup, then one that failed; today: seven good ones. Yesterday’s good one is the one kept', async () => {
    const { a, c } = await setup();
    for (let i = 0; i < 3; i++) h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Question ${i}` });
    h.sq.journal.sealDue(true);
    await h.sq.journal.shipPending();
    const now = h.clock.now();
    const d = new Date(now);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 1, 0, 0);
    if (t <= now) t += DAY;
    h.clock.advance(t - now);
    const good = await backupAndPrune(h.sq, 'worker');
    expect(good.verified).toBe(true);
    // Two hours later its custody is damaged in place for one backup, then put right.
    h.clock.advance(120 * MIN);
    const seg = fs.readdirSync(path.join(h.sq.config.custodyDir, 'segments')).find((f) => f.endsWith('.json'))!;
    const segFile = path.join(h.sq.config.custodyDir, 'segments', seg);
    const original = fs.readFileSync(segFile);
    const obj = JSON.parse(original.toString('utf8')) as { events: { type: string }[] };
    obj.events[0]!.type = `${obj.events[0]!.type}x`;
    fs.chmodSync(segFile, 0o600);
    fs.writeFileSync(segFile, JSON.stringify(obj));
    const bad = await backupAndPrune(h.sq, 'worker');
    expect(bad.verified).toBe(false);
    fs.writeFileSync(segFile, original);
    // The next day, seven good half-hourly ones.
    h.clock.advance(DAY - 120 * MIN);
    for (let i = 0; i < 7; i++) {
      h.clock.advance(30 * MIN);
      expect((await backupAndPrune(h.sq, 'worker')).verified).toBe(true);
    }
    const ids = listBackups(h.sq).map((b) => b.id);
    expect(ids).toContain(good.backup.id);
    expect(ids).not.toContain(bad.backup.id);
    // And Settings, read again, says which failed (while one is kept).
    expect(fs.existsSync(path.join(backupsDir(h.sq), good.backup.id))).toBe(true);
  }, 30_000);
});
