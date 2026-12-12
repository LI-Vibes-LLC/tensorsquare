import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { stopRunTx, teardown } from '../src/hall/bench/teardown.js';
import { stopExperiment } from '../src/hall/research/experiments.js';
import { PLAYBOOKS } from '../src/hall/research/playbooks.js';
import { nextJob, submitJob } from '../src/hall/research/jobs.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC round h7 (TensorHall H7, with the h5 and h4 stop fixes): the stop matrix as a table, and
// each finding's own regression test, written to fail on the H7 code. Stand-in agents only.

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
const code = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return isSquareError(e) ? e.code : 'other';
  }
};
const count = (sql: string, ...args: unknown[]) => (h.sq.db.prepare(sql).get(...args) as { n: number }).n;

type Agents = { a: { id: string; key: string }; b: { id: string; key: string }; c: { id: string; key: string }; x: { id: string; key: string } };
async function setup(): Promise<Agents> {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Codex Two', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const x = await h.addAgent({ name: 'Analyst', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
  runner = a.id;
  return { a, b, c, x };
}
async function task(body: Record<string, unknown>) {
  const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'A job', instruction: 'Do the job.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.task as { id: string }).id;
}
async function post(p: string, body: unknown = {}) {
  const r = await h.api('POST', p, body);
  expect(r.status, `${p} ${JSON.stringify(r.body)}`).toBe(200);
  return r.body;
}
function answerRunning(): number {
  let n = 0;
  for (const r of h.sq.db.prepare("SELECT entry_id, request_id FROM hall_runs WHERE state = 'running'").all() as { entry_id: string; request_id: string }[]) {
    h.sq.inbox(P(r.entry_id), { claim: true });
    try {
      h.sq.submit({ sender: P(r.entry_id), binding: 'mcp', intent: 'reply', requestId: r.request_id, text: 'Done' });
      n++;
    } catch {
      // answered already
    }
  }
  return n;
}
function finish(cid: string, a: ('pass' | 'fail' | null)[], b: ('pass' | 'fail' | null)[]) {
  const pairs = h.sq.db.prepare('SELECT p.a_run, p.b_run FROM hall_ab_pairs p WHERE p.comparison_id = ? ORDER BY task_id').all(cid) as { a_run: string; b_run: string }[];
  const set = h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = ?, verdict = ?, turns = 1, started_ms = COALESCE(started_ms, 0), ended_ms = COALESCE(ended_ms, 60000) WHERE id = ?");
  pairs.forEach((p, i) => {
    set.run(a[i] === null ? 'not_picked_up' : 'answered', a[i], p.a_run);
    set.run(b[i] === null ? 'not_picked_up' : 'answered', b[i], p.b_run);
  });
}
let runner = '';
async function experimentTasks(checks: unknown[] = [{ kind: 'answered' }]) {
  const ids = { visible: [] as string[], held: [] as string[] };
  for (let i = 0; i < 4; i++) ids[i < 2 ? 'visible' : 'held'].push(await task({ title: i < 2 ? `Visible ${i}` : `Held ${i}`, instruction: `Job ${i}.`, entry_id: runner, held_out: i >= 2, checks }));
  return ids;
}

type Scope = { comparison?: string; judgings?: string[]; queuedRunsAllowed?: boolean };
/** What of bench work is still executable, within a scope: running or queued runs, live judgings, open bench threads, live
 *  questions from the Hall or agents' requests in its threads, taken analyst jobs. */
function live(scope: Scope = {}) {
  const runs = scope.comparison ? 'AND r.comparison_id = @c' : scope.judgings ? 'AND 0' : '';
  const jud = scope.comparison ? 'AND j.run_id IN (SELECT id FROM hall_runs WHERE comparison_id = @c)' : scope.judgings ? `AND j.id IN (${scope.judgings.map((x) => `'${x}'`).join(',')})` : '';
  const p = { c: scope.comparison ?? '' };
  const n = (sql: string) => (h.sq.db.prepare(sql).get(sql.includes('@c') ? p : {}) as { n: number }).n;
  const threads = `(SELECT thread_id FROM hall_runs r WHERE thread_id IS NOT NULL ${runs} UNION SELECT thread_id FROM hall_judgings j WHERE thread_id IS NOT NULL ${jud})`;
  return {
    runningRuns: n(`SELECT COUNT(*) AS n FROM hall_runs r WHERE state = 'running' ${runs}`),
    queuedRuns: scope.queuedRunsAllowed ? 0 : n(`SELECT COUNT(*) AS n FROM hall_runs r WHERE state = 'queued' ${runs}`),
    liveJudgings: n(`SELECT COUNT(*) AS n FROM hall_judgings j WHERE state IN ('queued','asked') ${jud}`),
    openThreads: n(`SELECT COUNT(*) AS n FROM hall_bench_threads WHERE open = 1 AND thread_id IN ${threads}`),
    liveRequests: n(
      `SELECT COUNT(*) AS n FROM requests q JOIN principals p ON p.id = q.asker_id WHERE q.state IN ('held','queued','delivered','claimed','needs_input') AND q.thread_id IN ${threads} AND (p.kind = 'agent' OR q.id IN (SELECT request_id FROM hall_runs WHERE request_id IS NOT NULL UNION SELECT request_id FROM hall_judgings WHERE request_id IS NOT NULL))`,
    ),
    takenJobs: scope.comparison || scope.judgings ? 0 : n("SELECT COUNT(*) AS n FROM hall_jobs WHERE state = 'taken'"),
  };
}
const NONE = { runningRuns: 0, queuedRuns: 0, liveJudgings: 0, openThreads: 0, liveRequests: 0, takenJobs: 0 };
function nothingLive(scope: Scope = {}) {
  expect(live(scope)).toEqual(NONE);
}

// ---- The stop matrix, as a table ----------------------------------------------------------

type Kind = 'run' | 'judging' | 'comparison' | 'trial' | 'final' | 'job';
type Work = { run?: string; comparison?: string; experiment?: string; job?: string; judgings?: string[] };
const trialOf = (experiment: string) => (h.sq.db.prepare('SELECT comparison_id FROM hall_trials WHERE experiment_id = ? AND comparison_id IS NOT NULL').get(experiment) as { comparison_id: string }).comparison_id;
async function experimentWith(body: Record<string, unknown>, checks?: unknown[]) {
  const t = await experimentTasks(checks);
  return ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, ...body })).experiment as { id: string }).id;
}
/** Builds one kind of live work, under way. */
async function build(kind: Kind, ag: Agents): Promise<Work> {
  await toWindow();
  if (kind === 'run') {
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id })] })).queued as string[];
    await pass();
    expect(h.sq.db.prepare('SELECT state FROM hall_runs WHERE id = ?').get(run)).toEqual({ state: 'running' });
    return { run };
  }
  if (kind === 'comparison') {
    const id = ((await post('/api/v1/hall/comparisons', { title: 'C', kind: 'agent', a: { entry_id: ag.a.id }, b: { entry_id: ag.b.id }, task_ids: [await task({ entry_id: ag.a.id }), await task({ entry_id: ag.a.id, title: 'Two' })] })).comparison as { id: string }).id;
    await pass();
    expect(count("SELECT COUNT(*) AS n FROM hall_runs WHERE comparison_id = ? AND state = 'running'", id)).toBeGreaterThan(0);
    return { comparison: id };
  }
  if (kind === 'judging') {
    // A judging inside an experiment's trial, so its parent (the comparison) and the experiment can each stop it.
    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: ag.c.id })).status).toBe(200);
    const experiment = await experimentWith({ candidates: [{ brief: 'Shorter.' }] }, []);
    await pass();
    for (let i = 0; i < 6 && !count("SELECT COUNT(*) AS n FROM hall_judgings WHERE state = 'asked'"); i++) {
      answerRunning();
      await pass();
    }
    const judgings = (h.sq.db.prepare("SELECT id FROM hall_judgings WHERE state = 'asked'").all() as { id: string }[]).map((j) => j.id);
    expect(judgings.length).toBeGreaterThan(0);
    return { experiment, comparison: trialOf(experiment), judgings };
  }
  if (kind === 'trial' || kind === 'final') {
    const experiment = await experimentWith({ candidates: [{ brief: 'Shorter.' }] });
    await pass();
    if (kind === 'trial') return { experiment, comparison: trialOf(experiment) };
    finish(trialOf(experiment), ['fail', 'fail'], ['pass', 'pass']);
    await pass(); // kept
    await pass(); // the final score started
    const e = h.sq.db.prepare('SELECT state, final_comparison_id FROM hall_experiments WHERE id = ?').get(experiment) as { state: string; final_comparison_id: string };
    expect(e.state).toBe('final');
    return { experiment, comparison: e.final_comparison_id };
  }
  expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id })).status).toBe(200);
  const experiment = await experimentWith({ use_analyst: true });
  const j = nextJob(h.sq, P(ag.x.id)) as { job: { id: string } };
  return { experiment, job: j.job.id };
}

type Stop = 'own' | 'comparison_cancel' | 'experiment_stop' | 'hall_off' | 'pause';
/** The matrix's cells. A cell the matrix maps to another (a trial's own Stop is its experiment's; a run's parent Stop is
 *  its comparison's cancel) is listed once, under the way it is really stopped. Budget refusal and custody lag fence
 *  starts (F); they have their own tests below and in hall-h4-qc and hall-h5-qc. */
const cells: [Kind, Stop][] = [
  ['run', 'own'], ['run', 'hall_off'], ['run', 'pause'],
  ['judging', 'own'], ['judging', 'comparison_cancel'], ['judging', 'experiment_stop'], ['judging', 'hall_off'], ['judging', 'pause'],
  ['comparison', 'own'], ['comparison', 'hall_off'], ['comparison', 'pause'],
  ['trial', 'comparison_cancel'], ['trial', 'experiment_stop'], ['trial', 'hall_off'], ['trial', 'pause'],
  ['final', 'comparison_cancel'], ['final', 'experiment_stop'], ['final', 'hall_off'], ['final', 'pause'],
  ['job', 'own'], ['job', 'experiment_stop'], ['job', 'hall_off'], ['job', 'pause'],
];
async function apply(kind: Kind, stop: Stop, w: Work): Promise<Scope> {
  if (stop === 'hall_off') {
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    return { queuedRunsAllowed: true };
  }
  if (stop === 'pause') {
    await post('/api/v1/pause', { paused: true });
    return { queuedRunsAllowed: true };
  }
  if (stop === 'experiment_stop') {
    await post(`/api/v1/hall/experiments/${w.experiment}/stop`);
    return {};
  }
  if (stop === 'comparison_cancel') {
    await post(`/api/v1/hall/comparisons/${w.comparison}/cancel`);
    return { comparison: w.comparison };
  }
  if (kind === 'run') await post(`/api/v1/hall/runs/${w.run}/cancel`);
  else if (kind === 'comparison') await post(`/api/v1/hall/comparisons/${w.comparison}/cancel`);
  else if (kind === 'job') await post(`/api/v1/hall/jobs/${w.job}/cancel`);
  else if (kind === 'judging') {
    // A judging's own end: its deadline (the run caps' minutes), found by the next pass.
    await later(21 * 60_000);
    await runBenchPass(h.sq);
    return { judgings: w.judgings };
  }
  return {};
}

describe('The stop matrix: every live kind of bench work, stopped every way, leaves nothing executable', () => {
  for (const [kind, stop] of cells) {
    it(`${kind} × ${stop}`, async () => {
      const ag = await setup();
      runner = ag.a.id;
      const w = await build(kind, ag);
      const scope = await apply(kind, stop, w);
      nothingLive(scope);
      // A pass afterwards (recovery, then whatever may go on) brings none of it back.
      await runBenchPass(h.sq);
      nothingLive(scope);
    }, 60_000);
  }

  // Crash at each step: the stop's own commit happened and the rest didn't (as the H7 code could leave it). The next
  // pass's recovery (paused or not) finishes it.
  const crashes: [string, Kind, (w: Work) => void, (w: Work) => Scope][] = [
    ['comparison cancelled, its runs still live', 'comparison', (w) => h.sq.db.prepare("UPDATE hall_comparisons SET state = 'canceled' WHERE id = ?").run(w.comparison), (w) => ({ comparison: w.comparison })],
    ['experiment stopped, its trial still live', 'trial', () => h.sq.db.prepare("UPDATE hall_experiments SET state = 'stopped'").run(), () => ({})],
    ['experiment stopped in its final score, still live', 'final', () => h.sq.db.prepare("UPDATE hall_experiments SET state = 'stopped'").run(), () => ({})],
    ['experiment stopped, its judging still asked', 'judging', () => h.sq.db.prepare("UPDATE hall_experiments SET state = 'stopped'").run(), () => ({})],
    ['paused, nothing torn down', 'run', () => h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('paused', '1', 'x')").run(), () => ({ queuedRunsAllowed: true })],
    ['Hall off, nothing torn down', 'judging', () => h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall', 'off', 'x')").run(), () => ({ queuedRunsAllowed: true })],
    ['run ended, its thread and question still live', 'run', (w) => h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'canceled' WHERE id = ?").run(w.run), () => ({})],
  ];
  for (const [what, kind, crash, scope] of crashes) {
    it(`recovery: ${what}`, async () => {
      const ag = await setup();
      runner = ag.a.id;
      const w = await build(kind, ag);
      crash(w);
      expect(live(scope(w))).not.toEqual(NONE);
      await runBenchPass(h.sq);
      nothingLive(scope(w));
    }, 60_000);
  }
});

// ---- Each finding -------------------------------------------------------------------------------------------------------

describe('QC-h7-1, QC-h7-2, QC-h7-3: the analyst under the budget, the pause and custody', () => {
  it('an API-billed analyst takes no job without a dollar budget, and reserves from it with one', async () => {
    const ag = await setup();
    await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id });
    await h.api('PUT', '/api/v1/hall/billing', { agent_id: ag.x.id, billing: 'api' });
    const t = await experimentTasks();
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, use_analyst: true });
    await toWindow();
    expect(nextJob(h.sq, P(ag.x.id))).toMatchObject({ job: null });
    await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 500, month_cents: 2500 } });
    expect(nextJob(h.sq, P(ag.x.id))).toMatchObject({ job: { kind: 'prompt_fix' } });
    expect(h.sq.db.prepare("SELECT cents FROM hall_budget_entries WHERE kind = 'analyst'").get()).toEqual({ cents: 25 });
  });

  it('paused, the analyst takes and returns nothing', async () => {
    const ag = await setup();
    await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id });
    const t = await experimentTasks();
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, use_analyst: true });
    await toWindow();
    const j = nextJob(h.sq, P(ag.x.id)) as { job: { id: string; lease: string } };
    h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('paused', '1', 'x')").run();
    expect(code(() => nextJob(h.sq, P(ag.x.id)))).toBe('PAUSED');
    expect(code(() => submitJob(h.sq, P(ag.x.id), { job_id: j.job.id, lease: j.job.lease, result: { candidates: [{ brief: 'x' }] } }))).toBe('PAUSED');
    expect(count('SELECT COUNT(*) AS n FROM hall_trials')).toBe(0);
  });

  it('while history is behind: no analyst chosen, no dollar budget raised, no job inputs disclosed', async () => {
    const ag = await setup();
    await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id });
    const t = await experimentTasks();
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, use_analyst: true });
    await toWindow();
    h.sq.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
    // Something new in history the custodian can't take, then 31 seconds.
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: null })).status).toBe(200);
    h.clock.advance(31_000);
    await h.worker.tick();
    expect(h.sq.journal.lagExceeded()).toBe(true);
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id })).body.error).toBe('CUSTODY_LAG');
    expect((await h.api('PUT', '/api/v1/hall/budget/dollars', { budget: { night_cents: 100, month_cents: 100 } })).body.error).toBe('CUSTODY_LAG');
    expect(code(() => nextJob(h.sq, P(ag.x.id)))).toBe('CUSTODY_LAG');
  });
});

describe('QC-h7-4, QC-h7-5: pause and comparison cancel tear down what is running', () => {
  it('pausing ends a running run and cancels its question at once', async () => {
    const ag = await setup();
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id })] })).queued as string[];
    await toWindow();
    await pass();
    const req = (h.sq.db.prepare('SELECT request_id FROM hall_runs WHERE id = ?').get(run) as { request_id: string }).request_id;
    await post('/api/v1/pause', { paused: true });
    expect(h.sq.db.prepare('SELECT state, end_reason FROM hall_runs WHERE id = ?').get(run)).toEqual({ state: 'ended', end_reason: 'paused' });
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(req) as { state: string }).state).toBe('canceled');
  });

  it('cancelling a comparison ends its running runs and its judgings, and makes no new judging', async () => {
    const ag = await setup();
    await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: ag.c.id });
    const id = ((await post('/api/v1/hall/comparisons', { title: 'C', kind: 'agent', a: { entry_id: ag.a.id }, b: { entry_id: ag.b.id }, task_ids: [await task({ entry_id: ag.a.id, checks: [] }), await task({ entry_id: ag.a.id, title: 'Two', checks: [] })] })).comparison as { id: string }).id;
    await toWindow();
    await pass();
    answerRunning();
    await pass(); // two runs answered: their judgings queued or asked
    await post(`/api/v1/hall/comparisons/${id}/cancel`);
    nothingLive();
    expect(count("SELECT COUNT(*) AS n FROM hall_judgings WHERE state IN ('queued','asked')")).toBe(0);
  });
});

describe('QC-h7-6, QC-h7-7: a trial or final is made whole or not at all; a stop wins over progress', () => {
  it('a crash while linking a trial leaves no comparison behind; the next pass makes exactly one', async () => {
    await setup();
    const t = await experimentTasks();
    const id = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, candidates: [{ brief: 'Shorter.' }] })).experiment as { id: string }).id;
    await toWindow();
    const prepare = h.sq.db.prepare.bind(h.sq.db);
    h.sq.db.prepare = ((sql: string) => {
      if (sql.startsWith("UPDATE hall_trials SET state = 'running'")) throw new Error('crash');
      return prepare(sql);
    }) as typeof h.sq.db.prepare;
    try {
      await pass();
    } finally {
      h.sq.db.prepare = prepare;
    }
    // Nothing half-made: no comparison, no run; the trial says why it didn't start.
    expect(count('SELECT COUNT(*) AS n FROM hall_comparisons')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM hall_runs')).toBe(0);
    expect(h.sq.db.prepare('SELECT state, comparison_id, note FROM hall_trials WHERE experiment_id = ?').get(id)).toEqual({ state: 'dropped', comparison_id: null, note: 'crash' });
    // A real crash (the process gone before the drop): the trial is still queued; the next pass makes exactly one.
    h.sq.db.prepare("UPDATE hall_trials SET state = 'queued', note = NULL, ended_ms = NULL WHERE experiment_id = ?").run(id);
    await pass();
    expect(count('SELECT COUNT(*) AS n FROM hall_comparisons')).toBe(1);
    expect(h.sq.db.prepare('SELECT state FROM hall_trials WHERE experiment_id = ?').get(id)).toEqual({ state: 'running' });
  });

  it('a trial’s result never overwrites a Stop', async () => {
    await setup();
    const t = await experimentTasks();
    const id = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, candidates: [{ brief: 'Shorter.' }] })).experiment as { id: string }).id;
    await toWindow();
    await pass();
    const tr = h.sq.db.prepare('SELECT comparison_id FROM hall_trials WHERE experiment_id = ?').get(id) as { comparison_id: string };
    finish(tr.comparison_id, ['fail', 'fail'], ['pass', 'pass']);
    // The pass reads the experiment as running; the owner's Stop lands right after that read.
    const prepare = h.sq.db.prepare.bind(h.sq.db);
    h.sq.db.prepare = ((sql: string) => {
      const st = prepare(sql);
      if (!sql.startsWith("SELECT * FROM hall_experiments WHERE state IN ('running','waiting','final')")) return st;
      const all = st.all.bind(st);
      st.all = ((...args: unknown[]) => {
        const rows = all(...args);
        h.sq.db.prepare = prepare;
        stopExperiment(h.sq, owner(), id);
        return rows;
      }) as typeof st.all;
      return st;
    }) as typeof h.sq.db.prepare;
    try {
      await pass();
    } finally {
      h.sq.db.prepare = prepare;
    }
    expect(h.sq.db.prepare('SELECT state, best_trial_id, final_comparison_id FROM hall_experiments WHERE id = ?').get(id)).toEqual({ state: 'stopped', best_trial_id: null, final_comparison_id: null });
    expect(count("SELECT COUNT(*) AS n FROM hall_runs WHERE state IN ('queued','running')")).toBe(0);
  });
});

describe('QC-h7-8: held-out tasks can’t be read or run before the final score', () => {
  it('no task page, no run, no comparison, no name on the bench or the experiment until then', async () => {
    const ag = await setup();
    const t = await experimentTasks();
    const id = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, candidates: [{ brief: 'Shorter.' }] })).experiment as { id: string }).id;
    const held = t.held[0]!;
    expect((await h.api('GET', `/api/v1/hall/tasks/${held}`)).status).toBe(409);
    expect((await h.api('POST', '/api/v1/hall/runs', { task_ids: [held] })).status).toBe(409);
    expect((await h.api('POST', '/api/v1/hall/comparisons', { title: 'C', kind: 'agent', a: { entry_id: ag.a.id }, b: { entry_id: ag.b.id }, task_ids: [held, t.visible[0]] })).status).toBe(409);
    const bench = (await h.api('GET', '/api/v1/hall/bench')).body as { tasks: { id: string; title: string; instruction: string }[] };
    expect(bench.tasks.find((x) => x.id === held)).toMatchObject({ title: 'Held out by an experiment', instruction: '' });
    const page = (await h.api('GET', `/api/v1/hall/experiments/${id}`)).body as { experiment: { held: unknown[]; held_count: number } };
    expect(page.experiment).toMatchObject({ held: [], held_count: 2 });
    await post(`/api/v1/hall/experiments/${id}/stop`);
    expect((await h.api('GET', `/api/v1/hall/tasks/${held}`)).status).toBe(200);
  });
});

describe('QC-h7-9: a blind pair shows only pair-level progress until both sides finish', () => {
  it('one side running and the other waiting tells nothing', async () => {
    const ag = await setup();
    const id = ((await post('/api/v1/hall/comparisons', { title: 'W', kind: 'words', a: {}, b: { brief: 'Shorter.' }, task_ids: [await task({ entry_id: ag.a.id }), await task({ entry_id: ag.a.id, title: 'Two' })] })).comparison as { id: string }).id;
    await toWindow();
    await pass();
    expect(count("SELECT COUNT(*) AS n FROM hall_runs WHERE comparison_id = ? AND state = 'running'", id)).toBe(1);
    const page = (await h.api('GET', `/api/v1/hall/comparisons/${id}`)).body as { pairs: { progress: string; left: { state: string; answer: unknown }; right: { state: string } }[] };
    for (const p of page.pairs) {
      expect(p.left.state).toBe(p.right.state);
      expect(p.left.answer).toBeNull();
    }
    expect(page.pairs.some((p) => p.progress === 'in_progress')).toBe(true);
  });
});

describe('QC-h7-10, QC-h7-11: programs that can’t run are refused or blocked, never silently empty', () => {
  it('more visible tasks than one comparison takes is refused', async () => {
    const ag = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 11; i++) ids.push(await task({ entry_id: ag.a.id, title: `V${i}` }));
    for (let i = 0; i < 2; i++) ids.push(await task({ entry_id: ag.a.id, title: `H${i}`, held_out: true }));
    expect((await h.api('POST', '/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, candidates: [{ brief: 'x' }] })).status).toBe(400);
  });

  it('a final score that can’t start blocks that experiment, says why, and the rest of the bench goes on', async () => {
    const ag = await setup();
    const t = await experimentTasks();
    const id = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, candidates: [{ brief: 'Shorter.' }] })).experiment as { id: string }).id;
    await toWindow();
    await pass();
    const tr = h.sq.db.prepare('SELECT comparison_id FROM hall_trials WHERE experiment_id = ?').get(id) as { comparison_id: string };
    finish(tr.comparison_id, ['fail', 'fail'], ['pass', 'pass']);
    await pass(); // kept
    // A held-out task goes (archived) before the final score starts.
    h.sq.db.prepare("UPDATE hall_tasks SET state = 'archived' WHERE id = ?").run(t.held[0]);
    const [other] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.c.id, title: 'Unrelated' })] })).queued as string[];
    await pass();
    const e = h.sq.db.prepare('SELECT state, result FROM hall_experiments WHERE id = ?').get(id) as { state: string; result: string };
    expect(e.state).toBe('blocked');
    expect(JSON.parse(e.result).blocked).toBeTruthy();
    expect((h.sq.db.prepare('SELECT state FROM hall_runs WHERE id = ?').get(other) as { state: string }).state).toBe('running');
  });
});

describe('QC-h7-12: grading interrupted after a stop is finished by the next pass', () => {
  it('a run whose grading fails as it ends is still ended at once, and graded by the next pass', async () => {
    const ag = await setup();
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id })] })).queued as string[];
    await toWindow();
    await pass();
    answerRunning();
    // Grading breaks once, in the pass that ends the run (as a crash between the stop and the grading would).
    const prepare = h.sq.db.prepare.bind(h.sq.db);
    let broken = false;
    h.sq.db.prepare = ((sql: string) => {
      if (!broken && sql.startsWith('INSERT INTO hall_grades') && sql.includes("'check'")) {
        broken = true;
        throw new Error('crash while grading');
      }
      return prepare(sql);
    }) as typeof h.sq.db.prepare;
    try {
      await pass().catch(() => undefined);
    } finally {
      h.sq.db.prepare = prepare;
    }
    expect(broken).toBe(true);
    expect(h.sq.db.prepare('SELECT state, verdict FROM hall_runs WHERE id = ?').get(run)).toEqual({ state: 'ended', verdict: null });
    expect(count('SELECT COUNT(*) AS n FROM hall_bench_threads WHERE open = 1')).toBe(0);
    await pass();
    expect(count("SELECT COUNT(*) AS n FROM hall_grades WHERE run_id = ? AND grader = 'check'", run)).toBe(1);
    expect(h.sq.db.prepare('SELECT verdict FROM hall_runs WHERE id = ?').get(run)).toEqual({ verdict: 'pass' });
  });

  it('the teardown and the grading are separate: a stop committed alone is graded later', async () => {
    const ag = await setup();
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: ag.a.id })] })).queued as string[];
    await toWindow();
    await pass();
    answerRunning();
    const row = h.sq.db.prepare('SELECT * FROM hall_runs WHERE id = ?').get(run) as Parameters<typeof stopRunTx>[2];
    teardown(h.sq, () => stopRunTx(h.sq, owner(), row, 'answered')); // the stop committed, then the "crash"
    expect(count("SELECT COUNT(*) AS n FROM hall_grades WHERE run_id = ? AND grader = 'check'", run)).toBe(0);
    await pass();
    expect(count("SELECT COUNT(*) AS n FROM hall_grades WHERE run_id = ? AND grader = 'check'", run)).toBe(1);
    expect(h.sq.db.prepare('SELECT verdict, finalize_pending FROM hall_runs WHERE id = ?').get(run)).toEqual({ verdict: 'pass', finalize_pending: 0 });
  });
});

describe('QC-h7-13: a submission the job was taken back from creates nothing', () => {
  it('cancelled between its checks and its write: refused, no proposals', async () => {
    const ag = await setup();
    await h.api('PUT', '/api/v1/hall/analyst', { agent_id: ag.x.id });
    const t = await experimentTasks();
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, use_analyst: true });
    await toWindow();
    const j = nextJob(h.sq, P(ag.x.id)) as { job: { id: string; lease: string } };
    const schema = PLAYBOOKS.prompt_fix.result;
    const parse = schema.safeParse.bind(schema);
    (schema as { safeParse: typeof parse }).safeParse = ((v: unknown) => {
      h.sq.db.prepare("UPDATE hall_jobs SET state = 'canceled' WHERE id = ?").run(j.job.id);
      return parse(v);
    }) as typeof parse;
    try {
      expect(code(() => submitJob(h.sq, P(ag.x.id), { job_id: j.job.id, lease: j.job.lease, result: { candidates: [{ brief: 'Shorter.' }] } }))).toBe('CONFLICT');
    } finally {
      (schema as { safeParse: typeof parse }).safeParse = parse;
    }
    expect(count('SELECT COUNT(*) AS n FROM hall_trials')).toBe(0);
  });
});

describe('QC-h7-14: Tested needs every held-out task scored', () => {
  it('a final score with a held-out task left out is not Tested, and says how many are missing', async () => {
    await setup();
    const t = await experimentTasks();
    const id = ((await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: [...t.visible, ...t.held], baseline: {}, candidates: [{ brief: 'Shorter.' }] })).experiment as { id: string }).id;
    await toWindow();
    await pass();
    finish((h.sq.db.prepare('SELECT comparison_id FROM hall_trials WHERE experiment_id = ?').get(id) as { comparison_id: string }).comparison_id, ['fail', 'fail'], ['pass', 'pass']);
    await pass();
    await pass();
    const final = (h.sq.db.prepare('SELECT final_comparison_id FROM hall_experiments WHERE id = ?').get(id) as { final_comparison_id: string }).final_comparison_id;
    finish(final, ['pass', null], ['pass', null]);
    await pass();
    const e = h.sq.db.prepare('SELECT state, result FROM hall_experiments WHERE id = ?').get(id) as { state: string; result: string };
    expect(e.state).toBe('done');
    expect(JSON.parse(e.result)).toMatchObject({ complete: false, missing: 1, label: 'untested idea' });
    expect(h.sq.db.prepare('SELECT label FROM hall_suggestion_drafts').get()).toEqual({ label: 'untested idea' });
  });
});
