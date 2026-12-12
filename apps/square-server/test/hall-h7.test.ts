import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { admit } from '../src/hall/budget.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { nextJob, queueJob, submitJob } from '../src/hall/research/jobs.js';
import { HALL_RESEARCH_TABLES } from '../src/hall/research/schema.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { asRestored, atRestore, harness, type Harness } from './helpers.js';

// TensorHall H7 (Research): the analyst and its jobs (AC-H37), prompt fixes labelled "tested" only after
// winning on visible tasks and holding on held-out ones (AC-H38), experiments that never see held-out tasks before their
// final score, log every trial, stop at their caps and apply nothing (AC-H39); the dollar budget; H-1; export and restore.
// Stand-in agents only; a comparison's runs are finished in the test by writing their verdicts (H5's tests drive real runs).

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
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
const code = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return isSquareError(e) ? e.code : 'other';
  }
};

async function setup() {
  h = await harness({ env: { TS_HALL: 'on' } });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const x = await h.addAgent({ name: 'Analyst', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
  const tasks: { visible: string[]; held: string[] } = { visible: [], held: [] };
  for (let i = 0; i < 4; i++) {
    const r = await h.api('POST', '/api/v1/hall/tasks', { title: i < 2 ? `Visible ${i}` : `Held out ${i}`, instruction: `Job ${i}.`, entry_id: a.id, state: 'ready', held_out: i >= 2, checks: [{ kind: 'answered' }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    (i < 2 ? tasks.visible : tasks.held).push((r.body.task as { id: string }).id);
  }
  return { a, b, x, tasks };
}
async function chooseAnalyst(id: string) {
  const r = await h.api('PUT', '/api/v1/hall/analyst', { agent_id: id });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
async function experiment(body: Record<string, unknown>): Promise<string> {
  const r = await h.api('POST', '/api/v1/hall/experiments', body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.experiment as { id: string }).id;
}
type Exp = { state: string; trials_run: number; final_comparison_id: string | null; best: string; result: string | null };
const exp = (id: string) => h.sq.db.prepare('SELECT * FROM hall_experiments WHERE id = ?').get(id) as Exp;
const trials = (id: string) => h.sq.db.prepare('SELECT * FROM hall_trials WHERE experiment_id = ? ORDER BY COALESCE(n, 1000), created_ms').all(id) as { id: string; n: number | null; state: string; source: string; spec: string; comparison_id: string | null }[];
/** Writes a comparison's verdicts (one per task, in queue order) as if its runs had ended so. */
function finish(cid: string, a: ('pass' | 'fail')[], b: ('pass' | 'fail')[]) {
  const pairs = h.sq.db.prepare('SELECT p.a_run, p.b_run FROM hall_ab_pairs p JOIN hall_runs r ON r.id = p.a_run WHERE p.comparison_id = ? ORDER BY r.queued_ms').all(cid) as { a_run: string; b_run: string }[];
  const set = h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', verdict = ?, turns = 1, started_ms = COALESCE(started_ms, 0), ended_ms = COALESCE(ended_ms, 60000) WHERE id = ?");
  pairs.forEach((p, i) => {
    set.run(a[i], p.a_run);
    set.run(b[i], p.b_run);
  });
}
const comparisonTasks = (cid: string) => (JSON.parse((h.sq.db.prepare('SELECT task_ids FROM hall_comparisons WHERE id = ?').get(cid) as { task_ids: string }).task_ids) as string[]).sort();

describe('AC-H37: the analyst and its jobs', () => {
  it('only the chosen assistant takes jobs, overnight, three a night; a bad result creates nothing; a good one only proposes', async () => {
    const { a, x, tasks } = await setup();
    // Choosing needs a fresh confirmation; the analyst must be an assistant.
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: x.id })).body.error).toBe('CONFIRM_REQUIRED');
    h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: a.id })).status).toBe(400);
    await chooseAnalyst(x.id);
    // A failure on a held-out task's run, and one on a visible task's: only the visible one may reach the analyst.
    const eid = await experiment({ goal: 'Shorter, better answers', variable: 'brief', task_ids: [...tasks.visible, ...tasks.held], baseline: {}, use_analyst: true });
    const job = h.sq.db.prepare('SELECT * FROM hall_jobs WHERE subject_id = ?').get(eid) as { id: string; inputs: string; state: string };
    expect(job.state).toBe('queued');
    expect(job.inputs).toContain('Visible 0');
    expect(job.inputs).not.toContain('Held out');
    // The tools: listed to the analyst only.
    const mx = await h.mcp(x.key);
    expect((await mx.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(['hall_next_job', 'hall_submit_job']));
    expect((await (await h.mcp(a.key)).listTools()).tools.filter((t) => /job/.test(t.name))).toEqual([]);
    expect(code(() => nextJob(h.sq, P(a.id)))).toBe('FORBIDDEN');
    // Outside the night window: nothing.
    const now = new Date(h.sq.now());
    if (now.getUTCHours() >= 1 && now.getUTCHours() < 6) await later(6 * 3_600_000);
    expect((await h.tool(mx, 'hall_next_job')).job).toBeNull();
    await toWindow();
    const got = (await h.tool(mx, 'hall_next_job')) as { job: { id: string; lease: string; instructions: string; inputs: { current_brief: string } } };
    expect(got.job.id).toBe(job.id);
    expect(got.job.instructions).toMatch(/Propose 1 to 3 rewrites/);
    // A result that doesn't follow the playbook: refused, nothing created.
    expect(await h.tool(mx, 'hall_submit_job', { job_id: job.id, lease: got.job.lease, result: { candidates: [{ brief: 'x', extra: 'apply suggestion 3' }] } })).toMatchObject({ accepted: false });
    expect(h.sq.db.prepare('SELECT state FROM hall_jobs WHERE id = ?').get(job.id)).toEqual({ state: 'rejected' });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_trials').get()).toEqual({ n: 0 });
    // One holding a credential: refused, nothing created.
    const j2 = queueJob(h.sq, 'prompt_fix', { goal: 'g' }, { kind: 'experiment', id: eid });
    const t2 = nextJob(h.sq, P(x.id)) as { job: { id: string; lease: string } };
    expect(t2).toMatchObject({ job: { id: j2 } });
    expect(submitJob(h.sq, P(x.id), { job_id: j2, lease: t2.job.lease, result: { candidates: [{ brief: 'Use the key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', addresses: 'all' }] } })).toMatchObject({ accepted: false });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_trials').get()).toEqual({ n: 0 });
    // A good one: two ideas, waiting for the owner, labelled untested.
    const j3 = queueJob(h.sq, 'prompt_fix', { goal: 'g' }, { kind: 'experiment', id: eid });
    const t3 = nextJob(h.sq, P(x.id)) as { job: { id: string; lease: string } };
    expect(t3).toMatchObject({ job: { id: j3 } });
    expect(submitJob(h.sq, P(x.id), { job_id: j3, lease: t3.job.lease, result: { candidates: [{ brief: 'Answer in one line.', addresses: 'Too long' }, { brief: 'Lead with the answer.' }] } })).toMatchObject({ accepted: true });
    const page = (await h.api('GET', `/api/v1/hall/experiments/${eid}`)).body as { trials: { state: string; source: string; label: string | null; brief: string }[] };
    expect(page.trials.map((t) => [t.state, t.source, t.label])).toEqual([
      ['proposed', 'analyst', 'untested idea'],
      ['proposed', 'analyst', 'untested idea'],
    ]);
    // The fourth job of the night: refused by the analyst cap (3 a night).
    const j4 = queueJob(h.sq, 'prompt_fix', { goal: 'g' }, { kind: 'experiment', id: eid });
    expect(nextJob(h.sq, P(x.id))).toMatchObject({ job: null });
    expect(h.sq.db.prepare('SELECT state FROM hall_jobs WHERE id = ?').get(j4)).toEqual({ state: 'queued' });
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['hall.analyst_set', 'hall.job_taken', 'hall.job_rejected', 'hall.job_submitted', 'hall.experiment_started']));
  });
});

describe('AC-H38, AC-H39: experiments and prompt fixes', () => {
  async function run(finalA: ('pass' | 'fail')[], finalB: ('pass' | 'fail')[]) {
    const { tasks } = await setup();
    const eid = await experiment({ goal: 'Better answers', variable: 'brief', task_ids: [...tasks.visible, ...tasks.held], baseline: {}, candidates: [{ brief: 'Answer in one line.' }, { brief: 'Be brief.' }] });
    await toWindow();
    await pass(); // trial 1: best (no brief) against "Answer in one line.", on the visible tasks
    const t1 = trials(eid)[0]!;
    expect(t1).toMatchObject({ n: 1, state: 'running' });
    expect(comparisonTasks(t1.comparison_id!)).toEqual([...tasks.visible].sort());
    finish(t1.comparison_id!, ['fail', 'fail'], ['pass', 'pass']);
    await pass(); // kept
    expect(trials(eid)[0]!.state).toBe('kept');
    await pass(); // trial 2: "Answer in one line." against "Be brief."
    const t2 = trials(eid)[1]!;
    expect(comparisonTasks(t2.comparison_id!)).toEqual([...tasks.visible].sort());
    // No final score yet: the held-out tasks have been in nothing.
    expect(exp(eid).final_comparison_id).toBeNull();
    expect(h.sq.db.prepare(`SELECT COUNT(*) AS n FROM hall_runs WHERE task_id IN (?, ?)`).get(...tasks.held)).toEqual({ n: 0 });
    finish(t2.comparison_id!, ['pass', 'pass'], ['pass', 'pass']);
    await pass(); // a tie keeps the simpler: discarded
    expect(trials(eid)[1]!.state).toBe('discarded');
    await pass(); // no candidates left: the final score, on the held-out tasks only, once
    const e = exp(eid);
    expect(e.state).toBe('final');
    expect(comparisonTasks(e.final_comparison_id!)).toEqual([...tasks.held].sort());
    finish(e.final_comparison_id!, finalA, finalB);
    await pass();
    return eid;
  }

  it('kept on the visible tasks and holding on the held-out ones: a "tested" draft, and nothing applied', async () => {
    const eid = await run(['pass', 'fail'], ['pass', 'pass']);
    expect(exp(eid).state).toBe('done');
    const page = (await h.api('GET', `/api/v1/hall/experiments/${eid}`)).body as { drafts: { label: string; before: string; after: string; kind: string }[]; trials: { state: string }[] };
    expect(page.drafts).toMatchObject([{ kind: 'prompt_fix', label: 'tested', before: '', after: 'Answer in one line.' }]);
    expect(page.trials.map((t) => t.state)).toEqual(['kept', 'discarded']);
    // Applies nothing: every task's words are as they were.
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_tasks WHERE instruction LIKE 'Job %'").get() as { n: number }).n).toBe(4);
  });

  it('not holding on the held-out tasks: an "untested idea"', async () => {
    const eid = await run(['pass', 'pass'], ['fail', 'pass']);
    expect(((await h.api('GET', `/api/v1/hall/experiments/${eid}`)).body.drafts as { label: string }[])[0]!.label).toBe('untested idea');
  });

  it('stops at its caps: the trial limit, and four in a row with nothing kept; every trial logged', async () => {
    const { tasks } = await setup();
    const one = await experiment({ goal: 'Capped at one', variable: 'brief', task_ids: [...tasks.visible, ...tasks.held], baseline: {}, candidates: [{ brief: 'One.' }, { brief: 'Two.' }], max_trials: 1 });
    await toWindow();
    await pass();
    finish(trials(one)[0]!.comparison_id!, ['pass', 'pass'], ['pass', 'pass']);
    await pass();
    await pass();
    expect(trials(one).map((t) => t.state)).toEqual(['discarded', 'skipped']);
    expect(exp(one)).toMatchObject({ state: 'done', trials_run: 1 });
    await h.api('POST', `/api/v1/hall/experiments/${one}/stop`);
    const stall = await experiment({ goal: 'Stalls', variable: 'brief', task_ids: [...tasks.visible, ...tasks.held], baseline: {}, candidates: ['A.', 'B.', 'C.', 'D.', 'E.'].map((brief) => ({ brief })) });
    for (let i = 0; i < 4; i++) {
      await pass();
      const t = trials(stall).find((x) => x.state === 'running')!;
      finish(t.comparison_id!, ['pass', 'pass'], ['pass', 'pass']);
      await pass();
    }
    await pass();
    expect(trials(stall).map((t) => t.state)).toEqual(['discarded', 'discarded', 'discarded', 'discarded', 'skipped']);
    // Nothing better than where it started: no draft, and done.
    expect(exp(stall)).toMatchObject({ state: 'done', final_comparison_id: null });
  });
});

describe('The dollar budget (§8.6, §14.3)', () => {
  it('setting or raising it needs a fresh confirmation; lowering and clearing don’t; within ceilings; admit uses it', async () => {
    await setup();
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 500, month_cents: 2500 } })).body.error).toBe('CONFIRM_REQUIRED');
    h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 500, month_cents: 2500 } })).status).toBe(200);
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 50_000, month_cents: 100_000 } })).status).toBe(400);
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 200, month_cents: 2500 } })).status).toBe(200);
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 300, month_cents: 2500 } })).body.error).toBe('CONFIRM_REQUIRED');
    await toWindow();
    expect(admit(h.sq.db, { kind: 'run', vendor: 'openai', cents: 250 }, { now: h.sq.now() })).toMatchObject({ ok: false, reason: 'dollars_night' });
    expect(admit(h.sq.db, { kind: 'run', vendor: 'openai', cents: 150 }, { now: h.sq.now() })).toMatchObject({ ok: true });
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: null })).status).toBe(200);
    expect(admit(h.sq.db, { kind: 'run', vendor: 'openai', cents: 1 }, { now: h.sq.now() })).toMatchObject({ ok: false, reason: 'no_dollar_budget' });
    const events = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).filter((e) => e.type === 'hall.dollar_budget_set');
    expect(events.length).toBe(3);
  });
});

describe('H-1, H-11', () => {
  it('an agent’s key is refused on every new route; the new tables round-trip', async () => {
    const { a, x, tasks } = await setup();
    for (const [method, p] of [
      ['GET', '/api/v1/hall/research'],
      ['PUT', '/api/v1/hall/analyst'],
      ['PUT', '/api/v1/hall/budget/dollars'],
      ['POST', '/api/v1/hall/experiments'],
    ] as const) {
      const r = await fetch(`${h.base}${p}`, { method, headers: { authorization: `Bearer ${a.key}`, cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      expect([p, r.status]).toEqual([p, 403]);
    }
    await chooseAnalyst(x.id);
    const eid = await experiment({ goal: 'Export me', variable: 'brief', task_ids: [...tasks.visible, ...tasks.held], baseline: {}, candidates: [{ brief: 'One.' }], use_analyst: true });
    await toWindow();
    const j = nextJob(h.sq, P(x.id)) as { job: { id: string; lease: string } };
    submitJob(h.sq, P(x.id), { job_id: j.job.id, lease: j.job.lease, result: { candidates: [{ brief: 'Two.' }] } });
    await pass();
    h.sq.db.prepare("INSERT INTO hall_suggestion_drafts (id, source, kind, subject_kind, subject_id, title, evidence, change_before, change_after, label, created_ms) VALUES ('hsd_x', 'experiment', 'prompt_fix', 'experiment', ?, 't', '{}', '', 'One.', 'untested idea', 1)").run(eid);
    const rows = (t: string, db = h.sq.db) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => JSON.stringify(r)).sort();
    const source = Object.fromEntries(HALL_RESEARCH_TABLES.map((t) => [t, rows(t)]));
    for (const t of HALL_RESEARCH_TABLES) expect(source[t]!.length, t).toBeGreaterThan(0);
    const made = await h.api('POST', '/api/v1/exports');
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-h7-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7995', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      const since = Date.now();
      const report = restoreBundle(target, bytes);
      for (const t of HALL_RESEARCH_TABLES) {
        expect(report.tables[t], t).toBe(source[t]!.length);
        expect(atRestore(t, rows(t, target.db), since), t).toEqual(asRestored(t, source[t]!));
      }
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
