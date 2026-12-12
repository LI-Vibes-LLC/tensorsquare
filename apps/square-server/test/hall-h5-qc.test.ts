import { afterEach, describe, expect, it } from 'vitest';
import { budgetMeter } from '../src/hall/budget.js';
import { comparisonResult, type ComparisonRow } from '../src/hall/bench/compare.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { benchThreadClosed } from '../src/hall/bench/sendcheck.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC round h5 (TensorHall H5, with the h4 fixes): each server finding's regression test, written to fail on the H5 code.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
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
async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Codex Two', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  return { a, b, c };
}
async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'A job', instruction: 'Do the job.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
async function queue(ids: string[]): Promise<string[]> {
  const r = await h.api('POST', '/api/v1/hall/runs', { task_ids: ids });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.queued as string[];
}
type Run = { id: string; task_id: string; state: string; end_reason: string | null; thread_id: string | null; request_id: string | null; ask_message_id: string | null; version: string };
const run = (id: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(id) as Run;
const reqState = (id: string) => (h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(id) as { state: string }).state;
async function compare(body: Record<string, unknown>): Promise<string> {
  const r = await h.api('POST', '/api/v1/hall/comparisons', body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.comparison as { id: string }).id;
}
const runsOf = (cid: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE comparison_id = ? ORDER BY queued_ms').all(cid) as Run[];
const endWith = (id: string, verdict: 'pass' | 'fail' | null, reason = 'answered') =>
  h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = ?, verdict = ?, turns = 1, started_ms = 0, ended_ms = 60000 WHERE id = ?").run(reason, verdict, id);

describe('QC-h5-1: cancelling a comparison never waits for history', () => {
  it('with history failing, its queued runs are cancelled and the gap shows', async () => {
    const { a, b } = await setup();
    const cid = await compare({ title: 'X', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: [await task({ entry_id: a.id }), await task({ entry_id: a.id, title: 'Two' })] });
    const append = h.sq.journal.append.bind(h.sq.journal);
    h.sq.journal.append = () => {
      throw new Error('disk full');
    };
    try {
      expect((await h.api('POST', `/api/v1/hall/comparisons/${cid}/cancel`)).status).toBe(200);
    } finally {
      h.sq.journal.append = append;
    }
    expect(runsOf(cid).every((r) => r.state === 'canceled')).toBe(true);
    expect(Number((await h.api('GET', '/api/v1/activity/status')).body.unlogged_controls)).toBeGreaterThan(0);
  });
});

describe('QC-h5-2: ending a run cancels remote tasks its posts started', () => {
  it('a post task in the run’s thread is cancelled at its endpoint and no longer followed', async () => {
    const { a, b } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id, others: [b.id] })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    h.sq.inbox(P(a.id), { claim: true });
    const post = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: r.thread_id!, to: [b.id], text: 'Have a look' });
    // As if Codex Two's endpoint had answered the push with a task still working.
    h.sq.db.prepare("UPDATE principals SET a2a_url = 'http://127.0.0.1:9/a2a' WHERE id = ?").run(b.id);
    h.sq.db.prepare("INSERT OR REPLACE INTO delivery_credentials (principal_id, sealed, created_at) VALUES (?, 'sealed', 'x')").run(b.id);
    h.sq.db.prepare('INSERT INTO post_tasks (remote_task_id, recipient_id, thread_id, to_id, message_id, next_poll_ms, expires_ms) VALUES (?, ?, ?, ?, ?, ?, ?)').run('task-1', b.id, r.thread_id, a.id, post.message_id, h.sq.now() + 15_000, h.sq.now() + 86_400_000);
    expect((await h.api('POST', `/api/v1/hall/runs/${rid}/cancel`)).status).toBe(200);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM post_tasks WHERE thread_id = ?').get(r.thread_id)).toEqual({ n: 0 });
    expect(h.sq.db.prepare('SELECT remote_task_id FROM remote_cancellations WHERE request_id = ?').get(`post:${post.message_id}:task-1`)).toEqual({ remote_task_id: 'task-1' });
    // The worker won't start following one for this thread again.
    expect(benchThreadClosed(h.sq.db, r.thread_id!)).toBe(true);
  });
});

describe('QC-h5-3: the Hall switched off withdraws bench work at once', () => {
  it('the run’s question, never yet picked up, can’t be pulled after Hall-off, before any worker pass', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    expect(reqState(run(rid!).request_id!)).toBe('canceled');
    expect((h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(run(rid!).ask_message_id) as { state: string }).state).toBe('rejected');
    expect(h.sq.inbox(P(a.id), { claim: true })).toEqual([]);
  });
});

describe('QC-h5-4: a stop interrupted half-way is finished by the next pass', () => {
  it('a run left ended with its thread open and question live (an earlier crash) is withdrawn, paused or not', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    // What a crash between the two steps of the H5 code left behind.
    h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'canceled' WHERE id = ?").run(rid);
    h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('paused', '1', 'x')").run();
    await runBenchPass(h.sq);
    expect(h.sq.db.prepare('SELECT open FROM hall_bench_threads WHERE thread_id = ?').get(r.thread_id)).toEqual({ open: 0 });
    expect(reqState(r.request_id!)).toBe('canceled');
  });
});

describe('QC-h5-5: an agent paid per use never takes test work without a dollar budget', () => {
  it('queueing is refused, a queued run waits, and with a budget it runs on a bounded reservation', async () => {
    const { a, b } = await setup();
    const t = await task({ entry_id: a.id });
    const [rid] = await queue([t]);
    await h.api('PUT', '/api/v1/hall/billing', { agent_id: a.id, billing: 'api' });
    expect((await h.api('POST', '/api/v1/hall/runs', { task_ids: [t] })).status).toBe(409);
    await toWindow();
    expect(await pass()).toMatchObject({ started: 0 });
    expect(run(rid!).state).toBe('queued');
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 500, month_cents: 2500 } })).status).toBe(200);
    expect(await pass()).toMatchObject({ started: 1 });
    expect(h.sq.db.prepare("SELECT cents FROM hall_budget_entries WHERE kind = 'run'").get()).toEqual({ cents: 50 });
    void b;
  });

  it('a judge paid per use isn’t asked without a dollar budget', async () => {
    const { a, b } = await setup();
    await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b.id });
    await h.api('PUT', '/api/v1/hall/billing', { agent_id: b.id, billing: 'api' });
    const [rid] = await queue([await task({ entry_id: a.id, checks: [] })]);
    await toWindow();
    await pass();
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Done' });
    await pass();
    await pass();
    expect(h.sq.db.prepare('SELECT state FROM hall_judgings').get()).toEqual({ state: 'queued' });
    expect(budgetMeter(h.sq.db, h.sq.now()).judge.tonight).toBe(0);
  });
});

describe('QC-h5-6, QC-h5-7: nothing tells a blind side', () => {
  it('no run ids, list rows or run pages while blind; totals count only shown pairs; named costs leave blind runs out', async () => {
    const { a, b } = await setup();
    const t1 = await task({ entry_id: a.id, title: 'One' });
    const t2 = await task({ entry_id: a.id, title: 'Two' });
    const cid = await compare({ title: 'Blind', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: [t1, t2] });
    const runs = runsOf(cid);
    const pageOf = async () => (await h.api('GET', `/api/v1/hall/comparisons/${cid}`)).body as { result: { passes: { a: number; b: number }; complete: number }; pairs: { task: { id: string }; left: { run_id: string | null }; right: { run_id: string | null } }[] };
    let p = await pageOf();
    expect(p.pairs.map((x) => x.task.id)).toEqual([t1, t2].sort());
    expect(p.pairs.every((x) => x.left.run_id === null && x.right.run_id === null)).toBe(true);
    const bench = (await h.api('GET', '/api/v1/hall/bench')).body as { queue: { id: string }[]; blind_queued: { runs: number }[] };
    expect(bench.queue).toEqual([]);
    expect(bench.blind_queued).toMatchObject([{ runs: 4 }]);
    expect(((await h.api('GET', '/api/v1/hall/runs')).body.runs as unknown[]).length).toBe(0);
    expect((await h.api('GET', `/api/v1/hall/runs/${runs[0]!.id}`)).status).toBe(409);
    // One task's pair finished by its checks (A passes, B fails) while the other is still to run: the totals say nothing yet.
    const pair = h.sq.db.prepare('SELECT a_run, b_run FROM hall_ab_pairs WHERE comparison_id = ? AND task_id = ?').get(cid, t1) as { a_run: string; b_run: string };
    endWith(pair.a_run, 'pass');
    endWith(pair.b_run, 'fail');
    p = await pageOf();
    expect(p.result).toMatchObject({ complete: 0, passes: { a: 0, b: 0 } });
    // Named costs leave blind runs out.
    const costs = (await h.api('GET', '/api/v1/hall/costs')).body as { agents: { agent: { id: string }; bench: { runs: number } }[] };
    expect(costs.agents.find((x) => x.agent.id === a.id)!.bench.runs).toBe(0);
    // Graded by where they show: then shown, and counted.
    for (const side of ['left', 'right'] as const) expect((await h.api('POST', `/api/v1/hall/comparisons/${cid}/grade`, { task_id: t1, rep: 0, side, verdict: 'pass' })).status).toBe(200);
    p = await pageOf();
    expect(p.pairs.find((x) => x.task.id === t1)!.left.run_id).not.toBeNull();
    expect(p.result.complete).toBe(1);
  });
});

describe('QC-h5-8: the result is built from matched pairs', () => {
  it('a median of three with no complete pair names no winner and leaves both tasks out', async () => {
    const { a, b } = await setup();
    const t1 = await task({ entry_id: a.id, title: 'One' });
    const t2 = await task({ entry_id: a.id, title: 'Two' });
    const cid = await compare({ title: 'Median', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: [t1, t2], repeats: 3 });
    const pairs = h.sq.db.prepare('SELECT * FROM hall_ab_pairs WHERE comparison_id = ?').all(cid) as { task_id: string; rep: number; a_run: string; b_run: string }[];
    for (const p of pairs) {
      endWith(p.a_run, p.task_id === t1 && p.rep === 0 ? 'pass' : null, p.task_id === t1 && p.rep === 0 ? 'answered' : 'not_picked_up');
      endWith(p.b_run, p.task_id === t1 && p.rep === 1 ? 'fail' : null, p.task_id === t1 && p.rep === 1 ? 'answered' : 'not_picked_up');
    }
    const c = h.sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(cid) as ComparisonRow;
    expect(comparisonResult(h.sq.db, c)).toMatchObject({ state: 'done', complete: 0, left_out: 2, verdict: null });
  });
});

describe('QC-h5-9: the owner’s own questions in a run’s conversation are left alone', () => {
  it('ending the run cancels the Hall’s question, not the owner’s', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    const mine = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', threadId: r.thread_id!, to: [a.id], text: 'And one more thing from me' });
    expect((await h.api('POST', `/api/v1/hall/runs/${rid}/cancel`)).status).toBe(200);
    expect(reqState(r.request_id!)).toBe('canceled');
    expect(reqState(mine.requests[0]!.id)).not.toBe('canceled');
  });
});

describe('QC-h5-10: a 429 is recorded when it happens', () => {
  it('a 429 overwritten by a later 503 before any pass still holds the vendor', async () => {
    const { a } = await setup();
    const [rid] = await queue([await task({ entry_id: a.id })]);
    await toWindow();
    await pass();
    const r = run(rid!);
    h.sq.markPushFailed({ message_id: r.ask_message_id!, recipient_id: a.id, attempts: 0 }, 'The agent answered HTTP 429.');
    h.sq.markPushFailed({ message_id: r.ask_message_id!, recipient_id: a.id, attempts: 1 }, 'The agent answered HTTP 503.');
    expect(budgetMeter(h.sq.db, h.sq.now()).holds.map((x) => x.vendor)).toEqual(['openai']);
    await pass();
    expect(run(rid!)).toMatchObject({ state: 'ended', end_reason: 'not_picked_up' });
  });
});

describe('QC-h5-11: usage reports follow the Square’s own visibility', () => {
  it('a request held from the agent, and its conversation, answer exactly as an unknown id does', async () => {
    const { a, c } = await setup();
    // Between vendors the Square holds the question for the owner: never delivered to Codex.
    const q = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Held question' });
    expect(q.deliveries[0]!.state).toBe('held');
    const m = await h.mcp(a.key);
    const unknown = await h.tool(m, 'hall_report_usage', { request_id: 'req_00000000000000000000000000', minutes: 1 });
    const held = await h.tool(m, 'hall_report_usage', { request_id: q.requests[0]!.id, minutes: 1 });
    const thread = await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id, minutes: 1 });
    expect([held.error, held.message]).toEqual([unknown.error, unknown.message]);
    expect([thread.error, thread.message]).toEqual([unknown.error, unknown.message]);
  });
});

describe('QC-h5-12, QC-h5-15: costs are honest and can be opened', () => {
  it('a sole-member connection’s tokens stay with the connection; each report behind a total can be opened', async () => {
    const { a, c } = await setup();
    const made = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'Solo', config: { base_url: 'http://127.0.0.1:9/v1', models: ['m1'], budget: { calls_per_day: 10, tokens_per_day: 100_000, max_tokens_per_call: 100 } }, capabilities: { call: 'on' }, agents: [a.id] });
    const id = (made.body.connection as { id: string }).id;
    h.sq.db.prepare('INSERT INTO connection_usage (connection_id, day, calls, tokens, tokens_estimated) VALUES (?, ?, 3, 900, 0)').run(id, new Date(h.sq.now()).toISOString().slice(0, 10));
    const q = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Hi' });
    h.sq.db.prepare("INSERT INTO hall_usage_reports (id, agent_id, thread_id, minutes, created_ms) VALUES ('hus_e1', ?, ?, 5, ?)").run(a.id, q.thread_id, h.sq.now());
    const costs = (await h.api('GET', '/api/v1/hall/costs')).body as { agents: { agent: { id: string }; model: unknown }[]; connections: { name: string; tokens_reported: number }[] };
    expect(costs.agents.find((x) => x.agent.id === a.id)!.model).toBeNull();
    expect(costs.connections.find((x) => x.name === 'Solo')!.tokens_reported).toBe(900);
    const reports = (await h.api('GET', `/api/v1/hall/costs/reports?agent=${a.id}`)).body as { reports: { id: string; minutes: number; thread: { id: string } }[] };
    expect(reports.reports).toMatchObject([{ id: 'hus_e1', minutes: 5, thread: { id: q.thread_id } }]);
  });
});

describe('QC-h5-13: blind failures never break the failure list', () => {
  it('a page whose newest failures are blind still answers, with the older failure on it', async () => {
    const { a, b } = await setup();
    const cid = await compare({ title: 'Blind', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: [await task({ entry_id: a.id, title: 'One' }), await task({ entry_id: a.id, title: 'Two' })] });
    const t = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Old' });
    expect((await h.api('POST', `/api/v1/hall/threads/${t.thread_id}/mark`, { agent_id: b.id, went: 'wrong', category: 'Old one' })).status).toBe(200);
    for (const r of runsOf(cid).slice(0, 2)) h.sq.db.prepare("INSERT INTO hall_failures (id, run_id, mark_id, thread_id, agent_id, to_id, category, note, created_ms) VALUES (?, ?, NULL, NULL, ?, NULL, NULL, '', ?)").run(`hfl_${r.id}`, r.id, a.id, h.sq.now() + 1000);
    const page = await h.api('GET', '/api/v1/hall/failures?limit=1');
    expect(page.status).toBe(200);
    expect((page.body.failures as { category: string }[]).map((f) => f.category)).toEqual(['Old one']);
  });
});

describe('QC-h5-14: a run’s skill is the one it was queued with, even none', () => {
  it('adding a skill to a task later doesn’t make its earlier untagged runs count for it', async () => {
    const { a } = await setup();
    const t = await task({ entry_id: a.id });
    const [rid] = await queue([t]);
    await toWindow();
    await pass();
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: run(rid!).request_id!, text: 'Done' });
    await pass();
    await h.api('PUT', `/api/v1/hall/tasks/${t}`, { title: 'A job', instruction: 'Do the job.', entry_id: a.id, state: 'ready', skill: 'later' });
    expect((await h.api('GET', '/api/v1/hall/notes')).body.notes).toEqual([]);
  });
});

describe('QC-h5-16: every comparison can be reached', () => {
  it('the list pages past the newest 50', async () => {
    await setup();
    const ins = h.sq.db.prepare("INSERT INTO hall_comparisons (id, title, kind, a_label, b_label, a_spec, b_spec, task_ids, repeats, state, created_by, created_ms) VALUES (?, ?, 'words', 'A', 'B', '{}', '{}', '[]', 1, 'open', ?, ?)");
    for (let i = 0; i < 55; i++) ins.run(`hcm_${String(i).padStart(26, '0')}`, `C${i}`, h.sq.ownerId(), 1_000 + i);
    const first = (await h.api('GET', '/api/v1/hall/comparisons')).body as { comparisons: { title: string }[]; next: number };
    expect(first.comparisons.length).toBe(50);
    const second = (await h.api('GET', `/api/v1/hall/comparisons?before=${first.next}`)).body as { comparisons: { title: string }[]; next: number | null };
    expect(second.comparisons.map((x) => x.title)).toEqual(['C4', 'C3', 'C2', 'C1', 'C0']);
    expect(second.next).toBeNull();
  });
});
