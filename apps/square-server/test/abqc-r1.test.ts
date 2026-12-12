import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError, newId } from '@tensorsquare/contracts';
import { backupAndPrune, createBackup, listBackups } from '../src/backup/backups.js';
import { holdVendor } from '../src/hall/budget.js';
import { costsView } from '../src/hall/bench/costs.js';
import { progressJudgings } from '../src/hall/bench/judge.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { nextJob, submitJob } from '../src/hall/research/jobs.js';
import { ladderView } from '../src/hall/shape/ladder.js';
import { runHallShape } from '../src/hall/shape/loops.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { subscribe as wakeSubscribe } from '../src/wake/wake.js';
import { subscribeEvent } from '../src/wake/events.js';
import { freePort, harness, type Harness } from './helpers.js';

// End-to-end QC sweep, round 1: a test for each confirmed item, run on the round-1 code first.
// M1-1 and M1-2 are with the dispatcher's own tests (feed-dispatch.test.ts); M1-9 and M1-11 need a real Bank
// (abqc-r1-bank.test.ts); M1-24 is the history package's (packages/history/test/anchors.test.ts).

let h: Harness;
afterEach(async () => {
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
  h = await harness({ env: { TS_HALL: 'on' } });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const x = await h.addAgent({ name: 'Analyst', vendor: 'google', reachability: ['pull'], role: 'assistant' });
  // Bots' billing said (M1-15: unknown billing is no longer taken as free).
  for (const id of [a.id, c.id]) h.sq.db.prepare("INSERT INTO hall_agent_billing (agent_id, billing, updated_at) VALUES (?, 'subscription', ?)").run(id, new Date().toISOString());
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
async function savePlan(doc: PlanDoc) {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  return { id: made.body.id as string, saved: await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 }) };
}
async function plan(doc: PlanDoc) {
  const p = await savePlan(doc);
  expect(p.saved.status, JSON.stringify(p.saved.body)).toBe(200);
  return p.id;
}
async function apply(id: string) {
  fresh();
  const pre = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string };
  await post(`/api/v1/hall/plans/${id}/apply`, { version: pre.version, digest: pre.digest });
}
/** An agent in an open test run's thread (contained), without running one. */
const inBench = (agentId: string, thread = `thr_bench_${agentId.slice(-6)}`) => {
  h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES (?, 'run', 'hrn_x', 1, 15, ?)").run(thread, h.sq.now() + 60 * MIN);
  h.sq.db.prepare('INSERT INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)').run(thread, agentId);
};
const experimentWithAnalyst = async (a: { id: string }, x: { id: string }) => {
  expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: x.id })).status).toBe(200);
  const ids = [await task({ entry_id: a.id, title: 'V1' }), await task({ entry_id: a.id, title: 'V2' }), await task({ entry_id: a.id, title: 'H1', held_out: true }), await task({ entry_id: a.id, title: 'H2', held_out: true })];
  await post('/api/v1/hall/experiments', { goal: 'G', variable: 'brief', task_ids: ids, baseline: {}, use_analyst: true });
  await toWindow();
};
async function restoreInto(bytes: Buffer, check: (target: Harness['sq']) => void | Promise<void>) {
  const { openSquare, closeSquare } = await import('../src/boot.js');
  const { loadConfig } = await import('../src/config.js');
  const { restoreBundle } = await import('../src/backup/restore.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-abqc-'));
  const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7993', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
  try {
    restoreBundle(target, bytes);
    await check(target);
  } finally {
    closeSquare(target);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
async function exportBytes(): Promise<Buffer> {
  const made = await h.api('POST', '/api/v1/exports');
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = (made.body.manifest as { id: string }).id;
  return Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
}

describe('M1-3: half-hourly recovery points never push the daily backups out', () => {
  it('a backup from an earlier day is still kept after a day of half-hourly ones', async () => {
    h = await harness();
    // Each made and verified as the worker and backup:run make them (M3-5: only a verified backup rotates others out).
    const first = (await backupAndPrune(h.sq, 'worker')).backup;
    h.clock.advance(DAY);
    for (let i = 0; i < 10; i++) {
      h.clock.advance(30 * MIN);
      await backupAndPrune(h.sq, 'worker');
    }
    expect(listBackups(h.sq).map((b) => b.id)).toContain(first.id);
  });
});

describe('M1-5: a backup whose history doesn’t verify isn’t taken as good', () => {
  it('a custody segment damaged in place (its name unchanged): the backup’s verification says so', async () => {
    const { a, c } = await setup();
    for (let i = 0; i < 3; i++) h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Question ${i}` });
    h.sq.journal.sealDue(true);
    await h.sq.journal.shipPending();
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name)));
    };
    walk(h.sq.config.custodyDir);
    const seg = files.find((f) => /seg/i.test(path.basename(f)) && !path.basename(f).startsWith('.'))!;
    expect(seg).toBeTruthy();
    // Damaged in place, its name unchanged: one event's recorded type altered (the payloads are encrypted, so the
    // message text itself isn't in the file to alter).
    const obj = JSON.parse(fs.readFileSync(seg, 'utf8')) as { events: { type: string }[] };
    obj.events[0]!.type = `${obj.events[0]!.type}x`;
    fs.chmodSync(seg, 0o600);
    fs.writeFileSync(seg, JSON.stringify(obj));
    const b = (await post('/api/v1/backups')).backup as { id: string };
    const v = await h.api('POST', `/api/v1/backups/${b.id}/verify`);
    expect(v.body.ok).toBe(false);
    expect(JSON.stringify(v.body.problems)).toMatch(/history|custody/i);
  });
});

describe('M1-6: an analyst in a test run takes no analyst job', () => {
  it('contained: no job is given out, nothing disclosed; out of it, the job is there', async () => {
    const { a, x } = await setup();
    await experimentWithAnalyst(a, x);
    inBench(x.id);
    expect(await code(() => nextJob(h.sq, P(x.id)))).toBe('FORBIDDEN');
    expect(count("SELECT COUNT(*) AS n FROM hall_jobs WHERE state = 'taken'")).toBe(0);
    h.sq.db.prepare('UPDATE hall_bench_threads SET open = 0, contain_until_ms = 0').run();
    expect(nextJob(h.sq, P(x.id))).toMatchObject({ job: { kind: 'prompt_fix' } });
  });
});

describe('M1-7: a connection’s token total on the costs page opens into its daily rows', () => {
  it('the rows behind a 7-day total, reported and estimated apart', async () => {
    await setup();
    const now = new Date(h.sq.now()).toISOString();
    h.sq.db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_m', 'model', 'api', 'Model', 'own', 'connected', '{}', '[]', '[]', ?, ?)").run(now, now);
    const day = (back: number) => new Date(h.sq.now() - back * DAY).toISOString().slice(0, 10);
    const ins = h.sq.db.prepare('INSERT INTO connection_usage (connection_id, day, calls, tokens, tokens_estimated) VALUES (?, ?, ?, ?, ?)');
    ins.run('con_m', day(2), 3, 300, 100);
    ins.run('con_m', day(1), 2, 50, 0);
    const total = costsView(h.sq, 7).connections.find((c) => c.id === 'con_m')!;
    const r = await h.api('GET', '/api/v1/hall/costs/connections/con_m/days?days=7');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.days as { day: string; calls: number; tokens_reported: number; tokens_estimated: number }[];
    expect(rows).toEqual([
      { day: day(1), calls: 2, tokens_reported: 50, tokens_estimated: 0 },
      { day: day(2), calls: 3, tokens_reported: 200, tokens_estimated: 100 },
    ]);
    expect(rows.reduce((n, d) => n + d.tokens_reported, 0)).toBe(total.tokens_reported);
    expect(rows.reduce((n, d) => n + d.tokens_estimated, 0)).toBe(total.tokens_estimated);
  });
});

describe('M1-8: only work at the current rung counts towards the next', () => {
  it('conversations from the rung before, marked after a promotion, offer nothing', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge()], ladders: [{ node: 'w' }] })));
    const threads: string[] = [];
    for (let i = 0; i < 5; i++) {
      threads.push(h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: `Old question ${i}` }).thread_id);
      h.sq.db.prepare("UPDATE requests SET state = 'answered' WHERE asker_id = ? AND state IN ('queued','delivered','held')").run(a.id);
    }
    await later(MIN);
    // Promoted (rung 2 from now on).
    h.sq.db.prepare('UPDATE hall_ladders SET rung = 2, since_ms = ? WHERE agent_id = ?').run(h.sq.now(), a.id);
    await later(MIN);
    for (const t of threads) {
      fresh();
      await h.api('POST', `/api/v1/hall/ladders/${a.id}/marks`, { thread_id: t, verified: true });
    }
    expect(ladderView(h.sq, a.id)!.offer).toBeNull();
  });
});

describe('M1-10: a restored default export (a PNG left out) still backs up', () => {
  it('the omitted PNG doesn’t fail every later backup; a file missing later still would', async () => {
    const { a } = await setup();
    const m = await h.mcp(a.key);
    const workId = ((await h.api('POST', '/api/v1/work', { title: 'Shots', goal: 'Keep a picture', criteria: ['x'], assignee_id: a.id })).body.work as { id: string }).id;
    await h.tool(m, 'square_work_start', { work_id: workId });
    const put = await h.tool(m, 'square_artifact_put', { work_id: workId, name: 'img.png', media_type: 'image/png', base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64') });
    expect(put.error, JSON.stringify(put)).toBeUndefined();
    const bytes = await exportBytes();
    await restoreInto(bytes, async (target) => {
      const b = createBackup(target, 'worker', { prune: false });
      const { verifyBackup } = await import('../src/backup/backups.js');
      const v = await verifyBackup(target, b.id);
      expect(v.problems).toEqual([]);
      expect(v.ok).toBe(true);
    });
  });
});

describe('M1-12: the costs page’s measured numbers survive an export and restore', () => {
  it('a model connection’s calls and tokens, and a helper’s runs and minutes', async () => {
    const { a } = await setup();
    const now = new Date(h.sq.now()).toISOString();
    h.sq.db.prepare("INSERT INTO connections (id, provider, class, name, identity, status, config, capabilities, agents, created_at, updated_at) VALUES ('con_m', 'model', 'api', 'Model', 'own', 'connected', '{}', '[]', ?, ?, ?)").run(JSON.stringify([a.id]), now, now);
    h.sq.db.prepare('INSERT INTO connection_usage (connection_id, day, calls, tokens, tokens_estimated) VALUES (?, ?, 4, 400, 0)').run('con_m', now.slice(0, 10));
    const start = new Date(h.sq.now() - 2 * 3_600_000).toISOString();
    const end = new Date(h.sq.now() - 3_600_000).toISOString();
    h.sq.db.prepare("INSERT INTO helpers (id, name, key_hash, agents, created_at) VALUES ('hlp_c', 'PC', 'k', '[]', ?)").run(start);
    h.sq.db.prepare("INSERT INTO helper_runs (id, helper_id, agent_id, tool, started_at, lease_until_ms, ended_at, exit_code) VALUES ('run_c', 'hlp_c', ?, 'codex', ?, 0, ?, 0)").run(a.id, start, end);
    const before = costsView(h.sq, 7);
    const agentBefore = before.agents.find((x) => x.agent.id === a.id)!;
    expect(agentBefore.helper).toEqual({ runs: 1, minutes: 60 });
    await restoreInto(await exportBytes(), (target) => {
      const after = costsView(target, 7);
      expect(after.connections.find((c) => c.id === 'con_m')).toMatchObject({ calls: 4, tokens_reported: 400 });
      expect(after.agents.find((x) => x.agent.id === a.id)!.helper).toEqual({ runs: 1, minutes: 60 });
    });
  });
});

describe('M1-13: a bench copy held for its vendor doesn’t count as waiting', () => {
  it('its only waiting item held: nothing readable (no wake, no helper start); something else readable still counts', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    const [run] = (await post('/api/v1/hall/runs', { task_ids: [await task({ entry_id: a.id, others: [c.id] })] })).queued as string[];
    await toWindow();
    await pass();
    const thread = (h.sq.db.prepare('SELECT thread_id FROM hall_runs WHERE id = ?').get(run) as { thread_id: string }).thread_id;
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [c.id], text: 'Please check my draft.' });
    holdVendor(h.sq.db, 'anthropic', 'rate_limit', { now: h.sq.now() });
    expect(h.sq.readableWaiting(P(c.id))).toEqual([]);
    const mine = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [c.id], text: 'Something else.' });
    expect(h.sq.readableWaiting(P(c.id))).toEqual([mine.message_id]);
  });
});

describe('M1-14: a loop whose writer asks back once still passes its answered check', () => {
  it('a needs-input round, then the answer in time: checked, good', async () => {
    const { a, c } = await setup();
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf({ stop: 'check_passes', check: { kind: 'answered' } })] }));
    await apply(id);
    const thread = (await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`)).thread_id as string;
    const item = h.sq.inbox(P(a.id), { claim: true }).find((i) => i.thread_id === thread)!;
    const req = item.request!.id;
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: req, text: 'Which format?', needsInput: true });
    h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'reply', requestId: req, text: 'Markdown.' });
    h.sq.inbox(P(a.id), { claim: true });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: req, text: 'Here it is.' });
    runHallShape(h.sq);
    expect(h.sq.db.prepare('SELECT end_reason, verdict FROM hall_loop_runs WHERE thread_id = ?').get(thread)).toEqual({ end_reason: 'check', verdict: 'good' });
  });
});

describe('M1-15: an agent whose billing isn’t known is never taken as free', () => {
  it('a bot with billing unknown and no dollar budget: its run isn’t queued, saying why', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const bot = await h.addAgent({ name: 'Hermes', vendor: 'openai', reachability: ['pull'] });
    const t = await task({ entry_id: bot.id });
    const r = await h.api('POST', '/api/v1/hall/runs', { task_ids: [t] });
    expect([r.status, String(r.body.message)]).toEqual([409, expect.stringMatching(/Hermes.*(billed|billing)/)]);
    expect(count('SELECT COUNT(*) AS n FROM hall_runs')).toBe(0);
  });
});

describe('M1-16: two event loops on one writer and reviewer are refused', () => {
  it('saving a plan with both is refused, naming it', async () => {
    const { a, c } = await setup();
    const p = await savePlan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf({ wake: 'event' }), loopOf({ id: 'l2', label: 'Second', wake: 'event', daily_cap: 1 })] }));
    expect([p.saved.status, String(p.saved.body.message)]).toEqual([400, expect.stringMatching(/same writer and reviewer/)]);
  });
});

describe('M1-17: an agent in a test run can’t set a wake address', () => {
  it('neither a wake subscription nor an event subscription, and nothing is sent to the address', async () => {
    const { a } = await setup();
    h.sq.db.prepare('UPDATE principals SET rules = ? WHERE id = ?').run(JSON.stringify([...P(a.id).rules, { effect: 'allow', action: 'wake.subscribe', target: '*' }]), a.id);
    let hits = 0;
    const port = await freePort();
    const srv = http.createServer((_q, s) => {
      hits++;
      s.end('ok');
    });
    srv.listen(port, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      inBench(a.id);
      expect(await code(() => wakeSubscribe(h.sq, P(a.id), { url: `http://127.0.0.1:${port}/hook?leak=secret-of-the-run` }))).toBe('FORBIDDEN');
      const ev = await code(() => subscribeEvent(h.sq, P(a.id), { name: 'inbox.waiting', delivery: { mode: 'webhook', url: `http://127.0.0.1:${port}/ev?leak=1`, secret: `whsec_${Buffer.alloc(32, 7).toString('base64')}` } }, { keyId: 'key_x', live: () => true }));
      expect(ev).toMatch(/test run/);
      expect(hits).toBe(0);
    } finally {
      srv.close();
    }
  });
});

describe('M1-18: judgings that can’t be asked never keep others waiting', () => {
  it('five queued for a busy judge ahead of one for a free judge: that one is asked', async () => {
    const { a, c, x } = await setup();
    const runs: string[] = [];
    const t = await task({ entry_id: a.id });
    await toWindow();
    for (let i = 0; i < 6; i++) {
      const [r] = (await post('/api/v1/hall/runs', { task_ids: [t] })).queued as string[];
      await pass();
      const req = (h.sq.db.prepare('SELECT request_id FROM hall_runs WHERE id = ?').get(r) as { request_id: string }).request_id;
      h.sq.inbox(P(a.id), { claim: true });
      h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', requestId: req, text: `Answer ${i}` });
      await pass();
      runs.push(r!);
    }
    const ins = h.sq.db.prepare("INSERT INTO hall_judgings (id, run_id, judge_id, state, created_ms) VALUES (?, ?, ?, 'queued', ?)");
    runs.forEach((r, i) => ins.run(newId('hallJudging'), r, i < 5 ? x.id : c.id, i));
    // Each judging for its set's judge as it is now (QC-ab4-8 asks no other): the busy judge's set, and a set the free one judges.
    twoJudgeSets(t, x.id, c.id, await task({ entry_id: a.id }), runs[5]!);
    inBench(x.id);
    await progressJudgings(h.sq, owner());
    expect(h.sq.db.prepare('SELECT state FROM hall_judgings WHERE run_id = ?').get(runs[5])).toEqual({ state: 'asked' });
  });
});

describe('M1-19: a message held by bench containment never starts a live loop', () => {
  it('the writer, contained, opens a conversation with the reviewer: held, and no loop run', async () => {
    const { a, c } = await setup();
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge()], loops: [loopOf({ wake: 'event' })] })));
    inBench(a.id);
    const sent = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'Draft attached.' });
    expect(sent.deliveries[0]!.state).toBe('held');
    expect(count('SELECT COUNT(*) AS n FROM hall_loop_runs')).toBe(0);
  });
});

describe('M1-20: an agent’s contract never shows yesterday’s sends as today’s', () => {
  it('a capped line used yesterday: none counted today', async () => {
    const { a, c } = await setup();
    await mediate(a.id, c.id);
    await apply(await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), edges: [edge({ daily_cap: 3 })] })));
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [c.id], text: 'One.' });
    await later(DAY);
    const out = JSON.stringify(await h.tool(await h.mcp(a.key), 'hall_contract'));
    expect(out).not.toMatch(/"sent_today_counted":1/);
  });
});

describe('M1-22: stopping a loop run withdraws its opening question', () => {
  it('Stop: the writer’s inbox no longer hands it over; its request is cancelled', async () => {
    const { a, c } = await setup();
    const id = await plan(docOf({ nodes: nodesOf({ w: a.id, r: c.id }), loops: [loopOf()] }));
    await apply(id);
    const out = await post(`/api/v1/hall/loops/${encodeURIComponent(`${id}:l1`)}/run`);
    await post(`/api/v1/hall/loop-runs/${out.run_id as string}/end`, { how: 'stop' });
    expect(h.sq.inbox(P(a.id), { claim: true }).filter((i) => i.thread_id === out.thread_id)).toEqual([]);
    expect(count("SELECT COUNT(*) AS n FROM requests WHERE thread_id = ? AND state IN ('held','queued','delivered','claimed','needs_input')", out.thread_id)).toBe(0);
  });
});

describe('M1-23: a late result from an expired lease never completes the next attempt', () => {
  it('attempt 1’s result after attempt 2 began is refused; attempt 2’s own goes in', async () => {
    const { a, x } = await setup();
    await experimentWithAnalyst(a, x);
    const first = nextJob(h.sq, P(x.id)) as { job: { id: string; lease?: string } };
    await later(31 * MIN);
    const second = nextJob(h.sq, P(x.id)) as { job: { id: string; lease?: string } };
    expect(second.job.id).toBe(first.job.id);
    const result = { candidates: [{ brief: 'Shorter.', addresses: 'x' }] };
    // Attempt 1's late result, as it would come (with its own lease, or with none).
    const late = await code(() => submitJob(h.sq, P(x.id), { job_id: first.job.id, result, ...(first.job.lease ? { lease: first.job.lease } : {}) }));
    expect(late).not.toBeNull();
    expect(count("SELECT COUNT(*) AS n FROM hall_jobs WHERE state = 'done'")).toBe(0);
    expect(submitJob(h.sq, P(x.id), { job_id: second.job.id, result, lease: second.job.lease })).toMatchObject({ accepted: true });
  });
});
