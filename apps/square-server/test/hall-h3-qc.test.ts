import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { startRun } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H3, QC round h3 (QC-h3-1 to QC-h3-15; 16 is the web editor's): each test fails if its finding comes back.
// Stand-in agents only.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();

const agentNode = (id: string, agent: string) => ({ id, who: { kind: 'agent' as const, agent_id: agent } });
const ownerNode = { id: 'you', who: { kind: 'owner' as const } };
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 1, minutes_cap: 60, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });

async function agents(n: number) {
  const out: { id: string; key: string }[] = [];
  for (let i = 0; i < n; i++) out.push(await h.addAgent({ name: `Agent ${String.fromCharCode(65 + i)}`, vendor: 'openai', reachability: ['pull'] }));
  return out;
}

/** A plan holding this document; its revision after the save. */
async function create(doc: PlanDoc): Promise<{ id: string; rev: number }> {
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const saved = await h.api('PUT', `/api/v1/hall/plans/${made.body.id}`, { doc, rev: 1 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return { id: made.body.id as string, rev: saved.body.rev as number };
}
async function save(id: string, doc: PlanDoc) {
  const rev = ((await h.api('GET', `/api/v1/hall/plans/${id}`)).body as { plan: { rev: number } }).plan.rev;
  const r = await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
async function preview(id: string) {
  return h.api('GET', `/api/v1/hall/plans/${id}/preview`);
}
async function apply(id: string) {
  const pre = await preview(id);
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  return h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.body.version, digest: pre.body.digest });
}
const thrown = (fn: () => unknown): { code: string; message: string } => {
  try {
    fn();
  } catch (e) {
    return e as { code: string; message: string };
  }
  throw new Error('did not throw');
};
const runs = () => h.sq.db.prepare('SELECT * FROM hall_loop_runs ORDER BY started_ms').all() as { id: string; thread_id: string; end_reason: string | null; verdict: string | null }[];

describe('QC round h3', () => {
  it('QC-h3-1: a new conversation that would start two event loops is refused; neither starts', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [w, r1, r2] = await agents(3);
    fresh();
    const plan = await create(
      docOf({
        nodes: [agentNode('w', w!.id), agentNode('r1', r1!.id), agentNode('r2', r2!.id)],
        loops: [loopOf({ id: 'l1', members: ['w', 'r1'], reviewer: 'r1', wake: 'event' }), loopOf({ id: 'l2', label: 'Second', members: ['w', 'r2'], reviewer: 'r2', wake: 'event' })],
      }),
    );
    expect((await apply(plan.id)).status).toBe(200);
    const r = thrown(() => h.sq.submit({ sender: P(w!.id), binding: 'mcp', intent: 'ask', to: [r1!.id, r2!.id], text: 'Both drafts' }));
    expect([r.code, r.message]).toEqual(['HALL_LIMIT', expect.stringMatching(/more than one of the owner’s loops/)]);
    expect(runs()).toEqual([]);
    // One at a time still starts.
    h.sq.submit({ sender: P(w!.id), binding: 'mcp', intent: 'ask', to: [r1!.id], text: 'One draft' });
    expect(runs().length).toBe(1);
  });

  it('QC-h3-2: after a version swaps the roles, the old writer can’t accept the run it wrote; its reviewer still can', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const doc = docOf({ nodes: [ownerNode, agentNode('w', a!.id), agentNode('r', b!.id)], loops: [loopOf({ round_cap: 5 })] });
    const plan = await create(doc);
    await apply(plan.id);
    const run = await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(`${plan.id}:l1`)}/run`, {});
    const thread = run.body.thread_id as string;
    // Version 2: a reviews, b writes.
    await save(plan.id, { ...doc, loops: [loopOf({ round_cap: 5, writer: 'r', reviewer: 'w' })] });
    expect((await apply(plan.id)).status).toBe(200);
    const ca = await h.mcp(a!.key);
    expect((await h.tool(ca, 'hall_loop_accept', { thread_id: thread })).error).toBe('NOT_FOUND');
    expect((await h.tool(ca, 'hall_loop_status', { thread_id: thread })).you_are).toBe('the writer');
    const cb = await h.mcp(b!.key);
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: thread })).ended).toBe(true);
  });

  it('QC-h3-3: removing an event loop, and adding a member, need a fresh confirmation', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c] = await agents(3);
    fresh();
    const nodes = [agentNode('w', a!.id), agentNode('r', b!.id), agentNode('m', c!.id)];
    const plan = await create(docOf({ nodes, loops: [loopOf({ wake: 'event' })] }));
    await apply(plan.id);
    // Taking the event loop away lifts its caps from the writer's new conversations.
    await save(plan.id, docOf({ nodes, edges: [edge('wr', 'w', 'r')] }));
    stale();
    let r = await apply(plan.id);
    expect([r.status, r.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    fresh();
    // A run_now loop given a third member: 2 → 3 turns a round.
    await save(plan.id, docOf({ nodes, loops: [loopOf({ round_cap: 5 })] }));
    expect((await apply(plan.id)).status).toBe(200);
    await save(plan.id, docOf({ nodes, loops: [loopOf({ round_cap: 5, members: ['w', 'r', 'm'] })] }));
    stale();
    r = await apply(plan.id);
    expect([r.status, r.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
  });

  it('QC-h3-4: Undo puts back a loop it removed as it was: paused stays paused', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const nodes = [agentNode('w', a!.id), agentNode('r', b!.id)];
    const plan = await create(docOf({ nodes, loops: [loopOf()] }));
    await apply(plan.id);
    const loop = `${plan.id}:l1`;
    expect((await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/state`, { state: 'paused' })).status).toBe(200);
    await save(plan.id, docOf({ nodes, edges: [edge('wr', 'w', 'r', { checked_by: 'reviewer', autonomy: 4 })] }));
    expect((await apply(plan.id)).status).toBe(200);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_plan_loops').get()).toEqual({ n: 0 });
    stale();
    expect((await h.api('POST', `/api/v1/hall/plans/${plan.id}/undo`)).status).toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM hall_plan_loops WHERE id = ?').get(loop)).toEqual({ state: 'paused' });
  });

  it('QC-h3-5: with history failing, the owner still stops a run, and a loop still steps down', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [ownerNode, agentNode('w', a!.id), agentNode('r', b!.id)], loops: [loopOf({ round_cap: 5 })] }));
    await apply(plan.id);
    const loop = encodeURIComponent(`${plan.id}:l1`);
    await h.api('POST', `/api/v1/hall/loops/${loop}/run`, {});
    const first = runs()[0]!;
    // One failed run already; history goes down.
    h.sq.db.prepare('UPDATE hall_loop_runs SET verdict = ? WHERE id = ?').run('failed', first.id);
    const journal = h.sq.journal as unknown as { append: (e: unknown) => void };
    const append = journal.append;
    journal.append = () => {
      throw new Error('history is down');
    };
    try {
      const r = await h.api('POST', `/api/v1/hall/loop-runs/${first.id}/end`, { how: 'stop' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(h.sq.db.prepare('SELECT ended_ms IS NOT NULL AS ended FROM hall_loop_runs WHERE id = ?').get(first.id)).toEqual({ ended: 1 });
      expect(h.sq.db.prepare('SELECT closed_ms IS NOT NULL AS closed FROM hall_thread_caps WHERE ref_id = ?').get(first.id)).toEqual({ closed: 1 });
      // The worker ends a second run at its time cap: 2 failed in 5, so the loop pauses, history or not.
      h.sq.db.prepare("INSERT INTO hall_loop_runs (id, loop_id, plan_id, thread_id, writer_id, reviewer_id, members, stop, started_by, started_ms) VALUES ('hlr_x', ?, ?, 'thr_x', ?, ?, '[]', 'reviewer_accepts', 'owner', ?)").run(`${plan.id}:l1`, plan.id, a!.id, b!.id, h.sq.now());
      h.sq.db.prepare("INSERT INTO hall_thread_caps (thread_id, kind, ref_id, turns_allowed, turns_used, deadline_ms) VALUES ('thr_x', 'loop', 'hlr_x', 10, 0, ?)").run(h.sq.now() - 1);
      await h.worker.hallShape();
      expect(h.sq.db.prepare('SELECT state FROM hall_plan_loops').get()).toEqual({ state: 'paused' });
      expect(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'unlogged_controls'").pluck().get())).toBeGreaterThan(0);
    } finally {
      journal.append = append;
    }
  });

  it('QC-h3-6: a run starts only while the Hall is on and the Square isn’t paused, as they are inside its transaction', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [ownerNode, agentNode('w', a!.id), agentNode('r', b!.id)], loops: [loopOf({ round_cap: 5 })] }));
    await apply(plan.id);
    const loop = `${plan.id}:l1`;
    const messages = () => (h.sq.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
    const before = messages();
    // The Hall switched off after the request passed the router.
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    expect(thrown(() => startRun(h.sq, owner(), loop, { by: 'owner' })).code).toBe('NOT_FOUND');
    fresh();
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: true })).status).toBe(200);
    // Paused by the other process after this one looked.
    h.sq.setPaused(owner(), true);
    const real = h.sq.paused.bind(h.sq);
    let calls = 0;
    h.sq.paused = () => (calls++ === 0 ? false : real());
    expect(thrown(() => startRun(h.sq, owner(), loop, { by: 'owner' })).code).toBe('PAUSED');
    expect(messages()).toBe(before);
    expect(runs()).toEqual([]);
  });

  it('QC-h3-7: Undo that would take back a pair another active plan holds is refused', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c, d] = await agents(4);
    fresh();
    const nodes = [agentNode('a', a!.id), agentNode('b', b!.id), agentNode('c', c!.id), agentNode('d', d!.id)];
    const p = await create(docOf({ nodes, edges: [edge('ab', 'a', 'b', { daily_cap: 3 }), edge('cd', 'c', 'd')] }));
    await apply(p.id);
    await save(p.id, docOf({ nodes, edges: [edge('cd', 'c', 'd')] }));
    expect((await apply(p.id)).status).toBe(200);
    const q = await create(docOf({ name: 'Other', nodes: [agentNode('a', a!.id), agentNode('b', b!.id)], edges: [edge('ab', 'a', 'b')] }));
    expect((await apply(q.id)).status).toBe(200);
    const detail = (await h.api('GET', `/api/v1/hall/plans/${p.id}`)).body as { undo: { blocked: string } };
    expect(detail.undo.blocked).toMatch(/the active plan “Other” sets now/);
    const undo = await h.api('POST', `/api/v1/hall/plans/${p.id}/undo`);
    expect([undo.status, undo.body.error]).toEqual([409, 'CONFLICT']);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_edge_caps').get()).toEqual({ n: 0 });
  });

  it('QC-h3-8: a run at its round cap can’t be accepted; it ends as a cap', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [ownerNode, agentNode('w', a!.id), agentNode('r', b!.id)], loops: [loopOf({ round_cap: 1 })] }));
    await apply(plan.id);
    const run = await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(`${plan.id}:l1`)}/run`, {});
    const thread = run.body.thread_id as string;
    h.sq.inbox(P(a!.id), { claim: true });
    const q = h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [b!.id], text: 'Please review.' });
    h.sq.inbox(P(b!.id), { claim: true });
    h.sq.submit({ sender: P(b!.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Reviewed.' });
    const out = await h.tool(await h.mcp(b!.key), 'hall_loop_accept', { thread_id: thread });
    expect([out.error, out.message]).toEqual(['CONFLICT', expect.stringMatching(/reached its round cap before it was accepted/)]);
    expect(runs().map((r) => [r.end_reason, r.verdict])).toEqual([['round_cap', 'failed']]);
  });

  it('QC-h3-9: the version in force can’t be applied again; Undo still has its record', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [agentNode('a', a!.id), agentNode('b', b!.id)], edges: [edge('ab', 'a', 'b', { autonomy: 1 })] }));
    const pre = (await preview(plan.id)).body;
    expect((await h.api('POST', `/api/v1/hall/plans/${plan.id}/apply`, { version: pre.version, digest: pre.digest })).status).toBe(200);
    // A duplicate submission of the same confirmation.
    const again = await h.api('POST', `/api/v1/hall/plans/${plan.id}/apply`, { version: pre.version, digest: pre.digest });
    expect([again.status, again.body.error]).toEqual([409, 'CONFLICT']);
    expect((await preview(plan.id)).status).toBe(409);
    const v = h.sq.db.prepare('SELECT replaced_version, changes FROM hall_plan_versions WHERE plan_id = ? AND version = 1').get(plan.id) as { replaced_version: number | null; changes: string };
    expect(v.replaced_version).toBeNull();
    // a → b, and the way back (a question's answer travels back).
    expect(JSON.parse(v.changes).length).toBe(2);
    expect((await h.api('POST', `/api/v1/hall/plans/${plan.id}/undo`)).status).toBe(200);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM relationships WHERE from_id = ?').get(a!.id)).toEqual({ n: 0 });
  });

  it('QC-h3-10: a save from an older revision is refused, never silently overwrites', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    const doc = docOf({ nodes: [agentNode('a', a!.id), agentNode('b', b!.id)], edges: [edge('ab', 'a', 'b')] });
    const plan = await create(doc);
    // Two tabs loaded the same revision.
    const first = await h.api('PUT', `/api/v1/hall/plans/${plan.id}`, { doc: { ...doc, name: 'From tab one' }, rev: plan.rev });
    expect(first.status).toBe(200);
    expect(first.body.rev).toBe(plan.rev + 1);
    const second = await h.api('PUT', `/api/v1/hall/plans/${plan.id}`, { doc: { ...doc, name: 'From tab two' }, rev: plan.rev });
    expect([second.status, second.body.error]).toEqual([409, 'CONFLICT']);
    expect(((await h.api('GET', `/api/v1/hall/plans/${plan.id}`)).body as { doc: { name: string } }).doc.name).toBe('From tab one');
  });

  it('QC-h3-11: a loop’s preview names every field that changes (step-down, brief, stop condition)', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const nodes = [agentNode('w', a!.id), agentNode('r', b!.id)];
    const plan = await create(docOf({ nodes, loops: [loopOf({ round_cap: 3 })] }));
    await apply(plan.id);
    await save(plan.id, docOf({ nodes, loops: [loopOf({ round_cap: 3, step_down: false, brief: 'Review the pricing page copy.', stop: 'owner_done' })] }));
    const change = ((await preview(plan.id)).body.changes as { kind: string; before: string; after: string; widens: boolean }[]).find((c) => c.kind === 'loop')!;
    expect(change.before).toMatch(/pauses itself after 2 failed runs in 5/);
    expect(change.after).toMatch(/never pauses itself/);
    expect(change.after).toMatch(/its brief: “Review the pricing page copy\.”/);
    expect(change.before).toMatch(/it ends when the reviewer accepts/);
    expect(change.after).toMatch(/it ends when you say it is done/);
    // Fields that didn't change aren't repeated.
    expect(change.after).not.toMatch(/rounds/);
    expect(change.widens).toBe(true);
  });

  it('QC-h3-12: a hand-off’s records from a project the connection doesn’t list show as drift', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [agentNode('a', a!.id), agentNode('b', b!.id)], edges: [edge('ab', 'a', 'b', { kind: 'transfer', context: { thread: 'all', projects: ['Launch'] } })] }));
    await apply(plan.id);
    const m = h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', to: [b!.id], text: 'Here is the work.' });
    const inLaunch = `rec_${'a'.repeat(26)}`;
    const outside = `rec_${'b'.repeat(26)}`;
    h.sq.db.prepare('INSERT INTO message_handoffs (message_id, sender_id, receiver_id, thread_id, record_ids, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(m.message_id, a!.id, b!.id, m.thread_id, JSON.stringify([inLaunch, outside]), new Date(h.sq.now()).toISOString());
    // TensorBank (a stand-in): each record's own project.
    const asked: string[] = [];
    (h.sq as unknown as { bank: unknown }).bank = {
      admin: async (_m: string, p: string) => {
        asked.push(p);
        return { status: 200, body: { record: { project: p.includes(inLaunch) ? 'Launch' : 'Payroll' } } };
      },
    };
    const d = (await h.api('GET', `/api/v1/hall/plans/${plan.id}`)).body as { drift: { kind: string; says: string }[]; drift_unread: boolean };
    expect(d.drift.filter((x) => x.kind === 'outside_project').map((x) => x.says)).toEqual([expect.stringMatching(/1 record from the TensorBank project “Payroll”.*lists only “Launch”/)]);
    expect(d.drift_unread).toBe(false);
    expect(asked.length).toBe(2);
    // TensorBank unreadable: said, not hidden.
    (h.sq as unknown as { bank: unknown }).bank = { admin: async () => ({ status: 503, body: {} }) };
    expect((await h.api('GET', `/api/v1/hall/plans/${plan.id}`)).body.drift_unread).toBe(true);
  });

  it('QC-h3-13: finding a loop’s run going now uses its own index, not the loop’s history', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const plan = h.sq.db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM hall_loop_runs WHERE loop_id = ? AND ended_ms IS NULL').all('x') as { detail: string }[];
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/hall_loop_runs_open/);
  });

  it('QC-h3-14: after Undo, the plan offers its preview again', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [agentNode('a', a!.id), agentNode('b', b!.id)], edges: [edge('ab', 'a', 'b', { autonomy: 1 })] }));
    await apply(plan.id);
    await h.api('POST', `/api/v1/hall/plans/${plan.id}/undo`);
    const d = (await h.api('GET', `/api/v1/hall/plans/${plan.id}`)).body as { plan: { state: string }; preview_error: unknown; preview: unknown };
    expect(d.plan.state).toBe('draft');
    expect(d.preview_error).toBeNull();
    expect(d.preview).toMatchObject({ version: 1, changes: expect.arrayContaining([expect.objectContaining({ kind: 'pair_mode' })]) });
    expect((await apply(plan.id)).status).toBe(200);
  });

  it('QC-h3-15: every run in the log can be opened: paged, and each on its own', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    fresh();
    const plan = await create(docOf({ nodes: [agentNode('w', a!.id), agentNode('r', b!.id)], loops: [loopOf()] }));
    await apply(plan.id);
    const loop = `${plan.id}:l1`;
    const ins = h.sq.db.prepare("INSERT INTO hall_loop_runs (id, loop_id, plan_id, thread_id, writer_id, reviewer_id, members, stop, started_by, started_ms, ended_ms, end_reason, verdict) VALUES (?, ?, ?, ?, ?, ?, ?, 'reviewer_accepts', 'owner', ?, ?, 'accepted', 'good')");
    for (let i = 0; i < 13; i++) ins.run(`hlr_${String(i).padStart(26, '0')}`, loop, plan.id, `thr_${i}`, a!.id, b!.id, JSON.stringify([a!.id, b!.id]), 1_000_000 + i * 1000, 1_000_500 + i * 1000);
    const d = (await h.api('GET', `/api/v1/hall/plans/${plan.id}`)).body as { loops: { runs: { id: string }[]; runs_next: string | null }[] };
    expect(d.loops[0]!.runs.length).toBe(10);
    expect(d.loops[0]!.runs_next).toBeTruthy();
    const page = await h.api('GET', `/api/v1/hall/loops/${encodeURIComponent(loop)}/runs?before=${encodeURIComponent(d.loops[0]!.runs_next!)}`);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const seen = [...d.loops[0]!.runs, ...(page.body.runs as { id: string }[])].map((r) => r.id);
    expect(new Set(seen).size).toBe(13);
    expect(page.body.next).toBeNull();
    const one = await h.api('GET', `/api/v1/hall/loop-runs/hlr_${'0'.repeat(26)}`);
    expect(one.status).toBe(200);
    expect(one.body.run).toMatchObject({ loop_label: 'Draft and review', end_reason: 'accepted', writer: { id: a!.id }, reviewer: { id: b!.id } });
    expect((await h.api('GET', `/api/v1/hall/loop-runs/hlr_nothing`)).status).toBe(404);
  });
});
