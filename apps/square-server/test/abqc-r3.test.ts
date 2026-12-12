import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError, newId } from '@tensorsquare/contracts';
import { backupAndPrune, createBackup, listBackups, verifyBackup } from '../src/backup/backups.js';
import { costsView } from '../src/hall/bench/costs.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { nextJob, submitJob } from '../src/hall/research/jobs.js';
import { PLAYBOOKS } from '../src/hall/research/playbooks.js';
import { raiseRung } from '../src/hall/shape/ladder.js';
import { runHallShape } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// End-to-end QC sweep, round 3: a test for each confirmed item the Square's own code can show, run
// on the round-3 code first. M3-13 is with the dispatcher's tests (feed-dispatch.test.ts), M3-17 with the real
// Bank (abqc-r3-bank.test.ts); the deploy scripts' items are in deploy/test/restore-harness.sh.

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

const setStatus = async (id: string, status: 'disabled' | 'active') => {
  fresh();
  const r = await h.api('PATCH', `/api/v1/agents/${id}`, { status });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const benchThread = (thread: string, members: string[], rules?: object) => {
  h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms, rules) VALUES (?, 'run', 'hrn_x', 1, 15, ?, ?)").run(thread, h.sq.now() + 60 * MIN, rules ? JSON.stringify(rules) : null);
  for (const m of members) h.sq.db.prepare('INSERT INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)').run(thread, m);
};
const shipHistory = async () => {
  h.sq.journal.sealDue(true);
  await h.sq.journal.shipPending();
};
/** Damages a shipped custody segment in place (name unchanged); returns a function that puts it back. */
const damageCustody = () => {
  const dir = path.join(h.sq.config.custodyDir, 'segments');
  const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith('.json'))!);
  const original = fs.readFileSync(file);
  const obj = JSON.parse(original.toString('utf8')) as { events: { type: string }[] };
  obj.events[0]!.type = `${obj.events[0]!.type}x`;
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, JSON.stringify(obj));
  return () => fs.writeFileSync(file, original);
};
const toUtcHour = (hour: number) => {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0, 0);
  if (t <= now) t += DAY;
  h.clock.advance(t - now);
};

describe('M3-1: disabling a loop’s reviewer withdraws the writer’s opening question', () => {
  it('the run ends, and the writer’s inbox no longer hands its question over', async () => {
    const { a, c } = await setup();
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf()] }));
    await apply(id);
    const out = await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`);
    await setStatus(c.id, 'disabled');
    expect(h.sq.inbox(P(a.id), { claim: true }).filter((i) => i.thread_id === out.thread_id)).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM requests WHERE thread_id = ? AND state IN ('held','queued','delivered','claimed','needs_input')", out.thread_id)).toBe(0);
  });
});

describe('M3-2: a plan under test applies its limits as the live gate would', () => {
  it('a candidate cap on an agent’s line to the owner is enforced in the test run', async () => {
    const { a } = await setup();
    const t = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [a.id], text: 'Start here.' }).thread_id;
    h.sq.inbox(P(a.id), { claim: true });
    benchThread(t, [a.id, h.sq.ownerId()], { plan: 'Candidate (version 2)', holds: [], caps: { [`${a.id}>${h.sq.ownerId()}`]: 1 }, rungs: {}, loops: [] });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t, to: [h.sq.ownerId()], text: 'First, to you.' });
    expect(await code(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t, to: [h.sq.ownerId()], text: 'Second, to you.' }))).toBe('HALL_LIMIT');
  });

  it('a candidate rung counts open questions to agents only, as the live gate does', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    const t = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [a.id], text: 'Start here.' }).thread_id;
    h.sq.inbox(P(a.id), { claim: true });
    benchThread(t, [a.id, c.id, h.sq.ownerId()], { plan: 'Candidate (version 2)', holds: [], caps: {}, rungs: { [a.id]: 1 }, loops: [] });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t, to: [h.sq.ownerId()], text: 'A question for you.' });
    expect(await code(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t, to: [c.id], text: 'A question for Claude.' }))).toBeNull();
  });
});

describe('M3-3: a backup’s seal key must open what its database holds sealed', () => {
  it('seal.key replaced on disk while the Square runs on the original: the backup doesn’t verify, naming the key', async () => {
    await setup();
    expect((h.sq.db.prepare('SELECT totp_secret FROM owner WHERE id = 1').get() as { totp_secret: string }).totp_secret).toMatch(/^v1\./);
    const keyFile = path.join(h.sq.config.secretsDir, 'seal.key');
    fs.chmodSync(keyFile, 0o600);
    fs.writeFileSync(keyFile, randomBytes(32).toString('base64'));
    const b = createBackup(h.sq, 'worker', { prune: false });
    const v = await verifyBackup(h.sq, b.id);
    expect(v.ok).toBe(false);
    expect(v.problems.join('\n')).toMatch(/seal\.key/);
    expect(v.problems.join('\n')).not.toMatch(/[A-Z2-7]{16}/);
  });
});

describe('M3-5: a backup that was never checked never takes a retention place', () => {
  it('yesterday: a good one, then one published but never checked (it would fail); today: seven good ones', async () => {
    const { a, c } = await setup();
    for (let i = 0; i < 3; i++) h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Question ${i}` });
    await shipHistory();
    toUtcHour(1);
    const good = await backupAndPrune(h.sq, 'worker');
    expect(good.verified).toBe(true);
    h.clock.advance(120 * MIN);
    const putBack = damageCustody();
    // Published, then the process stopped before verifying it.
    const unchecked = createBackup(h.sq, 'worker', { prune: false });
    putBack();
    h.clock.advance(DAY - 120 * MIN);
    for (let i = 0; i < 7; i++) {
      h.clock.advance(30 * MIN);
      expect((await backupAndPrune(h.sq, 'worker')).verified).toBe(true);
    }
    const ids = listBackups(h.sq).map((b) => b.id);
    expect(ids).toContain(good.backup.id);
    expect(ids).not.toContain(unchecked.id);
  }, 30_000);
});

describe('M3-11: failed backups never pile up while verification keeps failing', () => {
  it('five failed attempts in a row: at most three failed backups are kept', async () => {
    const { a, c } = await setup();
    for (let i = 0; i < 3; i++) h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Question ${i}` });
    await shipHistory();
    expect((await backupAndPrune(h.sq, 'worker')).verified).toBe(true);
    damageCustody();
    for (let i = 0; i < 5; i++) {
      h.clock.advance(30 * MIN);
      expect((await backupAndPrune(h.sq, 'worker')).verified).toBe(false);
    }
    expect(listBackups(h.sq).filter((b) => b.verified === false).length).toBeLessThanOrEqual(3);
  }, 30_000);
});

describe('M3-6: an analyst result is judged against its lease at the moment it commits', () => {
  it('the lease runs out while the result is being checked: refused, nothing created', async () => {
    const { a, x } = await setup();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: x.id })).status).toBe(200);
    const ids = [await task({ entry_id: a.id, title: 'V1' }), await task({ entry_id: a.id, title: 'V2' }), await task({ entry_id: a.id, title: 'H1', held_out: true }), await task({ entry_id: a.id, title: 'H2', held_out: true })];
    await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, use_analyst: true });
    await toWindow();
    const j = nextJob(h.sq, P(x.id)) as { job: { id: string; lease: string } };
    const schema = PLAYBOOKS.prompt_fix.result;
    const parse = schema.safeParse.bind(schema);
    (schema as { safeParse: typeof parse }).safeParse = ((v: unknown) => {
      h.clock.advance(31 * MIN);
      return parse(v);
    }) as typeof parse;
    try {
      expect(await code(() => submitJob(h.sq, P(x.id), { job_id: j.job.id, lease: j.job.lease, result: { candidates: [{ brief: 'Shorter.', addresses: 'x' }] } }))).toBe('CONFLICT');
    } finally {
      (schema as { safeParse: typeof parse }).safeParse = parse;
    }
    expect(count("SELECT COUNT(*) AS n FROM hall_jobs WHERE state = 'done'")).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM hall_trials WHERE source = ?', 'analyst')).toBe(0);
  });
});

describe('M3-7: an agent in a test run can’t cancel its live request outside the run', () => {
  it('refused; the request, its delivery and the remote cancellations are as they were', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'A live question.' });
    const req = requestOf(sent.thread_id, c.id);
    inBench(a.id);
    expect(await code(() => h.sq.cancelRequest(P(a.id), req))).toBe('FORBIDDEN');
    expect(h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(req)).toEqual({ state: 'queued' });
    expect(count('SELECT COUNT(*) AS n FROM remote_cancellations')).toBe(0);
    // The owner can still cancel it.
    expect(h.sq.cancelRequest(owner(), req).state).toBe('canceled');
  });
});

describe('M3-9: the reports behind a total are all reachable, page by page', () => {
  it('52 reports in one millisecond: the two pages hold all 52', async () => {
    const { a } = await setup();
    const at = h.sq.now() - MIN;
    const ins = h.sq.db.prepare("INSERT INTO hall_usage_reports (id, agent_id, thread_id, tokens_in, tokens_out, minutes, created_ms) VALUES (?, ?, NULL, 10, 5, 1, ?)");
    for (let i = 0; i < 52; i++) ins.run(newId('hallUsage'), a.id, at);
    const first = (await h.api('GET', `/api/v1/hall/costs/reports?agent=${a.id}&days=7`)).body as { reports: { id: string }[]; next: unknown };
    expect(first.reports).toHaveLength(50);
    const second = (await h.api('GET', `/api/v1/hall/costs/reports?agent=${a.id}&days=7&before=${encodeURIComponent(String(first.next))}`)).body as { reports: { id: string }[]; next: unknown };
    expect(new Set([...first.reports, ...second.reports].map((r) => r.id)).size).toBe(52);
  });
});

describe('M3-15: the Hall map counts a helper run’s own time', () => {
  const RUN = '55555555-5555-4555-8555-555555555555';
  it('a two-minute run whose end arrives two hours later: two minutes on the map', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const codex = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const other = await h.addAgent({ name: 'Other', vendor: 'openai', reachability: ['pull'] });
    const key = String((await h.api('POST', '/api/v1/helpers', { name: 'My PC', agent_ids: [codex.id] })).body.key);
    const call = (body: unknown) => fetch(`${h.base}/api/helper/v1/runs`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const { createHash } = await import('node:crypto');
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Codex'], text: 'One for you.' });
    expect((await call({ event: 'started', run_id: RUN, agent_id: codex.id, tool: 'codex', minutes: 30, mcp_url: `${h.base}/mcp`, key_sha256: createHash('sha256').update(codex.key).digest('hex') })).status).toBe(200);
    h.clock.advance(120 * MIN);
    expect((await call({ event: 'ended', run_id: RUN, exit_code: 0, elapsed_ms: 2 * MIN })).status).toBe(200);
    expect(h.sq.db.prepare('SELECT SUM(helper_minutes) AS m FROM hall_agent_days WHERE agent_id = ?').get(codex.id)).toEqual({ m: 2 });
  });
});

describe('M3-16: an answer released after the deadline doesn’t pass the check in time', () => {
  it('written a minute before the run’s time is up, released a minute after: the run ends at its time cap', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await eventLoop(a, c);
    await mediate(c.id, a.id, 'hold');
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Draft attached.' });
    h.sq.inbox(P(c.id), { claim: true });
    h.clock.advance(29 * MIN);
    await shipHistory();
    const reply = h.sq.submit({ sender: P(c.id), binding: 'mcp', intent: 'reply', requestId: requestOf(sent.thread_id, c.id), text: 'Accepted.' });
    expect(reply.deliveries[0]!.state).toBe('held');
    h.clock.advance(2 * MIN);
    await shipHistory();
    const version = (h.sq.db.prepare("SELECT id FROM message_versions WHERE message_id = ? AND kind = 'original'").get(reply.message_id) as { id: string }).id;
    await h.sq.release(owner(), reply.message_id, { versionId: version });
    runHallShape(h.sq);
    expect(runOf(sent.thread_id)).toMatchObject({ end_reason: 'time_cap' });
  });
});

describe('M3-22: helper totals on Costs open into the daily rows behind them', () => {
  it('the rows behind an agent’s helper runs and minutes, in the same window', async () => {
    const { a } = await setup();
    const day = (back: number) => new Date(h.sq.now() - back * DAY).toISOString().slice(0, 10);
    const ins = h.sq.db.prepare("INSERT INTO hall_helper_days (day, helper_id, agent_id, runs, ended_runs, ended_ms) VALUES (?, 'hlp_x', ?, ?, ?, ?)");
    ins.run(day(0), a.id, 2, 2, 10 * MIN);
    ins.run(day(3), a.id, 1, 1, 5 * MIN);
    const total = costsView(h.sq, 7).agents.find((x) => x.agent.id === a.id)!.helper;
    const r = await h.api('GET', `/api/v1/hall/costs/agents/${a.id}/helper-days?days=7`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.days as { day: string; runs: number; minutes: number }[];
    expect(rows.map((x) => x.day)).toEqual([day(0), day(3)]);
    expect([rows.reduce((n, x) => n + x.runs, 0), rows.reduce((n, x) => n + x.minutes, 0)]).toEqual([total.runs, total.minutes]);
  });
});

describe('M3-23: a rung is raised only if it is still offered under the lock', () => {
  it('an Act finding about the agent lands between the offer and the raise: refused, the rung unchanged', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge()], ladders: [{ node: 'w' }] })));
    const ins = h.sq.db.prepare("INSERT INTO hall_ladder_runs (id, agent_id, rung, ref, verified, source, at_ms) VALUES (?, ?, 1, ?, 1, 'owner', ?)");
    for (let i = 0; i < 5; i++) ins.run(newId('hallLadderRun'), a.id, `thr_${i}`, h.sq.now() + i);
    const finding = () =>
      h.sq.db
        .prepare("INSERT INTO hall_findings (id, key, detector, severity, subject_kind, subject_id, evidence, first_ms, last_ms, state, state_ms) VALUES (?, 'k-m3-23', 'test', 'act', 'agent', ?, '{}', ?, ?, 'open', ?)")
        .run('hfd_m3_23_test', a.id, h.sq.now(), h.sq.now(), h.sq.now());
    expect(await code(() => raiseRung(h.sq, owner(), a.id, { confirm: finding }))).toBe('CONFLICT');
    expect(h.sq.db.prepare('SELECT rung FROM hall_ladders WHERE agent_id = ?').get(a.id)).toEqual({ rung: 1 });
  });
});
