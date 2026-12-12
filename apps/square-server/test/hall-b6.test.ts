import { afterEach, describe, expect, it } from 'vitest';
import { newId } from '@tensorsquare/contracts';
import { holdVendor } from '../src/hall/budget.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { runHallShape } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { createAgent, getPrincipal, type Principal, NO_SESSION } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// TensorHall broad QC round 6 (the final regression sweep): each finding's test fails if its finding comes back.
// (QC-b6-3, the feed dispatcher, has its own tests with the dispatcher's: test/feed-dispatch.test.ts.)

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const MIN = 60_000;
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
async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const d = await h.addAgent({ name: 'Gemini', vendor: 'google', reachability: ['pull'] });
  return { a, c, d };
}
async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'A job', instruction: 'Do the job.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
const mediate = async (from: string, to: string, mode = 'pass_through') => expect((await h.api('PUT', '/api/v1/mediation', { from_id: from, to_id: to, mode })).status).toBe(200);
/** The entry agent brings another into the thread (it can write there once something there has reached it). */
const joinThread = (from: string, to: string, thread: string) => {
  h.sq.inbox(P(from), { claim: true });
  h.sq.submit({ sender: P(from), binding: 'mcp', intent: 'ask', threadId: thread, to: [to], text: 'Have a look here.' });
  h.sq.inbox(P(to), { claim: true });
};
const delivery = (messageId: string, to: string) => (h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(messageId, to) as { state: string }).state;
const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 3, minutes_cap: 30, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
const edge = (o: Partial<PlanEdge> = {}): PlanEdge => ({ id: 'wr', from: 'w', to: 'r', kind: 'transfer', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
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

describe('QC-b6-1: an Undo never lets a Road’s own pass-through mode through', () => {
  it('a plan holding a pair with a Road’s agent (no pair of the owner’s, the Road straight through), undone: still held, saying why', async () => {
    const { a } = await setup();
    const now = new Date().toISOString();
    const road = newId('road');
    h.sq.db
      .prepare("INSERT INTO roads (id, label, peer_origin, peer_key, peer_did, peer_name, peer_road_id, local_approved_at, peer_approved_at, state, peer_paused, settings, created_at, updated_at) VALUES (?, 'Partner', 'https://peer.example', 'pk-test', 'did:web:peer.example', 'Peer', ?, ?, ?, 'open', 0, ?, ?, ?)")
      .run(road, newId('road'), now, now, JSON.stringify({ mediation: 'pass_through' }), now, now);
    const r = createAgent(h.sq.db, h.sq.sealer, { name: 'Remote Codex', vendor: 'openai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), kind: 'guest', rules: [] }).principal.id;
    h.sq.db.prepare("UPDATE principals SET kind = 'road_agent' WHERE id = ?").run(r);
    h.sq.db.prepare("INSERT INTO road_agents (principal_id, road_id, remote_id, remote_name) VALUES (?, ?, 'remote-1', 'Remote Codex')").run(r, road);
    // No pair of the owner's: the Road's own mode applies, straight through.
    expect(h.sq.relationshipMode(r, a.id)).toBe('pass_through');
    const id = await plan(docOf({ nodes: nodesOf({ w: r, r: a.id }), edges: [edge()] }));
    await apply(id);
    expect(h.sq.relationshipMode(r, a.id)).toBe('hold');
    fresh();
    const u = await h.api('POST', `/api/v1/hall/plans/${id}/undo`);
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect(h.sq.relationshipMode(r, a.id)).toBe('hold');
    expect(JSON.stringify(u.body)).toMatch(/always wait for you/);
  });
});

describe('QC-b6-2: revoking an agent withdraws everything its stopped work left pending', () => {
  it('a run’s other members’ queued work to each other is withdrawn with the run', async () => {
    const { a, c, d } = await setup();
    await mediate(c.id, d.id);
    await mediate(a.id, c.id);
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: a.id, others: [c.id, d.id] })] })).queued as string[];
    await toWindow();
    await pass();
    const thread = (h.sq.db.prepare('SELECT thread_id FROM hall_runs WHERE id = ?').get(run) as { thread_id: string }).thread_id;
    joinThread(a.id, c.id, thread);
    const cd = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [d.id], text: 'Can you check this part?' });
    expect(delivery(cd.message_id, d.id)).toBe('queued');
    fresh();
    expect((await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' })).status).toBe(200);
    expect(delivery(cd.message_id, d.id)).toBe('rejected');
    expect(h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(cd.requests[0]!.id)).toEqual({ state: 'canceled' });
  });

  it('a loop run’s other members’ work among themselves is withdrawn when one is revoked', async () => {
    const { a, c, d } = await setup();
    await mediate(c.id, d.id);
    await mediate(a.id, c.id);
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id, e: d.id }), loops: [loopOf({ members: ['w', 'r', 'e'] })] }));
    await apply(id);
    const thread = (await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`)).thread_id as string;
    joinThread(a.id, c.id, thread);
    const cd = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [d.id], text: 'Your view?' });
    expect(delivery(cd.message_id, d.id)).toBe('queued');
    fresh();
    expect((await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' })).status).toBe(200);
    expect(delivery(cd.message_id, d.id)).toBe('rejected');
  });

  it('recovery finds agent work left in a closed run thread whatever became of its opening question', async () => {
    const { a, c, d } = await setup();
    await mediate(c.id, d.id);
    await mediate(a.id, c.id);
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: a.id, others: [c.id, d.id] })] })).queued as string[];
    await toWindow();
    await pass();
    const r = h.sq.db.prepare('SELECT thread_id, request_id FROM hall_runs WHERE id = ?').get(run) as { thread_id: string; request_id: string };
    joinThread(a.id, c.id, r.thread_id);
    const cd = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'ask', threadId: r.thread_id, to: [d.id], text: 'Check this?' });
    // Left as a partial stop would leave it: the run ended, its question cancelled, its thread closed; c's ask still out.
    h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'canceled', ended_ms = ? WHERE id = ?").run(h.sq.now(), run);
    h.sq.db.prepare("UPDATE requests SET state = 'canceled' WHERE id = ?").run(r.request_id);
    h.sq.db.prepare('UPDATE hall_bench_threads SET open = 0, contain_until_ms = ? WHERE thread_id = ?').run(h.sq.now() + 30 * MIN, r.thread_id);
    await pass();
    expect(delivery(cd.message_id, d.id)).toBe('rejected');
  });
});

describe('QC-b6-4: an automatic check met in time is the run’s outcome, not its cap', () => {
  async function checkedLoop(o: Partial<PlanLoop>) {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf({ stop: 'check_passes', check: { kind: 'answered' }, ...o })] }));
    await apply(id);
    const thread = (await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`)).thread_id as string;
    const item = h.sq.inbox(P(a.id), { claim: true }).find((i) => i.thread_id === thread)!;
    return { a, c, thread, request: item.request!.id };
  }
  const outcome = (thread: string) => h.sq.db.prepare('SELECT end_reason, verdict FROM hall_loop_runs WHERE thread_id = ?').get(thread);

  it('answered before the deadline, the sweep only after it: checked, good', async () => {
    const { a, thread, request } = await checkedLoop({ minutes_cap: 5 });
    await later(MIN);
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: request, text: 'Here it is.' });
    await later(10 * MIN); // (the worker's own sweep may be the one that sees it: either way, after the deadline)
    runHallShape(h.sq);
    expect(outcome(thread)).toEqual({ end_reason: 'check', verdict: 'good' });
  });

  it('answered by the run’s last admitted turn (its round cap reached by it): checked, good', async () => {
    const { a, c, thread, request } = await checkedLoop({ round_cap: 1 });
    // Turn 1: the writer asks the reviewer; turn 2 (the last of 1 round × 2 members): the writer answers the owner.
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [c.id], text: 'A quick look?' });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: request, text: 'Done.' });
    expect(h.sq.db.prepare('SELECT reached_ms IS NOT NULL AS reached FROM hall_thread_caps WHERE thread_id = ?').get(thread)).toEqual({ reached: 1 });
    runHallShape(h.sq);
    expect(outcome(thread)).toEqual({ end_reason: 'check', verdict: 'good' });
  });
});

describe('QC-b6-5: a plan never has a credential echoed back from its schema errors', () => {
  it('a credential-shaped unknown key, in the document or around it: the generic reason, nothing echoed', async () => {
    const { a, c } = await setup();
    const key = `ghp_${'A1b2C3d4E5'.repeat(4).slice(0, 36)}`;
    fresh();
    const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
    const doc = { ...docOf({ nodes: nodesOf({ w: a.id, r: c.id }) }), [key]: 1 };
    const inDoc = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 });
    expect([inDoc.status, inDoc.body.message]).toEqual([400, 'Something in this plan looks like a password, key or token. Take it out: plans never hold credentials.']);
    expect(JSON.stringify(inDoc.body)).not.toContain('ghp_');
    const around = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc: docOf({ nodes: nodesOf({ w: a.id, r: c.id }) }), rev: 1, [key]: 1 });
    expect(around.status).toBe(400);
    expect(JSON.stringify(around.body)).not.toContain('ghp_');
  });
});

describe('QC-b6-6: a held bench copy never holds up the rest of an agent’s inbox', () => {
  it('an older bench copy waiting on a held vendor, a newer message from the owner: a page of one hands over the owner’s', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: a.id, others: [c.id] })] })).queued as string[];
    await toWindow();
    await pass();
    const thread = (h.sq.db.prepare('SELECT thread_id FROM hall_runs WHERE id = ?').get(run) as { thread_id: string }).thread_id;
    h.sq.inbox(P(a.id), { claim: true });
    const bench = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [c.id], text: 'Please check my draft.' });
    holdVendor(h.sq.db, 'anthropic', 'rate_limit', { now: h.sq.now() });
    h.clock.advance(1000);
    const mine = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [c.id], text: 'Unrelated: what’s on today?' });
    const page = h.sq.inbox(P(c.id), { limit: 1 });
    expect(page.map((i) => i.message_id)).toEqual([mine.message_id]);
    expect(delivery(bench.message_id, c.id)).toBe('queued');
  });
});
