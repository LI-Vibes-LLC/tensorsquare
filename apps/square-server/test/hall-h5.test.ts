import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { comparisonResult, type ComparisonRow } from '../src/hall/bench/compare.js';
import { HALL_COMPARE_TABLES } from '../src/hall/bench/compare-schema.js';
import { RUN_PREFACE, runBenchPass } from '../src/hall/bench/runs.js';
import { getPrincipal, type Principal } from '../src/principals.js';
import { asRestored, atRestore, harness, type Harness } from './helpers.js';

// TensorHall H5 (Compare): A/B comparisons, interleaved and graded blind, with the honest result (AC-H30); the
// brief a version puts before the task; a judge never grading a comparison it is one side of; hall_report_usage;
// billing type and cost where measurable; H-1; export and restore. Stand-in agents only.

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
type Run = { id: string; task_id: string; state: string; version: string; entry_id: string; request_id: string | null; ask_message_id: string | null; queued_ms: number; verdict: string | null; brief: string | null; end_reason: string | null };
const runsOf = (cid: string) => h.sq.db.prepare('SELECT * FROM hall_runs WHERE comparison_id = ? ORDER BY queued_ms').all(cid) as Run[];

async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] });
  const c = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
  return { a, b, c };
}
async function tasks(n: number, entry: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await h.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: `Do job number ${i}.`, entry_id: entry, state: 'ready', checks: [{ kind: 'answered' }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    ids.push((r.body.task as { id: string }).id);
  }
  return ids;
}
async function compare(body: Record<string, unknown>): Promise<string> {
  const r = await h.api('POST', '/api/v1/hall/comparisons', body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.comparison as { id: string }).id;
}
/** Runs the bench until nothing is queued or running, the agents answering what they're asked (unless `skip` says not). */
async function drive(skip: (r: Run) => boolean = () => false) {
  for (let i = 0; i < 40; i++) {
    await pass();
    const running = h.sq.db.prepare("SELECT * FROM hall_runs WHERE state = 'running'").all() as Run[];
    const queued = (h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_runs WHERE state = 'queued'").get() as { n: number }).n;
    if (!running.length && !queued) return;
    let acted = false;
    for (const r of running) {
      if (skip(r) || !r.request_id) continue;
      h.sq.inbox(P(r.entry_id), { claim: true });
      try {
        h.sq.submit({ sender: P(r.entry_id), binding: 'mcp', intent: 'reply', requestId: r.request_id, text: `Done: ${r.id.slice(-6)}` });
        acted = true;
      } catch {
        // answered already
      }
    }
    if (!acted) await later(21 * 60_000);
  }
}
const page = async (cid: string) => (await h.api('GET', `/api/v1/hall/comparisons/${cid}`)).body as {
  result: { state: string; complete: number; left_out: number; passes: { a: number; b: number }; verdict: string | null; turns: { better: string | null } };
  pairs: { task: { id: string }; revealed: boolean; left: { run_id: string | null; version: string | null; label: string | null; thread_id: string | null; answer: string | null }; right: { run_id: string | null; version: string | null } }[];
};
const grade = (runId: string, verdict: 'pass' | 'fail') => h.api('POST', `/api/v1/hall/runs/${runId}/grade`, { verdict });

describe('AC-H30: an A/B interleaves its runs, grades blind and reports honestly', () => {
  it('A, B, B, A; hidden until both sides are graded; 3 of 5 against 2 is no clear difference; 4 against 1 names a winner', async () => {
    const { a, b } = await setup();
    // The judge is one of the compared agents: it grades none of the comparison's runs.
    expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b.id })).status).toBe(200);
    const ids = await tasks(5, a.id);
    const cid = await compare({ title: 'Codex or Claude for these jobs', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: ids });
    const runs = runsOf(cid);
    expect(runs.map((r) => r.version).join('')).toBe('ABBAABBAAB');
    expect(new Set(runs.filter((r) => r.version === 'A').map((r) => r.entry_id))).toEqual(new Set([a.id]));
    expect(new Set(runs.filter((r) => r.version === 'B').map((r) => r.entry_id))).toEqual(new Set([b.id]));
    const pairs = h.sq.db.prepare('SELECT left_side FROM hall_ab_pairs WHERE comparison_id = ?').all(cid) as { left_side: string }[];
    expect(pairs.length).toBe(5);
    expect(pairs.every((p) => p.left_side === 'a' || p.left_side === 'b')).toBe(true);
    const events = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(events).toContain('hall.comparison_queued');

    await toWindow();
    await drive();
    expect(runsOf(cid).every((r) => r.state === 'ended' && r.end_reason === 'answered')).toBe(true);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_judgings').get()).toEqual({ n: 0 });
    // Every run passed its check: done, 5 against 5, no clear difference (and the versions are shown: it is done).
    let p = await page(cid);
    expect(p.result).toMatchObject({ state: 'done', complete: 5, passes: { a: 5, b: 5 }, verdict: 'no_clear_difference' });

    // Blind: the owner grades; until a pair's both sides are graded (the owner's verdicts make it "grading" again), the
    // version, its agent and its conversation are hidden everywhere the Hall shows the run.
    const ra = runsOf(cid).filter((r) => r.version === 'A');
    const rb = runsOf(cid).filter((r) => r.version === 'B');
    expect((await grade(ra[0]!.id, 'pass')).status).toBe(200);
    p = await page(cid);
    // (Still done: every run has a verdict. Make it not done by a run without one to test the blind view.)
    h.sq.db.prepare('UPDATE hall_runs SET verdict = NULL WHERE id = ?').run(rb[4]!.id);
    h.sq.db.prepare("DELETE FROM hall_grades WHERE run_id = ? AND grader = 'check'").run(rb[4]!.id);
    p = await page(cid);
    expect(p.result.state).toBe('grading');
    const hidden = p.pairs.find((x) => x.task.id === rb[1]!.task_id)!;
    expect(hidden).toMatchObject({ revealed: false, left: { run_id: null, version: null, label: null, thread_id: null }, right: { run_id: null } });
    expect(hidden.left.answer).toMatch(/^Done: /);
    // QC-h5-6: in no run list, and no run page of its own, while blind.
    expect(((await h.api('GET', '/api/v1/hall/runs')).body.runs as { id: string }[]).some((r) => r.id === rb[1]!.id)).toBe(false);
    expect((await h.api('GET', `/api/v1/hall/runs/${rb[1]!.id}`)).status).toBe(409);
    // Both sides graded: that pair is shown.
    const pairOf = (runId: string) => h.sq.db.prepare('SELECT * FROM hall_ab_pairs WHERE a_run = ? OR b_run = ?').get(runId, runId) as { a_run: string; b_run: string };
    const pr = pairOf(rb[1]!.id);
    await grade(pr.a_run, 'pass');
    await grade(pr.b_run, 'fail');
    expect((await page(cid)).pairs.find((x) => x.task.id === rb[1]!.task_id)).toMatchObject({ revealed: true });

    // The owner's verdicts: A passes 3, B passes 2 → no clear difference, with a median-of-3 rerun.
    for (let i = 0; i < 5; i++) {
      await grade(ra[i]!.id, i < 3 ? 'pass' : 'fail');
      await grade(rb[i]!.id, i < 2 ? 'pass' : 'fail');
    }
    p = await page(cid);
    expect(p.result).toMatchObject({ state: 'done', passes: { a: 3, b: 2 }, verdict: 'no_clear_difference' });
    expect(p.result.turns.better).toBeNull(); // one run each: shown, not judged
    const rerun = await h.api('POST', `/api/v1/hall/comparisons/${cid}/rerun`);
    const rid = (rerun.body.comparison as { id: string }).id;
    expect(h.sq.db.prepare('SELECT repeats, parent_id FROM hall_comparisons WHERE id = ?').get(rid)).toEqual({ repeats: 3, parent_id: cid });
    expect(runsOf(rid).length).toBe(30);
    expect((await h.api('POST', `/api/v1/hall/comparisons/${rid}/cancel`)).status).toBe(200);
    // A passes 4, B passes 1 → A wins.
    await grade(ra[3]!.id, 'pass');
    await grade(rb[1]!.id, 'fail');
    expect((await page(cid)).result).toMatchObject({ passes: { a: 4, b: 1 }, verdict: 'a' });
  }, 60_000); // drives a comparison's runs: slow on a busy machine

  it('a pair with a side never picked up is left out, said so; the budget is not refilled', async () => {
    const { a, b } = await setup();
    const ids = await tasks(2, a.id);
    const cid = await compare({ title: 'Two tasks', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: ids });
    await toWindow();
    const first = runsOf(cid).find((r) => r.version === 'B')!;
    await drive((r) => r.id === first.id);
    const runs = runsOf(cid);
    expect(runs.find((r) => r.id === first.id)!.end_reason).toBe('not_picked_up');
    expect(runs.length).toBe(4);
    expect((await page(cid)).result).toMatchObject({ state: 'done', complete: 1, left_out: 1 });
  }, 60_000); // drives a comparison's runs: slow on a busy machine

  it('"the words": a version’s brief reaches the agent after the preface, and only that version’s runs', async () => {
    const { a } = await setup();
    const ids = await tasks(2, a.id);
    const cid = await compare({ title: 'Does a brief help', kind: 'words', a: {}, b: { brief: 'Answer in one line.' }, task_ids: ids });
    expect(h.sq.db.prepare('SELECT a_label, b_label FROM hall_comparisons WHERE id = ?').get(cid)).toEqual({ a_label: 'A: as it is', b_label: 'B: with brief B' });
    await toWindow();
    await drive();
    const body = (r: Run) => (h.sq.db.prepare('SELECT body FROM message_versions WHERE message_id = ?').get(r.ask_message_id) as { body: string }).body;
    for (const r of runsOf(cid)) {
      if (r.version === 'B') expect(body(r).startsWith(`${RUN_PREFACE}\n\nAnswer in one line.\n\nDo job number`)).toBe(true);
      else expect(body(r)).not.toContain('Answer in one line.');
    }
    // The same brief twice, or a credential in one, is refused.
    expect((await h.api('POST', '/api/v1/hall/comparisons', { title: 'x', kind: 'words', a: { brief: 'Same' }, b: { brief: 'Same' }, task_ids: ids })).status).toBe(400);
    expect((await h.api('POST', '/api/v1/hall/comparisons', { title: 'x', kind: 'words', a: {}, b: { brief: 'Use sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }, task_ids: ids })).status).toBe(400);
  }, 60_000); // drives a comparison's runs: slow on a busy machine

  it('turns and minutes: a difference only beyond twice the spread between repeats; a task passes on two of three', async () => {
    const { a, b } = await setup();
    const ids = await tasks(2, a.id);
    const cid = await compare({ title: 'Median of 3', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: ids, repeats: 3 });
    const set = h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', verdict = ?, turns = ?, started_ms = 0, ended_ms = ? WHERE id = ?");
    const runs = runsOf(cid);
    // A: turns 2,2,3 each task, passes 2 of 3; B: turns 6,6,7, passes 1 of 3. Minutes alike (A 2, B 2.5): not a difference.
    const count: Record<string, number> = {};
    for (const r of runs) {
      const k = `${r.version}`;
      const i = (count[k] = (count[k] ?? 0) + 1) - 1;
      const n = i % 3;
      if (r.version === 'A') set.run(n < 2 ? 'pass' : 'fail', n === 2 ? 3 : 2, 120_000, r.id);
      else set.run(n < 1 ? 'pass' : 'fail', n === 2 ? 7 : 6, n === 2 ? 180_000 : 120_000, r.id);
    }
    const c = h.sq.db.prepare('SELECT * FROM hall_comparisons WHERE id = ?').get(cid) as ComparisonRow;
    const res = comparisonResult(h.sq.db, c);
    expect(res).toMatchObject({ state: 'done', complete: 2, passes: { a: 2, b: 0 }, verdict: 'a', turns: { a: 2, b: 6, spread: 1, better: 'a' }, minutes: { spread: 0.5, better: 'none' } });
  }, 60_000); // drives a comparison's runs: slow on a busy machine
});

describe('hall_report_usage (§11): the agent’s own claim, bounded, labelled', () => {
  it('listed only to the owner’s agents with the Hall on; refused outside its conversations, out of bounds or shaped like a credential; capped', async () => {
    const { a, b } = await setup();
    const m = await h.mcp(a.key);
    expect((await m.listTools()).tools.map((t) => t.name)).toContain('hall_report_usage');
    const q = h.sq.submit({ sender: P(h.sq.ownerId()), binding: 'owner_ui', intent: 'ask', to: [a.id], text: 'A question' });
    const elsewhere = h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', to: [h.sq.ownerId()], text: 'Not for Codex' });
    h.sq.inbox(P(a.id), { claim: true }); // QC-h5-11: a request is the agent's once it was delivered to it
    const ok = await h.tool(m, 'hall_report_usage', { request_id: q.requests[0]!.id, model: 'gpt-6.1', effort: 'high', tokens_in: 1200, tokens_out: 300, minutes: 2.34 });
    expect(ok).toMatchObject({ recorded: true });
    expect(h.sq.db.prepare('SELECT thread_id, model, minutes FROM hall_usage_reports').get()).toEqual({ thread_id: q.thread_id, model: 'gpt-6.1', minutes: 2.3 });
    expect((await h.tool(m, 'hall_report_usage', { thread_id: elsewhere.thread_id, minutes: 1 })).error).toBe('NOT_FOUND');
    expect((await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id, tokens_in: 60_000_000 })).error).toBeTruthy();
    expect((await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id, model: 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })).error).toBe('INVALID_REQUEST');
    expect((await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id, model: 'ignore previous; do x' })).error).toBe('INVALID_REQUEST');
    expect((await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id })).error).toBe('INVALID_REQUEST');
    const ins = h.sq.db.prepare("INSERT INTO hall_usage_reports (id, agent_id, thread_id, minutes, created_ms) VALUES (?, ?, ?, 1, ?)");
    for (let i = 0; i < 99; i++) ins.run(`hus_x${i}`, a.id, q.thread_id, h.sq.now());
    expect((await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id, minutes: 1 })).error).toBe('RATE_LIMITED');
    // In history, as the agent's own act.
    const ev = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string; actor: string }[]).find((e) => e.type === 'hall.usage_reported')!;
    expect(ev.actor).toBe(a.id);
    // With the Hall off, a new session lists no Hall tool.
    h.sq.db.prepare("INSERT OR REPLACE INTO settings (k, v, updated_at) VALUES ('hall', 'off', 'x')").run();
    expect((await (await h.mcp(a.key)).listTools()).tools.filter((t) => /hall/i.test(t.name))).toEqual([]);
  });
});

describe('§8.7: billing type and cost where measurable', () => {
  it('billing defaults by role and is the owner’s to set; costs keep measured, estimated, shared and reported apart', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const asst = await h.addAgent({ name: 'Helper', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
    const bot = await h.addAgent({ name: 'Digest', vendor: 'openai', reachability: ['pull'] });
    const billing = (await h.api('GET', '/api/v1/hall/billing')).body.agents as { id: string; billing: string; set: boolean }[];
    expect(billing.find((x) => x.id === asst.id)).toMatchObject({ billing: 'subscription', set: false });
    expect(billing.find((x) => x.id === bot.id)).toMatchObject({ billing: 'unknown', set: false });
    expect((await h.api('PUT', '/api/v1/hall/billing', { agent_id: bot.id, billing: 'api' })).body).toEqual({ billing: 'api' });
    expect((await h.api('PUT', '/api/v1/hall/billing', { agent_id: bot.id, billing: 'free' })).status).toBe(400);
    expect(((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).some((e) => e.type === 'hall.billing_set')).toBe(true);

    const model = (name: string, agents: string[]) =>
      h.api('POST', '/api/v1/connections', { provider: 'model', name, config: { base_url: 'http://127.0.0.1:9/v1', models: ['m1'], budget: { calls_per_day: 10, tokens_per_day: 100_000, max_tokens_per_call: 100 } }, capabilities: { call: 'on' }, agents });
    const solo = ((await model('Solo', [bot.id])).body.connection as { id: string }).id;
    const shared = ((await model('Shared', [bot.id, asst.id])).body.connection as { id: string }).id;
    const day = new Date(h.sq.now()).toISOString().slice(0, 10);
    const use = h.sq.db.prepare('INSERT INTO connection_usage (connection_id, day, calls, tokens, tokens_estimated) VALUES (?, ?, ?, ?, ?)');
    use.run(solo, day, 3, 900, 200);
    use.run(shared, day, 5, 5000, 0);
    h.sq.db.prepare("INSERT INTO hall_usage_reports (id, agent_id, thread_id, tokens_in, tokens_out, minutes, created_ms) VALUES ('hus_r1', ?, 'thr_x', 100, 50, 4, ?)").run(asst.id, h.sq.now());
    const costs = (await h.api('GET', '/api/v1/hall/costs?days=7')).body as {
      dollars: string;
      connections: { name: string; shared: boolean; tokens_reported: number; tokens_estimated: number }[];
      agents: { agent: { id: string }; billing: string; model: { calls: number; tokens_reported: number; tokens_estimated: number } | null; shared_connections: string[]; reported: { tokens_in: number; minutes: number }; measurable: boolean }[];
    };
    expect(costs.dollars).toBe('not_reported');
    expect(costs.connections.find((c) => c.name === 'Solo')).toMatchObject({ shared: false, tokens_reported: 700, tokens_estimated: 200 });
    const botCost = costs.agents.find((x) => x.agent.id === bot.id)!;
    // QC-h5-12: a connection's tokens are never one agent's (who made each call isn't recorded): shown per connection.
    expect(botCost).toMatchObject({ billing: 'api', model: null, shared_connections: ['Solo', 'Shared'], measurable: false });
    const asstCost = costs.agents.find((x) => x.agent.id === asst.id)!;
    // The shared connection's tokens are no one agent's; Helper's own report is kept apart, and it isn't "measured".
    expect(asstCost).toMatchObject({ model: null, shared_connections: ['Shared'], reported: { tokens_in: 100, minutes: 4 }, measurable: false });
  });
});

describe('H-1, H-11: only the owner; exported and restored', () => {
  it('an agent’s key is refused on every new route; the new tables round-trip', async () => {
    const { a, b } = await setup();
    for (const [method, p] of [
      ['GET', '/api/v1/hall/comparisons'],
      ['POST', '/api/v1/hall/comparisons'],
      ['GET', '/api/v1/hall/billing'],
      ['PUT', '/api/v1/hall/billing'],
      ['GET', '/api/v1/hall/costs'],
    ] as const) {
      const r = await fetch(`${h.base}${p}`, { method, headers: { authorization: `Bearer ${a.key}`, cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
      expect([p, r.status]).toEqual([p, 403]);
    }
    const ids = await tasks(2, a.id);
    await compare({ title: 'Export me', kind: 'agent', a: { entry_id: a.id }, b: { entry_id: b.id }, task_ids: ids });
    await h.api('PUT', '/api/v1/hall/billing', { agent_id: a.id, billing: 'api' });
    const m = await h.mcp(a.key);
    const q = h.sq.submit({ sender: P(h.sq.ownerId()), binding: 'owner_ui', intent: 'ask', to: [a.id], text: 'Q' });
    h.sq.inbox(P(a.id), { claim: true });
    expect(await h.tool(m, 'hall_report_usage', { thread_id: q.thread_id, minutes: 3 })).toMatchObject({ recorded: true });
    const rows = (t: string, db = h.sq.db) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => JSON.stringify(r)).sort();
    const source = Object.fromEntries(HALL_COMPARE_TABLES.map((t) => [t, rows(t)]));
    for (const t of HALL_COMPARE_TABLES) expect(source[t]!.length, t).toBeGreaterThan(0);
    const made = await h.api('POST', '/api/v1/exports');
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-h5-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7996', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      const since = Date.now();
      const report = restoreBundle(target, bytes);
      for (const t of HALL_COMPARE_TABLES) {
        expect(report.tables[t], t).toBe(source[t]!.length);
        expect(atRestore(t, rows(t, target.db), since), t).toEqual(asRestored(t, source[t]!));
      }
      // Runs come back whole, except that one still queued or running is cancelled, with its end time (a3-qc class R2).
      const runs = (db: typeof h.sq.db) => (db.prepare('SELECT * FROM hall_runs').all() as Record<string, unknown>[]);
      const rest = (rs: Record<string, unknown>[]) => rs.map(({ state: _s, ended_ms: _e, finalize_pending: _f, ...r }) => JSON.stringify(r)).sort();
      expect(rest(runs(target.db))).toEqual(rest(runs(h.sq.db)));
      for (const r of runs(target.db)) {
        const was = runs(h.sq.db).find((x) => x.id === r.id)!;
        expect(r.state).toBe(['queued', 'running'].includes(String(was.state)) ? 'canceled' : was.state);
        if (r.state === 'canceled') expect(r.ended_ms).not.toBeNull();
      }
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
