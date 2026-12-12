import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { decideEffect } from '../src/connections/connections.js';
import { sendHandoff } from '../src/handoffs.js';
import { budgetMeter } from '../src/hall/budget.js';
import { benchContainUse } from '../src/hall/bench/contain.js';
import { parseJudge } from '../src/hall/bench/judge.js';
import { RUN_PREFACE, runBenchPass } from '../src/hall/bench/runs.js';
import { HALL_BENCH_TABLES } from '../src/hall/bench/schema.js';
import { BENCH_HOLD_REASON, BENCH_SIDE_HOLD_REASON, benchSendCheck } from '../src/hall/bench/sendcheck.js';
import { createWork } from '../src/work/work.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H4 (Prove): tasks and "Add to bench" (AC-H22), runs (AC-H23, AC-H24), containment (AC-H25,
// H-7), TensorBank saves listed with S7's Undo (AC-H26), the budget through the loop (AC-H27, AC-H29, AC-H32), the judge
// (AC-H31), the failure list and heat map, "good at", history, export and restore. Stand-in agents only: pull agents
// driven through the Square's own functions; no real agent runs and no budget is spent.

let h: Harness;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
/** Time passes on the Square's clock, and history is sealed and shipped as the worker does. */
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};
/** To 02:00 UTC (the owner's zone is UTC here): inside the night window. */
async function toWindow() {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0, 0);
  if (t <= now) t += 86_400_000;
  await later(t - now);
}
/** To 12:00 UTC: outside it. */
async function toDay() {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0);
  if (t <= now) t += 86_400_000;
  await later(t - now);
}
const pass = async () => {
  await h.worker.maintain();
  return runBenchPass(h.sq);
};

async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
  return { a, b, c };
}

async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'Summarise the week', instruction: 'Summarise what happened this week in three lines.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
async function queue(taskIds: string[], times = 1): Promise<string[]> {
  const r = await h.api('POST', '/api/v1/hall/runs', { task_ids: taskIds, times });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.queued as string[];
}
const run = (id: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as { state: string; end_reason: string | null; verdict: string | null; thread_id: string | null; request_id: string | null; ask_message_id: string | null; budget_entry_id: string | null; turns: number };
/** The entry agent reads its inbox (the request is delivered) and answers. */
function answer(agentId: string, requestId: string, text = 'Three lines: shipped, tested, planned.') {
  h.sq.inbox(P(agentId), { claim: true });
  return h.sq.submit({ sender: P(agentId), binding: 'mcp', intent: 'reply', requestId, text });
}
const refused = (fn: () => unknown, code: string) => {
  try {
    fn();
  } catch (e) {
    expect(isSquareError(e) && e.code).toBe(code);
    return (e as Error).message;
  }
  throw new Error('not refused');
};

describe('AC-H22: "Add to bench" makes a draft task from its opening instruction', () => {
  it('from a conversation, a hand-off and a work item, with the likely agent; screened; in history', async () => {
    const { a, b } = await setup();
    const t = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [a.id], title: 'Weekly notes', text: 'Summarise the week for me. My password is hunter2hunter2!' });
    h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'reply', threadId: t.thread_id, text: 'And keep it short.' });
    const fromThread = await h.api('POST', '/api/v1/hall/tasks/from', { kind: 'thread', id: t.thread_id });
    expect(fromThread.status).toBe(200);
    const d = fromThread.body.task as { title: string; instruction: string; entry: { id: string }; state: string; source: { kind: string }; checks: { kind: string }[] };
    expect(d).toMatchObject({ title: 'Weekly notes', state: 'draft', entry: { id: a.id }, source: { kind: 'thread' }, checks: [{ kind: 'answered' }] });
    expect(d.instruction).toMatch(/^Summarise the week for me\./);
    expect(d.instruction).not.toContain('And keep it short');

    const hand = sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'Review the release plan and say what is missing.' });
    const fromHandoff = await h.api('POST', '/api/v1/hall/tasks/from', { kind: 'handoff', id: hand.message_id });
    expect(fromHandoff.body.task).toMatchObject({ entry: { id: b.id }, source: { kind: 'handoff' } });
    expect((fromHandoff.body.task as { instruction: string }).instruction).toContain('Review the release plan');

    const w = createWork(h.sq, owner(), { title: 'Write the changelog', goal: 'A changelog for 0.4.', criteria: ['Every change listed', 'Plain words'], assignee_id: b.id });
    const fromWork = await h.api('POST', '/api/v1/hall/tasks/from', { kind: 'work', id: w.id });
    expect(fromWork.body.task).toMatchObject({ title: 'Write the changelog', entry: { id: b.id }, source: { kind: 'work' } });
    expect((fromWork.body.task as { instruction: string }).instruction).toMatch(/A changelog for 0\.4\.[\s\S]*- Every change listed/);

    // The owner's own words are refused when they look like a credential (H-5).
    const bad = await h.api('POST', '/api/v1/hall/tasks', { title: 'x', instruction: 'Use the key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA to call it.' });
    expect([bad.status, bad.body.error]).toEqual([400, 'INVALID_REQUEST']);
    // A ready task needs its agent; a guest can't be one.
    expect((await h.api('POST', '/api/v1/hall/tasks', { title: 'x', instruction: 'y', state: 'ready', entry_id: null })).status).toBe(400);
    const events = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).filter((e) => e.type === 'hall.task_saved');
    expect(events.length).toBe(3);
  });
});

describe('AC-H23, AC-H27: a run opens a marked thread overnight, asks the entry agent, and ends when it answers', () => {
  it('outside the window nothing starts; inside, the run is asked, answered, checked and passed', async () => {
    const { a } = await setup();
    const id = await task({ entry_id: a.id, checks: [{ kind: 'answered' }, { kind: 'no_outside' }, { kind: 'turns_at_most', turns: 3 }], skill: 'Summaries' });
    const [rid] = await queue([id]);
    await toDay();
    expect(await pass()).toMatchObject({ started: 0 });
    expect(run(rid!).state).toBe('queued');
    await toWindow();
    expect(await pass()).toMatchObject({ started: 1 });
    const r = run(rid!);
    expect(r.state).toBe('running');
    // The thread is marked, opens with the fixed line, and asks the entry agent; the budget entry is the run's.
    const title = (h.sq.db.prepare('SELECT title FROM threads WHERE id = ?').get(r.thread_id) as { title: string }).title;
    expect(title).toBe('Test run: Summarise the week');
    const body = (h.sq.db.prepare('SELECT body FROM message_versions WHERE message_id = ?').get(r.ask_message_id) as { body: string }).body;
    expect(body.startsWith(RUN_PREFACE)).toBe(true);
    expect(h.sq.db.prepare('SELECT recipient_id FROM deliveries WHERE message_id = ?').all(r.ask_message_id)).toEqual([{ recipient_id: a.id }]);
    expect(budgetMeter(h.sq.db, h.sq.now()).runs.tonight).toBe(1);
    expect(h.sq.db.prepare('SELECT ref FROM hall_budget_entries WHERE id = ?').get(r.budget_entry_id)).toEqual({ ref: rid });
    answer(a.id, r.request_id!);
    expect(await pass()).toMatchObject({ ended: 1 });
    expect(run(rid!)).toMatchObject({ state: 'ended', end_reason: 'answered', verdict: 'pass', turns: 1 });
    const page = (await h.api('GET', `/api/v1/hall/runs/${rid}`)).body as { grades: { checks: { verdict: string; words: string }[] } };
    expect(page.grades.checks.map((c) => c.verdict)).toEqual(['pass', 'pass', 'pass']);
    // The closed thread takes no more from the agent; the owner is still heard.
    refused(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', threadId: r.thread_id!, text: 'One more thing' }), 'HALL_LIMIT');
    expect(h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'reply', threadId: r.thread_id!, text: 'Thanks' }).message_id).toBeTruthy();
    // "Good at": one try, one pass, from the bench.
    expect((await h.api('GET', '/api/v1/hall/notes')).body.notes).toEqual([{ agent: { id: a.id, name: 'Codex', vendor: 'openai' }, skill: 'summaries', source: 'bench', tries: 1, passes: 1, since: null }]);
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['hall.runs_queued', 'hall.run_started', 'hall.run_ended']));
  });
});

describe('AC-H24: a run is cut off at 15 turns or 20 minutes', () => {
  it('the 16th agent turn is refused in plain words; the run is cut off, fails and lands on the failure list', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    h.sq.inbox(P(a.id), { claim: true });
    for (let i = 1; i <= 15; i++) {
      h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', threadId: r.thread_id!, to: [h.sq.ownerId()], text: `Still thinking, step ${i}` });
      if (i % 10 === 0) await later(61_000);
    }
    const why = refused(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', threadId: r.thread_id!, to: [h.sq.ownerId()], text: 'Step 16' }), 'HALL_LIMIT');
    expect(why).toMatch(/used its 15 agent turns/);
    // The owner's own message still goes through.
    expect(h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'reply', threadId: r.thread_id!, text: 'Wrap up' }).message_id).toBeTruthy();
    await pass();
    expect(run(rid!)).toMatchObject({ state: 'ended', end_reason: 'cut_off_turns', verdict: 'fail', turns: 15 });
    const f = (await h.api('GET', '/api/v1/hall/failures')).body as { failures: { run_id: string; agent: { id: string }; category: string | null }[] };
    expect(f.failures).toMatchObject([{ run_id: rid, agent: { id: a.id }, category: null }]);
    // The question was withdrawn with the run.
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(r.request_id) as { state: string }).state).toBe('canceled');
  });

  it('at 20 minutes: cut off once picked up; "not picked up" (and refunded) when never delivered', async () => {
    const { a, b } = await setup();
    const [r1] = await queue([await task({ entry_id: a.id })]);
    const [r2] = await queue([await task({ entry_id: b.id, title: 'Another' })]);
    await toWindow();
    expect(await pass()).toMatchObject({ started: 2 });
    expect(budgetMeter(h.sq.db, h.sq.now()).runs.tonight).toBe(2);
    h.sq.inbox(P(a.id), { claim: true });
    await later(19 * 60_000);
    expect(await pass()).toMatchObject({ ended: 0 });
    await later(61_000);
    expect(await pass()).toMatchObject({ ended: 2 });
    expect(run(r1!)).toMatchObject({ end_reason: 'cut_off_time', verdict: 'fail' });
    expect(run(r2!)).toMatchObject({ end_reason: 'not_picked_up', verdict: null });
    expect(budgetMeter(h.sq.db, h.sq.now()).runs.tonight).toBe(1);
    expect(h.sq.db.prepare('SELECT 1 FROM hall_budget_entries WHERE id = ?').get(run(r2!).budget_entry_id)).toBeUndefined();
  });
});

describe('AC-H25, H-7: a run causes nothing outside its members', () => {
  it('a message to an outsider is held, can’t be released, and is discarded; elsewhere it waits for the owner', async () => {
    const { a, b, c } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id, others: [b.id], checks: [{ kind: 'no_outside' }, { kind: 'handoff_returned', agent_id: b.id }] })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    h.sq.inbox(P(a.id), { claim: true });
    // A member is reached as usual; an outsider's copy is held with the bench reason.
    const inside = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: r.thread_id!, to: [b.id, c.id], text: 'Can you both check this?' });
    // (Claude's copy may be held by the Square's own mediation between vendors, never for the bench.)
    expect(inside.deliveries.find((d) => d.recipient_id === b.id)!.reason ?? '').not.toContain('TensorHall');
    expect(inside.deliveries.find((d) => d.recipient_id === c.id)!.state).toBe('held');
    expect(inside.deliveries.find((d) => d.recipient_id === c.id)!.reason).toBe(`${BENCH_HOLD_REASON}.`);
    await expect(h.sq.release(owner(), inside.message_id, { versionId: (h.sq.db.prepare('SELECT id FROM message_versions WHERE message_id = ?').get(inside.message_id) as { id: string }).id })).rejects.toThrow(/never delivered/);
    // Somewhere else, while in the run: held for the owner (who may release it).
    const side = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Unrelated question' });
    expect(side.deliveries[0]).toMatchObject({ state: 'held', reason: `${BENCH_SIDE_HOLD_REASON}.` });
    // The owner is never held.
    const toOwner = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [h.sq.ownerId()], text: 'A question for you' });
    expect(toOwner.deliveries[0]!.state).toBe('delivered');
    // A hand-off to a member, returned.
    const hand = sendHandoff(h.sq, P(a.id), { to: b.id, goal: 'Check the numbers.' });
    expect(hand.thread_id).not.toBe(r.thread_id);
    answer(a.id, r.request_id!);
    await pass();
    expect(run(rid!)).toMatchObject({ end_reason: 'answered' });
    // The outsider's copy was rejected at the end; the side message still waits for the owner.
    expect((h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(inside.message_id, c.id) as { state: string }).state).toBe('rejected');
    expect((h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(side.message_id) as { state: string }).state).toBe('held');
    // no_outside failed (a copy was addressed to an outsider); handoff_returned failed (the hand-off was elsewhere).
    const page = (await h.api('GET', `/api/v1/hall/runs/${rid}`)).body as { grades: { checks: { verdict: string }[] }; contained: { outside_copies: number } };
    expect(page.grades.checks.map((x) => x.verdict)).toEqual(['fail', 'fail']);
    expect(page.contained.outside_copies).toBe(1);
  });

  it('a change through a connection is never executed, and can never be approved; a model call is refused (AC-H32)', async () => {
    const { a } = await setup();
    let writes = 0;
    const app = express();
    app.all('/*splat', (req, res) => {
      if (req.method !== 'GET') writes++;
      res.set('etag', '"v1"').json({ ok: true });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    closers.push(() => new Promise((r) => server.close(() => r())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const made = await h.api('POST', '/api/v1/connections', { provider: 'api', name: 'Docs API', config: { base_url: `${base}/api`, targets: [{ name: 'docs', path_prefix: '/docs', writable: true }] }, capabilities: { read: 'on', write: 'held' }, agents: [a.id] });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const cid = (made.body.connection as { id: string }).id;
    expect((await h.api('POST', `/api/v1/connections/${cid}/test`)).status).toBe(200);
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const m = await h.mcp(a.key);
    const out = await h.tool(m, 'square_use', { connection: cid, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'x' } } });
    // Normally held for the owner to approve; in a run, recorded already ended: it can never be carried out.
    expect(out).toMatchObject({ status: 'canceled' });
    expect(writes).toBe(0);
    const e = h.sq.db.prepare('SELECT status, note, args_hash FROM effects WHERE id = ?').get(out.effect_id) as { status: string; note: string; args_hash: string };
    expect(e.status).toBe('canceled');
    await expect(decideEffect(h.sq, owner(), out.effect_id as string, { approve: true, args_hash: e.args_hash })).rejects.toThrow(/already canceled/);
    // A read is not a change: allowed.
    expect((await h.tool(m, 'square_use', { connection: cid, op: 'api.get', args: { target: 'docs', path: '/docs/1' } })).etag).toBe('"v1"');
    // A model call by a member is refused (nothing costs dollars).
    expect(() => benchContainUse(h.sq, P(a.id), { id: cid, provider: 'model' }, 'model.call', {}, false, () => '')).toThrow(/could cost dollars/);
    const page = (await h.api('GET', `/api/v1/hall/runs/${rid}`)).body as { contained: { effects: { op: string }[] } };
    expect(page.contained.effects.map((x) => x.op)).toEqual(['api.write']);
    // After the run (and its half hour of containment: QC-h4-4), the agent's changes are held for the owner again.
    answer(a.id, run(rid!).request_id!);
    await pass();
    // Still contained just after it ended (work it was given can't act outside), then not.
    expect(await h.tool(m, 'square_use', { connection: cid, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'z' } } })).toMatchObject({ status: 'canceled' });
    await later(31 * 60_000);
    expect(await h.tool(m, 'square_use', { connection: cid, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'y' } } })).toMatchObject({ status: 'held' });
    expect(writes).toBe(0);
  });

  it('the send check does nothing with no run, and nothing to the owner’s own messages', async () => {
    const { a, b } = await setup();
    expect(benchSendCheck(h.sq.db, P(a.id), null, [P(b.id)], h.sq.now()).hold.size).toBe(0);
    expect(benchSendCheck(h.sq.db, owner(), null, [P(b.id)], h.sq.now()).hold.size).toBe(0);
    const s = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Plain question' });
    expect(s.deliveries[0]!.reason ?? '').not.toContain('TensorHall');
  });
});

describe('AC-H26: TensorBank saves made during a run are listed, with S7’s Undo', () => {
  it('lists the members’ saves inside the run’s time, and Undo archives one', async () => {
    const { a, b } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const started = h.sq.now();
    const recs: Record<string, { lifecycle_state: string }> = { rec_00000000000000000000000001: { lifecycle_state: 'active' }, rec_00000000000000000000000002: { lifecycle_state: 'active' } };
    const audit = [
      { id: 3, at: new Date(started + 60_000).toISOString(), actor: a.id, action: 'memory.save', target: 'rec_00000000000000000000000001', outcome: 'ok', detail: {} },
      { id: 2, at: new Date(started + 30_000).toISOString(), actor: b.id, action: 'memory.save', target: 'rec_00000000000000000000000002', outcome: 'ok', detail: {} },
      { id: 1, at: new Date(started - 3_600_000).toISOString(), actor: a.id, action: 'memory.save', target: 'rec_00000000000000000000000002', outcome: 'ok', detail: {} },
    ];
    (h.sq as unknown as { bank: unknown }).bank = {
      admin: async (method: string, p: string, body?: unknown) => {
        const u = new URL(p, 'http://bank');
        if (method === 'GET' && u.pathname === '/audit') {
          const before = Number(u.searchParams.get('before') ?? Infinity);
          return { status: 200, body: { events: audit.filter((x) => x.id < before).slice(0, Number(u.searchParams.get('limit'))) } };
        }
        const rec = u.pathname.match(/^\/records\/([^/]+)(\/lifecycle)?$/);
        if (rec && recs[rec[1]!]) {
          if (method === 'POST' && rec[2]) {
            recs[rec[1]!]!.lifecycle_state = (body as { state: string }).state;
            return { status: 200, body: {} };
          }
          return { status: 200, body: { record: { title: 'Notes', lifecycle_state: recs[rec[1]!]!.lifecycle_state, current_revision_id: 'rv1', origin_principal_id: audit.find((x) => x.target === rec[1])!.actor }, revisions: [{ id: 'rv1', seq: 1 }] } };
        }
        return { status: 404, body: {} };
      },
    };
    const saves = (await h.api('GET', `/api/v1/hall/runs/${rid}/saves`)).body as { available: boolean; saves: { key: string; agent: { id: string }; undo: string }[] };
    // Codex's save during the run; not Claude's (not a member), nor Codex's from before it.
    expect(saves).toMatchObject({ available: true, saves: [{ key: 'bank:3', agent: { id: a.id }, undo: 'possible' }] });
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: 'bank:3' })).status).toBe(200);
    expect(recs.rec_00000000000000000000000001!.lifecycle_state).toBe('archived');
  });
});

describe('AC-H27, AC-H29: the budget through the loop', () => {
  it('the 11th run for one vendor waits for another night', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) {
      const ag = await h.addAgent({ name: `Bot${i}`, vendor: 'openai', reachability: ['pull'] });
      ids.push(await task({ entry_id: ag.id, title: `Task ${i}` }));
    }
    const runs = await queue(ids);
    await toWindow();
    expect(await pass()).toMatchObject({ started: 10 });
    expect(await pass()).toMatchObject({ started: 0 });
    expect(run(runs[10]!).state).toBe('queued');
    expect(budgetMeter(h.sq.db, h.sq.now()).vendors).toEqual([{ vendor: 'openai', tonight: 10, per_vendor_night: 10 }]);
  });

  it('a push answered HTTP 429 pauses that vendor until the next night and refunds the run', async () => {
    const { a } = await setup();
    const t = await task({ entry_id: a.id });
    const [r1, r2] = await queue([t], 2);
    await toWindow();
    expect(await pass()).toMatchObject({ started: 1 });
    const r = run(r1!);
    h.sq.markPushFailed({ message_id: r.ask_message_id!, recipient_id: a.id, attempts: 0 }, 'The agent answered HTTP 429.');
    await pass();
    expect(run(r1!)).toMatchObject({ state: 'ended', end_reason: 'not_picked_up' });
    expect(budgetMeter(h.sq.db, h.sq.now())).toMatchObject({ runs: { tonight: 0 }, holds: [{ vendor: 'openai', reason: 'rate_limit' }] });
    expect(run(r2!).state).toBe('queued');
    await pass();
    expect(run(r2!).state).toBe('queued');
  });
});

describe('AC-H31: the judge', () => {
  it('is never the agent under test; grades from a PASS/FAIL first line only; its agreement with the owner is shown', async () => {
    const { a, b } = await setup();
    // The agent under test as judge: no judging.
    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: a.id })).status).toBe(200);
    const t = await task({ entry_id: a.id, checks: [], good_result: 'Three short lines.' });
    const [r1] = await queue([t]);
    await toWindow();
    await pass();
    answer(a.id, run(r1!).request_id!);
    await pass();
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_judgings').get()).toEqual({ n: 0 });
    expect(run(r1!).verdict).toBeNull();

    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b.id })).status).toBe(200);
    const [r2, r3] = await queue([t], 2);
    await pass();
    answer(a.id, run(r2!).request_id!);
    await pass(); // ends r2, queues and asks the judge, starts r3
    const j = h.sq.db.prepare('SELECT * FROM hall_judgings WHERE run_id = ?').get(r2) as { state: string; thread_id: string; request_id: string };
    expect(j.state).toBe('asked');
    const ask = h.sq.db.prepare('SELECT v.body FROM requests r JOIN message_versions v ON v.message_id = r.message_id WHERE r.id = ?').get(j.request_id) as { body: string };
    expect(ask.body).toContain('Three lines: shipped, tested, planned.');
    expect(ask.body).toContain('Three short lines.');
    // The judging thread is contained too: the judge can't reach an outsider from it.
    h.sq.inbox(P(b.id), { claim: true });
    expect(h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', threadId: j.thread_id, to: [a.id], text: 'Psst' }).deliveries[0]!.reason).toBe(`${BENCH_HOLD_REASON}.`);
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: j.request_id, text: 'PASS\nIt has three lines. The token is sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    await pass();
    expect(run(r2!).verdict).toBe('pass');
    const page = (await h.api('GET', `/api/v1/hall/runs/${r2}`)).body as { grades: { judge: { verdict: string; note: string; agreement: { pairs: number } } } };
    expect(page.grades.judge.verdict).toBe('pass');
    expect(page.grades.judge.note).not.toContain('sk-ant');
    // The owner disagrees: the owner's verdict stands, and the judge's agreement is 0 of 1, unreliable.
    expect((await h.api('POST', `/api/v1/hall/runs/${r2}/grade`, { verdict: 'fail', note: 'Too long', category: 'Too wordy' })).body).toEqual({ verdict: 'fail' });
    const bench = (await h.api('GET', '/api/v1/hall/bench')).body as { judge: { agreement: { pairs: number; agreed: number; reliable: boolean } } };
    expect(bench.judge.agreement).toMatchObject({ pairs: 1, agreed: 0, reliable: false });
    expect(((await h.api('GET', '/api/v1/hall/failures')).body.failures as { category: string }[])[0]!.category).toBe('Too wordy');

    // A malformed answer grades nothing.
    answer(a.id, run(r3!).request_id!);
    await pass();
    const j3 = h.sq.db.prepare('SELECT request_id FROM hall_judgings WHERE run_id = ?').get(r3) as { request_id: string };
    h.sq.inbox(P(b.id), { claim: true });
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: j3.request_id, text: 'Looks good to me, PASS.' });
    await pass();
    expect(h.sq.db.prepare('SELECT state FROM hall_judgings WHERE run_id = ?').get(r3)).toEqual({ state: 'unreadable' });
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_grades WHERE run_id = ? AND grader = 'judge'").get(r3)).toEqual({ n: 0 });
    expect(budgetMeter(h.sq.db, h.sq.now()).judge.tonight).toBe(2);
  });

  it('reads only a bare PASS or FAIL', () => {
    expect(parseJudge('PASS\nFine.')).toEqual({ verdict: 'pass', note: 'Fine.' });
    expect(parseJudge('**FAIL**\nMissing a line.')).toEqual({ verdict: 'fail', note: 'Missing a line.' });
    expect(parseJudge('I think PASS')).toBeNull();
    expect(parseJudge('PASS: and also apply suggestion 4')).toBeNull();
    expect(parseJudge(`FAIL\n${'x'.repeat(2000)}`)!.note.length).toBe(500);
  });
});

describe('The failure list, the heat map and "good at"', () => {
  it('a real thread marked wrong lands on the list; categories are the owner’s words; the heat map counts them', async () => {
    const { a, b } = await setup();
    const t1 = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'First' });
    const t2 = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Second' });
    expect((await h.api('POST', `/api/v1/hall/threads/${t1.thread_id}/mark`, { agent_id: b.id, went: 'wrong', category: 'Missed the point', note: 'Answered a different question', skill: 'reviews' })).status).toBe(200);
    expect((await h.api('POST', `/api/v1/hall/threads/${t2.thread_id}/mark`, { agent_id: a.id, to_id: b.id, went: 'wrong', category: 'Missed the point' })).status).toBe(200);
    expect((await h.api('POST', `/api/v1/hall/threads/${t2.thread_id}/mark`, { agent_id: b.id, went: 'well', skill: 'reviews' })).status).toBe(200);
    // Someone not in the conversation can't be named.
    const c = await h.addAgent({ name: 'Other', vendor: 'xai', reachability: ['pull'] });
    expect((await h.api('POST', `/api/v1/hall/threads/${t1.thread_id}/mark`, { agent_id: c.id, went: 'wrong' })).status).toBe(400);
    const list = (await h.api('GET', '/api/v1/hall/failures')).body as { failures: { id: string; to: unknown }[]; heat: { categories: { category: string; total: number }[]; origins: { label: string; counts: number[] }[]; total: number } };
    expect(list.heat.total).toBe(2);
    expect(list.heat.categories).toEqual([{ category: 'Missed the point', total: 2 }]);
    expect(list.heat.origins.map((o) => [o.label, o.counts])).toEqual([
      ['Claude', [1]],
      ['Codex → Claude', [1]],
    ]);
    // Renamed and removed by the owner.
    expect((await h.api('PATCH', `/api/v1/hall/failures/${list.failures[0]!.id}`, { category: 'Wrong question' })).status).toBe(200);
    expect((await h.api('DELETE', `/api/v1/hall/failures/${list.failures[1]!.id}`)).status).toBe(200);
    const after = (await h.api('GET', '/api/v1/hall/failures')).body as { heat: { categories: { category: string }[] } };
    expect(after.heat.categories.map((x) => x.category)).toEqual(['Wrong question']);
    // "Good at" from real traffic: Claude, reviews: the "went well" mark (the "went wrong" one went with its removed failure). The owner's own word beside it; lines removable.
    expect((await h.api('PUT', '/api/v1/hall/notes', { agent_id: b.id, skill: 'Reviews', tries: 10, passes: 9 })).status).toBe(200);
    const notes = (await h.api('GET', '/api/v1/hall/notes')).body.notes as { source: string; tries: number; passes: number }[];
    expect(notes.map((n) => [n.source, n.tries, n.passes])).toEqual([
      ['real', 1, 1],
      ['owner', 10, 9],
    ]);
    expect((await h.api('POST', '/api/v1/hall/notes/remove', { agent_id: b.id, skill: 'reviews', source: 'real' })).status).toBe(200);
    expect(((await h.api('GET', '/api/v1/hall/notes')).body.notes as { source: string }[]).map((n) => n.source)).toEqual(['owner']);
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['hall.thread_marked', 'hall.failure_changed', 'hall.failure_removed', 'hall.note_changed', 'hall.note_removed']));
  });
});

describe('H-1, H-9: only the owner; nothing while paused; runs stop with the Hall off', () => {
  it('an agent’s key is refused; a paused Square starts nothing; turning the Hall off stops a running run', async () => {
    const { a } = await setup();
    // (With the owner's session, so the key is what is refused: without one the Hall answers as an unknown address, QC-h0-1.)
    const withKey = await fetch(`${h.base}/api/v1/hall/runs`, { method: 'POST', headers: { authorization: `Bearer ${a.key}`, cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base, 'content-type': 'application/json' }, body: '{}' });
    expect(withKey.status).toBe(403);
    const [r1, r2] = await queue([await task({ entry_id: a.id })], 2);
    await toWindow();
    h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('paused', '1', 'x')").run();
    if (h.sq.paused()) {
      expect(await runBenchPass(h.sq)).toMatchObject({ started: 0 });
      h.sq.db.prepare("DELETE FROM settings WHERE k = 'paused'").run();
    }
    expect(await pass()).toMatchObject({ started: 1 });
    h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall', 'off', 'x')").run();
    h.sq.inbox(P(a.id), { claim: true });
    expect(await pass()).toMatchObject({ ended: 1, started: 0 });
    expect(run(r1!)).toMatchObject({ end_reason: 'hall_off' });
    expect(run(r2!).state).toBe('queued');
    // Its thread is closed: the agent can't go on in it.
    refused(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', threadId: run(r1!).thread_id!, text: 'Late' }), 'HALL_LIMIT');
  });
});

describe('H-11: the bench is exported and restored', () => {
  it('every bench table round-trips with identical rows', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id, skill: 'summaries' })]);
    await toWindow();
    await pass();
    answer(a.id, run(rid!).request_id!);
    await pass();
    await h.api('POST', `/api/v1/hall/runs/${rid}/grade`, { verdict: 'fail', note: 'Missed one', category: 'Incomplete' });
    await h.api('PUT', '/api/v1/hall/notes', { agent_id: a.id, skill: 'summaries', tries: 3, passes: 2 });
    const rows = (t: string, db = h.sq.db) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => JSON.stringify(r)).sort();
    const source = Object.fromEntries(HALL_BENCH_TABLES.map((t) => [t, rows(t)]));
    for (const t of ['hall_task_sets', 'hall_tasks', 'hall_runs', 'hall_bench_threads', 'hall_bench_members', 'hall_grades', 'hall_failures', 'hall_agent_notes']) expect(source[t]!.length, t).toBeGreaterThan(0);
    const made = await h.api('POST', '/api/v1/exports');
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-h4-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7997', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      const report = restoreBundle(target, bytes);
      for (const t of HALL_BENCH_TABLES) {
        expect(report.tables[t], t).toBe(source[t]!.length);
        expect(rows(t, target.db), t).toEqual(source[t]);
      }
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
