import { afterEach, describe, expect, it } from 'vitest';
import { newId } from '@tensorsquare/contracts';
import { DEFAULT_AGENT_RULES, type GrantRule } from '@tensorsquare/policy';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { heldOut } from '../src/hall/bench/tasks.js';
import { nextJob } from '../src/hall/research/jobs.js';
import { acceptRun } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanLoop } from '../src/hall/shape/plan.js';
import { createAgent, getPrincipal, type Principal, NO_SESSION } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// TensorHall broad QC round 2 (agents, the analyst and untrusted data): each finding's test fails if its finding comes back
//. The held-out reservation (QC-b2-4/5/6) is one check (bench/tasks.ts heldOut); each reader has its own test here.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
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
const bankDeny: GrantRule = { effect: 'deny', action: 'tag:bank', target: '*' };
const hasDeny = (id: string) => P(id).rules.some((r) => r.effect === 'deny' && r.action === 'tag:bank' && r.target === '*');
const antiJob = async (words = 'Never uses TensorBank.') => (await post('/api/v1/hall/anti-jobs', { agent: null, words, enforce: { kind: 'tag', tag: 'bank' } })).anti_job as { id: string };

describe('QC-b2-1: an owner’s own deny is never the Hall’s to own or take back', () => {
  it('an agent made with the deny already keeps it when the all-agent anti-job goes; one that inherited it loses it', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const aj = await antiJob();
    const own = createAgent(h.sq.db, h.sq.sealer, { name: 'Grok', vendor: 'xai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), rules: [...DEFAULT_AGENT_RULES, bankDeny] }).principal.id;
    const inherited = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    // Both need it while the anti-job stands; only the inherited one is the Hall's.
    expect(count('SELECT COUNT(*) AS n FROM hall_rule_needs WHERE agent_id = ?', own)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM hall_managed_rules WHERE agent_id = ?', own)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM hall_managed_rules WHERE agent_id = ?', inherited)).toBe(1);
    expect(P(own).rules.filter((r) => r.action === 'tag:bank')).toHaveLength(1);
    fresh();
    const r = await h.api('DELETE', `/api/v1/hall/anti-jobs/${aj.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(hasDeny(own)).toBe(true);
    expect(hasDeny(inherited)).toBe(false);
  });
});

describe('QC-b2-2: an agent is never stored with rules it can’t be read back with', () => {
  const many = (n: number): GrantRule[] => Array.from({ length: n }, (_, i) => ({ effect: 'allow', action: '*', target: `prn_${i.toString(36).padStart(26, '0')}` }) as GrantRule);

  it('200 rules plus a standing deny is refused whole: no agent row, the roster still reads', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    await antiJob();
    expect(() => createAgent(h.sq.db, h.sq.sealer, { name: 'Full', vendor: 'xai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), rules: many(200) })).toThrow(/more than 200 permission rules: nothing was added/);
    expect(count("SELECT COUNT(*) AS n FROM principals WHERE name = 'Full'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM hall_rule_needs WHERE agent_id NOT IN (SELECT id FROM principals)")).toBe(0);
    expect((await h.api('GET', '/api/v1/agents')).status).toBe(200);
  });

  it('two anti-jobs enforcing the same deny add it once: 199 rules become 200 and read back', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    await antiJob();
    await antiJob('Still no TensorBank.');
    const id = createAgent(h.sq.db, h.sq.sealer, { name: 'Nearly', vendor: 'xai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), rules: many(199) }).principal.id;
    expect(P(id).rules).toHaveLength(200);
    expect(P(id).rules.filter((r) => r.action === 'tag:bank')).toHaveLength(1);
    expect(count('SELECT COUNT(*) AS n FROM hall_rule_needs WHERE agent_id = ?', id)).toBe(2);
    expect((await h.api('GET', '/api/v1/agents')).status).toBe(200);
  });
});

// A reviewed loop (writer a, reviewer b) and one of its runs.
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 5, minutes_cap: 60, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
async function loopRun(): Promise<{ a: { id: string; key: string }; b: { id: string; key: string }; thread: string }> {
  const a = await h.addAgent({ name: 'Writer', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Reviewer', vendor: 'anthropic', reachability: ['pull'] });
  fresh();
  const doc: PlanDoc = { schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', nodes: [{ id: 'you', who: { kind: 'owner' } }, { id: 'w', who: { kind: 'agent', agent_id: a.id } }, { id: 'r', who: { kind: 'agent', agent_id: b.id } }], edges: [], loops: [loopOf()], ladders: [] };
  const made = await post('/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const plan = made.id as string;
  expect((await h.api('PUT', `/api/v1/hall/plans/${plan}`, { doc, rev: 1 })).status).toBe(200);
  const pre = (await h.api('GET', `/api/v1/hall/plans/${plan}/preview`)).body as { version: number; digest: string };
  await post(`/api/v1/hall/plans/${plan}/apply`, { version: pre.version, digest: pre.digest });
  const run = await post(`/api/v1/hall/loops/${encodeURIComponent(`${plan}:l1`)}/run`);
  return { a, b, thread: run.thread_id as string };
}
const loopEnded = () => count('SELECT COUNT(*) AS n FROM hall_loop_runs WHERE ended_ms IS NOT NULL');

describe('QC-b2-3: a reviewer in a test run can’t end a loop run outside it', () => {
  it('refused while in the run and while still contained after it; its own acceptance works once out', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const { b, thread } = await loopRun();
    h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES ('thr_bench', 'run', 'hrn_x', 1, 15, ?)").run(h.sq.now() + 60_000);
    h.sq.db.prepare("INSERT INTO hall_bench_members (thread_id, principal_id) VALUES ('thr_bench', ?)").run(b.id);
    const cb = await h.mcp(b.key);
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: thread })).error).toBe('FORBIDDEN');
    expect(loopEnded()).toBe(0);
    // The run over, but inside the half hour it stays contained.
    h.sq.db.prepare("UPDATE hall_bench_threads SET open = 0, contain_until_ms = ? WHERE thread_id = 'thr_bench'").run(h.sq.now() + 60_000);
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: thread })).error).toBe('FORBIDDEN');
    expect(loopEnded()).toBe(0);
    h.sq.db.prepare("UPDATE hall_bench_threads SET contain_until_ms = ? WHERE thread_id = 'thr_bench'").run(h.sq.now() - 1);
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: thread })).ended).toBe(true);
    expect(loopEnded()).toBe(1);
  });
});

describe('QC-b2-8: a paused Square changes nothing on a reviewer’s word', () => {
  it('acceptance is refused while paused (the tool and the function), the run left as it was; after resuming it is accepted', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const { b, thread } = await loopRun();
    await post('/api/v1/pause', { paused: true });
    const cb = await h.mcp(b.key);
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: thread })).error).toBe('PAUSED');
    expect(() => acceptRun(h.sq, P(b.id), thread)).toThrow(/paused/);
    expect(loopEnded()).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM hall_thread_caps WHERE thread_id = ? AND closed_ms IS NOT NULL', thread)).toBe(0);
    await post('/api/v1/pause', { paused: false });
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: thread })).ended).toBe(true);
  });
});

// The held-out readers (QC-b2-4, QC-b2-5, QC-b2-6).
type Ag = { a: { id: string; key: string }; c: { id: string; key: string }; x: { id: string; key: string } };
async function setup(): Promise<Ag> {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const x = await h.addAgent({ name: 'Analyst', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
  return { a, c, x };
}
async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'A job', instruction: 'Do the job.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
function finish(cid: string, a: ('pass' | 'fail' | null)[], b: ('pass' | 'fail' | null)[]) {
  const pairs = h.sq.db.prepare('SELECT p.a_run, p.b_run FROM hall_ab_pairs p WHERE p.comparison_id = ? ORDER BY task_id').all(cid) as { a_run: string; b_run: string }[];
  const set = h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', verdict = ?, turns = 1, started_ms = COALESCE(started_ms, 0), ended_ms = COALESCE(ended_ms, 60000) WHERE id = ?");
  pairs.forEach((p, i) => {
    set.run(a[i], p.a_run);
    set.run(b[i], p.b_run);
  });
}
const secret = 'QUOKKA-TASK-7';
const shows = (body: unknown) => JSON.stringify(body).includes(secret);
/**
 * An experiment holding these tasks out, made straight in the table (what a race with the earlier checks would leave). It
 * waits on a final comparison that never finishes, so the bench's own pass leaves it holding them.
 */
function reserveRaw(held: string[], visible: string[] = []): string {
  const id = newId('hallExperiment');
  h.sq.db
    .prepare("INSERT INTO hall_experiments (id, goal, variable, task_ids, held_ids, baseline, best, max_trials, use_analyst, state, created_by, created_ms) VALUES (?, 'G', 'brief', ?, ?, '{}', '{}', 8, 0, 'final', ?, ?)")
    .run(id, JSON.stringify(visible), JSON.stringify(held), h.sq.ownerId(), h.sq.now());
  h.sq.db.prepare('UPDATE hall_experiments SET final_comparison_id = ? WHERE id = ?').run(`hcm_never_${id}`, id);
  return id;
}

/** T (the secret task) was compared, run and failed before; now an experiment holds it out. */
async function heldWorld() {
  const ag = await setup();
  const T = await task({ title: `${secret} title`, instruction: `${secret} instruction.`, entry_id: ag.a.id, skill: 'research' });
  const O = await task({ title: 'Other task', entry_id: ag.a.id });
  const C0 = ((await post('/api/v1/hall/comparisons', { title: 'Earlier', kind: 'words', a: {}, b: { brief: 'Shorter.' }, task_ids: [T, O] })).comparison as { id: string }).id;
  finish(C0, ['pass', 'pass'], ['pass', 'fail']);
  const [run] = (await post('/api/v1/hall/runs', { task_ids: [T] })).queued as string[];
  h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', turns = 1, started_ms = 0, ended_ms = 60000 WHERE id = ?").run(run);
  await post(`/api/v1/hall/runs/${run}/grade`, { verdict: 'fail', note: `${secret} note`, category: 'Made it up' });
  h.sq.db.prepare('UPDATE hall_tasks SET held_out = 1 WHERE id = ?').run(T);
  const H2 = await task({ title: 'Held two', entry_id: ag.a.id, held_out: true });
  const V = [await task({ title: 'Visible one', entry_id: ag.a.id }), await task({ title: 'Visible two', entry_id: ag.a.id })];
  const E = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...V, T, H2], baseline: {}, candidates: [{ brief: 'x' }] })).experiment as { id: string }).id;
  return { ag, T, O, C0, run: run!, E };
}

describe('QC-b2-6: the one held-out check, reader by reader', () => {
  it('heldOut: hidden everywhere but its own experiment and that experiment’s final comparison', async () => {
    const ag = await setup();
    const t = await task({ title: 'T', entry_id: ag.a.id });
    const e = reserveRaw([t]);
    h.sq.db.prepare("UPDATE hall_experiments SET state = 'final', final_comparison_id = 'hcm_final' WHERE id = ?").run(e);
    const held = heldOut(h.sq.db);
    expect(held.hides(t)).toBe(true);
    expect(held.hides(t, { comparison: 'hcm_other' })).toBe(true);
    expect(held.hides(t, { experiment: 'hex_other' })).toBe(true);
    expect(held.hides(t, { comparison: 'hcm_final' })).toBe(false);
    expect(held.hides(t, { experiment: e })).toBe(false);
    expect(() => held.assert(t)).toThrow(/held out by an experiment/);
    h.sq.db.prepare("UPDATE hall_experiments SET state = 'done' WHERE id = ?").run(e);
    expect(heldOut(h.sq.db).hides(t)).toBe(false);
  });

  it('Compare’s list: the task picker and an earlier comparison’s result leave it out, saying how many', async () => {
    const w = await heldWorld();
    const list = (await h.api('GET', '/api/v1/hall/comparisons')).body as { tasks: { id: string }[]; comparisons: { id: string; result: { tasks: number; held_out: number } }[] };
    expect(list.tasks.map((t) => t.id)).not.toContain(w.T);
    expect(list.comparisons.find((c) => c.id === w.C0)!.result).toMatchObject({ tasks: 1, held_out: 1 });
    expect(shows(list)).toBe(false);
  });

  it('a comparison’s page: no pair, title, answer or verdict of it until the final score; then all of it again', async () => {
    const w = await heldWorld();
    const page = (await h.api('GET', `/api/v1/hall/comparisons/${w.C0}`)).body as { pairs: { task: { id: string } }[]; result: { held_out: number } };
    expect(page.pairs.map((p) => p.task.id)).toEqual([w.O]);
    expect(page.result.held_out).toBe(1);
    expect(shows(page)).toBe(false);
    await post(`/api/v1/hall/experiments/${w.E}/stop`);
    const after = (await h.api('GET', `/api/v1/hall/comparisons/${w.C0}`)).body as { pairs: { task: { id: string } }[]; result: { held_out: number } };
    expect(after.pairs.map((p) => p.task.id).sort()).toEqual([w.O, w.T].sort());
    expect(after.result.held_out).toBe(0);
  });

  it('runs: not listed, no page, no saves, no grading', async () => {
    const w = await heldWorld();
    expect(shows((await h.api('GET', '/api/v1/hall/runs')).body)).toBe(false);
    expect((await h.api('GET', `/api/v1/hall/runs/${w.run}`)).status).toBe(409);
    expect((await h.api('GET', `/api/v1/hall/runs/${w.run}/saves`)).status).toBe(409);
    expect((await h.api('POST', `/api/v1/hall/runs/${w.run}/grade`, { verdict: 'pass', note: '' })).status).toBe(409);
    const pairs = h.sq.db.prepare('SELECT task_id, rep FROM hall_ab_pairs WHERE comparison_id = ? AND task_id = ?').get(w.C0, w.T) as { task_id: string; rep: number };
    expect((await h.api('POST', `/api/v1/hall/comparisons/${w.C0}/grade`, { ...pairs, side: 'left', verdict: 'pass' })).status).toBe(409);
  });

  it('results: the failure list and the “good at” notes leave its runs out', async () => {
    const w = await heldWorld();
    expect(shows((await h.api('GET', '/api/v1/hall/failures')).body)).toBe(false);
    const notes = ((await h.api('GET', '/api/v1/hall/notes')).body as { notes: { agent: { id: string } | string; skill: string; source: string }[] }).notes;
    expect(notes.filter((n) => n.skill === 'research' && n.source === 'bench')).toEqual([]);
    await post(`/api/v1/hall/experiments/${w.E}/stop`);
    const back = ((await h.api('GET', '/api/v1/hall/notes')).body as { notes: { skill: string; source: string }[] }).notes;
    expect(back.filter((n) => n.skill === 'research' && n.source === 'bench')).toHaveLength(1);
  });

  it('tasks: the bench shows only that it is held out, and its page is closed', async () => {
    const w = await heldWorld();
    const bench = (await h.api('GET', '/api/v1/hall/bench')).body;
    expect(shows(bench)).toBe(false);
    expect((await h.api('GET', `/api/v1/hall/tasks/${w.T}`)).status).toBe(409);
  });
});

describe('QC-b2-4: work queued before a task was held out never runs it', () => {
  it('holding out a task with a run queued, or a judging not done, is refused, saying why', async () => {
    const ag = await setup();
    const T = await task({ title: 'To hold', entry_id: ag.a.id, held_out: true });
    const H2 = await task({ title: 'Held two', entry_id: ag.a.id, held_out: true });
    const V = [await task({ title: 'V1', entry_id: ag.a.id }), await task({ title: 'V2', entry_id: ag.a.id })];
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [T] })).queued as string[];
    const body = { goal: 'G', variable: 'brief', task_ids: [...V, T, H2], baseline: {}, candidates: [{ brief: 'x' }] };
    const r = await h.api('POST', '/api/v1/hall/experiments', body);
    expect([r.status, String(r.body.message)]).toEqual([409, expect.stringMatching(/queued or under way/)]);
    // Ended and answered, but the judge still has it.
    h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', ended_ms = 1 WHERE id = ?").run(run);
    h.sq.db.prepare("INSERT INTO hall_judgings (id, run_id, judge_id, state, created_ms) VALUES ('hjd_1', ?, ?, 'queued', 1)").run(run, ag.c.id);
    const j = await h.api('POST', '/api/v1/hall/experiments', body);
    expect([j.status, String(j.body.message)]).toEqual([409, expect.stringMatching(/judge is still grading/)]);
    expect(count('SELECT COUNT(*) AS n FROM hall_experiments')).toBe(0);
    h.sq.db.prepare("UPDATE hall_judgings SET state = 'ended'").run();
    expect((await h.api('POST', '/api/v1/hall/experiments', body)).status).toBe(200);
  });

  it('a run already queued is fenced at its start (cancelled; nothing sent), never started', async () => {
    const ag = await setup();
    const T = await task({ title: `${secret} title`, instruction: `${secret} instruction.`, entry_id: ag.a.id });
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [T] })).queued as string[];
    reserveRaw([T]);
    await toWindow();
    await pass();
    expect(h.sq.db.prepare('SELECT state, thread_id FROM hall_runs WHERE id = ?').get(run)).toEqual({ state: 'canceled', thread_id: null });
    expect(count('SELECT COUNT(*) AS n FROM message_versions WHERE body LIKE ?', `%${secret}%`)).toBe(0);
  });

  it('a judging already queued is ended, never asked: the judge never sees the task', async () => {
    const ag = await setup();
    const T = await task({ title: `${secret} title`, instruction: `${secret} instruction.`, entry_id: ag.a.id });
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [T] })).queued as string[];
    await toWindow();
    await pass();
    const r = h.sq.db.prepare('SELECT request_id FROM hall_runs WHERE id = ?').get(run) as { request_id: string };
    h.sq.inbox(P(ag.a.id), { claim: true });
    h.sq.submit({ sender: P(ag.a.id), binding: 'mcp', intent: 'reply', requestId: r.request_id, text: 'Done' });
    await pass();
    expect((h.sq.db.prepare('SELECT end_reason FROM hall_runs WHERE id = ?').get(run) as { end_reason: string }).end_reason).toBe('answered');
    const before = count('SELECT COUNT(*) AS n FROM message_versions WHERE body LIKE ?', `%${secret}%`);
    h.sq.db.prepare("INSERT INTO hall_judgings (id, run_id, judge_id, state, created_ms) VALUES ('hjd_1', ?, ?, 'queued', ?)").run(run, ag.c.id, h.sq.now());
    reserveRaw([T]);
    await pass();
    expect((h.sq.db.prepare("SELECT state FROM hall_judgings WHERE id = 'hjd_1'").get() as { state: string }).state).not.toMatch(/queued|asked/);
    expect(count('SELECT COUNT(*) AS n FROM message_versions WHERE body LIKE ?', `%${secret}%`)).toBe(before);
    expect(count("SELECT COUNT(*) AS n FROM hall_bench_threads WHERE role = 'judging'")).toBe(0);
  });
});

describe('QC-b2-5: the analyst is never given a task an experiment now holds out', () => {
  async function withJob() {
    const ag = await setup();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id })).status).toBe(200);
    const T = await task({ title: `${secret} title`, instruction: `${secret} instruction.`, entry_id: ag.a.id });
    const V2 = await task({ title: 'V2', entry_id: ag.a.id });
    const H = [await task({ title: 'H1', entry_id: ag.a.id, held_out: true }), await task({ title: 'H2', entry_id: ag.a.id, held_out: true })];
    const E1 = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [T, V2, ...H], baseline: {}, use_analyst: true })).experiment as { id: string }).id;
    const job = (h.sq.db.prepare("SELECT id FROM hall_jobs WHERE subject_id = ?").get(E1) as { id: string }).id;
    // E2 would hold T out: two held tasks of its own and two visible.
    const E2 = { goal: 'G2', variable: 'brief', task_ids: [T, await task({ title: 'H3', entry_id: ag.a.id, held_out: true }), await task({ title: 'V3', entry_id: ag.a.id }), await task({ title: 'V4', entry_id: ag.a.id })], baseline: {}, candidates: [{ brief: 'y' }] };
    return { ag, T, E1, job, E2 };
  }
  const holdT = (T: string) => h.sq.db.prepare('UPDATE hall_tasks SET held_out = 1 WHERE id = ?').run(T);
  const jobState = (id: string) => h.sq.db.prepare('SELECT state, note FROM hall_jobs WHERE id = ?').get(id) as { state: string; note: string | null };

  it('a task another experiment still going tries candidates on can’t be held out by a new one', async () => {
    const w = await withJob();
    holdT(w.T);
    const r = await h.api('POST', '/api/v1/hall/experiments', w.E2);
    expect([r.status, String(r.body.message)]).toEqual([409, expect.stringMatching(/another experiment still going/)]);
  });

  it('a queued job of an ended experiment is fenced when the task is held out; the analyst gets nothing of it', async () => {
    const w = await withJob();
    h.sq.db.prepare("UPDATE hall_experiments SET state = 'done' WHERE id = ?").run(w.E1);
    holdT(w.T);
    await post('/api/v1/hall/experiments', w.E2);
    expect(jobState(w.job)).toMatchObject({ state: 'canceled', note: expect.stringMatching(/held out/) });
    await toWindow();
    const out = nextJob(h.sq, P(w.ag.x.id));
    expect(out).toMatchObject({ job: null });
    expect(shows(out)).toBe(false);
  });

  it('a job the analyst has taken (its inputs disclosed) refuses the reservation, saying why', async () => {
    const w = await withJob();
    await toWindow();
    expect(nextJob(h.sq, P(w.ag.x.id))).toMatchObject({ job: { id: w.job } });
    h.sq.db.prepare("UPDATE hall_experiments SET state = 'done' WHERE id = ?").run(w.E1);
    holdT(w.T);
    const r = await h.api('POST', '/api/v1/hall/experiments', w.E2);
    expect([r.status, String(r.body.message)]).toEqual([409, expect.stringMatching(/analyst is working on a job/)]);
  });

  it('nextJob checks the reservation itself before leasing: a conflicting queued job is fenced, never disclosed', async () => {
    const w = await withJob();
    reserveRaw([w.T]);
    await toWindow();
    const out = nextJob(h.sq, P(w.ag.x.id));
    expect(out).toMatchObject({ job: null });
    expect(shows(out)).toBe(false);
    expect(jobState(w.job).state).toBe('canceled');
  });
});

describe('QC-b2-7: a blind side’s usage tells no model or effort', () => {
  it('one anonymous total while the pair is blind; the reports in full once it is revealed', async () => {
    const ag = await setup();
    const tasks = [await task({ title: 'One', entry_id: ag.a.id }), await task({ title: 'Two', entry_id: ag.a.id })];
    const cid = ((await post('/api/v1/hall/comparisons', { title: 'Who', kind: 'agent', a: { entry_id: ag.a.id }, b: { entry_id: ag.c.id }, task_ids: tasks })).comparison as { id: string }).id;
    const runs = h.sq.db.prepare('SELECT id, entry_id FROM hall_runs WHERE comparison_id = ?').all(cid) as { id: string; entry_id: string }[];
    const ins = h.sq.db.prepare('INSERT INTO hall_usage_reports (id, agent_id, request_id, thread_id, model, effort, tokens_in, tokens_out, minutes, created_ms) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of runs) {
      h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', verdict = NULL, turns = 1, started_ms = 0, ended_ms = 60000, thread_id = ? WHERE id = ?").run(`thr_${r.id}`, r.id);
      const model = r.entry_id === ag.a.id ? 'gpt-6-astra' : 'claude-opus-5-5';
      ins.run(newId('hallUsage'), r.entry_id, `thr_${r.id}`, model, 'xhigh', 100, 50, 2, 1);
      ins.run(newId('hallUsage'), r.entry_id, `thr_${r.id}`, model, 'xhigh', 10, 5, 1, 2);
    }
    type Side = { reported: { model: string | null; effort: string | null; tokens_in: number | null; agent: { name: string } }[] };
    const page = (await h.api('GET', `/api/v1/hall/comparisons/${cid}`)).body as { pairs: { task: { id: string }; rep: number; revealed: boolean; left: Side; right: Side }[] };
    const text = JSON.stringify(page);
    expect(text).not.toMatch(/gpt-6-astra|claude-opus-5-5|xhigh/);
    for (const p of page.pairs) {
      expect(p.revealed).toBe(false);
      for (const s of [p.left, p.right]) expect(s.reported).toEqual([{ id: '', agent: { id: '', name: 'An agent in the run' }, at: '', model: null, effort: null, tokens_in: 110, tokens_out: 55, minutes: 3 }]);
    }
    // Both sides of the first pair graded: that pair is shown, with its reports in full.
    const first = page.pairs[0]!;
    for (const side of ['left', 'right']) await post(`/api/v1/hall/comparisons/${cid}/grade`, { task_id: first.task.id, rep: first.rep, side, verdict: 'pass' });
    const shown = ((await h.api('GET', `/api/v1/hall/comparisons/${cid}`)).body as { pairs: { revealed: boolean; left: Side }[] }).pairs[0]!;
    expect(shown.revealed).toBe(true);
    expect(shown.left.reported).toHaveLength(2);
    expect(shown.left.reported[0]!.model).toMatch(/gpt-6-astra|claude-opus-5-5/);
  });
});
