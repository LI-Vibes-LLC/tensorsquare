import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { applyFindings } from '../src/hall/health/findings.js';
import { makeSuggestions, proposeFromResearch, RESEARCH_BRIEF_MAX } from '../src/hall/improve/suggestions.js';
import { EXPERIMENT } from '../src/hall/research/experiments.js';
import { runBenchPass } from '../src/hall/bench/runs.js';
import { actFindingsAbout } from '../src/hall/shape/seams.js';
import { readPack, type HallPack } from '../src/hall/packs.js';
import type { PlanDoc, PlanEdge } from '../src/hall/shape/plan.js';
import { harness, type Harness } from './helpers.js';

// TensorHall QC round h8 (the four merges and H8): each finding's test fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const act = (id: string, a: string) => h.api('POST', `/api/v1/hall/suggestions/${id}`, { act: a });
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
const cards = () => (h.sq.db.prepare("SELECT id, kind, card FROM hall_suggestions WHERE state = 'new' ORDER BY created_ms").all() as { id: string; kind: string; card: string }[]).map((r) => ({ ...r, card: JSON.parse(r.card) as { plan?: boolean; changes: { target: { kind: string; ref?: Record<string, string> }; before: unknown; after: unknown }[]; suggest: string } }));
const find = (detector: string, subject_kind: string, subject_id: string, evidence: Record<string, unknown>) => {
  applyFindings(h.sq.db, h.sq.now(), [{ detector: detector as never, severity: 'act', subject_kind: subject_kind as never, subject_id, evidence }]);
  makeSuggestions(h.sq);
};
async function plan(doc: PlanDoc, applied = true): Promise<string> {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const id = made.body.id as string;
  expect((await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: 1 })).status).toBe(200);
  if (applied) {
    const pre = await h.api('GET', `/api/v1/hall/plans/${id}/preview`);
    expect((await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.body.version, digest: pre.body.digest })).status).toBe(200);
  }
  return id;
}
const failHistory = () => {
  const j = h.sq.journal as unknown as { append: (e: unknown) => unknown };
  const orig = j.append.bind(j);
  j.append = () => {
    throw new Error('history unavailable');
  };
  return () => {
    j.append = orig;
  };
};
async function toWindow() {
  const now = h.clock.now();
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 2, 0, 0);
  if (t <= now) t += 86_400_000;
  h.clock.advance(t - now);
  await h.worker.maintain();
}
async function experimentSetup() {
  h = await harness({ env: { TS_HALL: 'on' } });
  const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
  const b = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
  const tasks: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = await h.api('POST', '/api/v1/hall/tasks', { title: i < 2 ? `Visible ${i}` : `Held out ${i}`, instruction: `Job ${i}.`, entry_id: a, state: 'ready', held_out: i >= 2, checks: [], good_result: 'Three lines.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    tasks.push((r.body.task as { id: string }).id);
  }
  expect((await h.api('PUT', '/api/v1/hall/bench/judge', { judge_id: b })).status).toBe(200);
  const e = await h.api('POST', '/api/v1/hall/experiments', { goal: 'Shorter answers', variable: 'brief', task_ids: tasks, baseline: {}, candidates: [{ brief: 'One line.' }] });
  expect(e.status, JSON.stringify(e.body)).toBe(200);
  return { a, b, tasks, exp: (e.body.experiment as { id: string }).id };
}

describe('QC-h8-1: joined plan changes are restrictive-first', () => {
  it('a narrowing plan card’s Apply, and the Undo of a widening one, take effect when history can’t be written', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    const c = (await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] })).id;
    const id = await plan(docOf({ nodes: nodesOf({ w: a, r: b, x: c }), edges: [edge('wr', 'w', 'r')] }));
    // Widening (hold to secrets removed), with history working.
    find('bottleneck', 'edge', `${a}>${b}`, { from: a, to: b, items: 12, wait_share: 70, unchanged: 12 });
    const widen = cards().find((s) => s.kind === 'autonomy')!;
    fresh();
    expect((await act(widen.id, 'apply')).status).toBe(200);
    expect(h.sq.relationshipMode(a, b)).toBe('auto_redact');
    // Its Undo narrows back to held: with history failing, it takes effect (logged after).
    const restore = failHistory();
    try {
      expect((await act(widen.id, 'undo')).status).toBe(200);
      expect(h.sq.relationshipMode(a, b)).toBe('hold');
    } finally {
      restore();
    }
    // Drift: traffic on a line the plan lacks: adding it, held, narrows; with history failing, it takes effect too.
    find('drift', 'edge', `${a}>${c}`, { from: a, to: c, why: 'not_in_plan', hops: 3 });
    const narrow = cards().find((s) => s.card.changes[0]?.target.ref?.plan === id && s.id !== widen.id)!;
    const version = () => (h.sq.db.prepare('SELECT active_version FROM hall_plans WHERE id = ?').get(id) as { active_version: number }).active_version;
    const v0 = version();
    const restore2 = failHistory();
    try {
      expect((await act(narrow.id, 'apply')).status).toBe(200);
      // The plan's next version is in force, with the line (held, as the pair already is by default).
      expect(version()).toBeGreaterThan(v0);
      const doc = JSON.parse((h.sq.db.prepare('SELECT doc FROM hall_plan_versions WHERE plan_id = ? AND version = ?').get(id, version()) as { doc: string }).doc) as PlanDoc;
      expect(doc.edges).toHaveLength(2);
      expect(h.sq.effectiveMediation(a, c)?.mode).toBe('hold');
    } finally {
      restore2();
    }
    expect(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'unlogged_controls'").pluck().get())).toBeGreaterThan(0);
    // Widening still waits for history: with it failing, nothing changes.
    find('bottleneck', 'edge', `${a}>${b}`, { from: a, to: b, items: 13, wait_share: 71, unchanged: 13 });
    const again = cards().find((s) => s.kind === 'autonomy')!;
    const r2 = failHistory();
    try {
      expect((await act(again.id, 'apply')).status).toBeGreaterThanOrEqual(500);
    } finally {
      r2();
    }
    expect(h.sq.relationshipMode(a, b)).toBe('hold');
  });
});

describe('QC-h8-2: a stopped experiment starts no new judging after recovery', () => {
  it('a run waiting to be graded when the experiment stops is graded, but no judging is queued or asked', async () => {
    const { exp } = await experimentSetup();
    await toWindow();
    await runBenchPass(h.sq);
    const cmp = (h.sq.db.prepare('SELECT comparison_id FROM hall_trials WHERE experiment_id = ? AND comparison_id IS NOT NULL').get(exp) as { comparison_id: string } | undefined)?.comparison_id;
    expect(cmp).toBeTruthy();
    // As if the worker committed its last answered run and crashed before grading it: nothing live but that run.
    const runs = h.sq.db.prepare('SELECT id FROM hall_runs WHERE comparison_id = ? ORDER BY queued_ms').all(cmp) as { id: string }[];
    const end = h.sq.db.prepare("UPDATE hall_runs SET state = 'ended', end_reason = 'answered', started_ms = ?, ended_ms = ?, finalize_pending = ? WHERE id = ?");
    runs.forEach((r, i) => end.run(h.sq.now() - 60_000, h.sq.now(), i === 0 ? 1 : 0, r.id));
    h.sq.db.prepare("UPDATE hall_judgings SET state = 'ended' WHERE state IN ('queued','asked')").run();
    expect((await h.api('POST', `/api/v1/hall/experiments/${exp}/stop`)).status).toBe(200);
    await runBenchPass(h.sq);
    await runBenchPass(h.sq);
    expect(h.sq.db.prepare('SELECT finalize_pending FROM hall_runs WHERE id = ?').get(runs[0]!.id)).toEqual({ finalize_pending: 0 });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_judgings WHERE run_id = ?').get(runs[0]!.id)).toEqual({ n: 0 });
  });
});

describe('QC-h8-3: a plan card shows its exact changes; one no plan can make only records that the owner made it', () => {
  it('a concrete plan card is an ordinary card; a placeholder’s “I’ve done it” records it and changes nothing', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const c = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
    const id = await plan(docOf({ nodes: nodesOf({ w: a, x: c }), edges: [edge('wx', 'w', 'x')] }));
    find('quiet', 'plan', `${id}:wx`, { from: a, to: c, days: 30 });
    const quiet = cards().find((s) => s.card.changes[0]?.target.ref?.plan === id)!;
    expect(quiet.card.plan).toBeUndefined();
    find('self_grading', 'work', 'wrk_1', { work: 'wrk_1', agent: a });
    const manual = cards().find((s) => s.kind === 'add_reviewer')!;
    expect(manual.card.plan).toBe(true);
    const before = h.sq.db.prepare('SELECT active_version FROM hall_plans WHERE id = ?').get(id);
    const done = await act(manual.id, 'apply');
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM hall_suggestions WHERE id = ?').get(manual.id)).toEqual({ state: 'applied' });
    expect(h.sq.db.prepare('SELECT active_version FROM hall_plans WHERE id = ?').get(id)).toEqual(before);
  });
});

describe('QC-h8-4: a tested research brief is never cut', () => {
  it('a 1,500-character winning brief reaches the card whole; the limit is the experiments’ own', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    expect(RESEARCH_BRIEF_MAX).toBe(EXPERIMENT.brief);
    const brief = `${'Answer first, then check. '.repeat(57)}END`;
    expect(brief.length).toBeGreaterThan(1000);
    expect(brief.length).toBeLessThanOrEqual(RESEARCH_BRIEF_MAX);
    const id = proposeFromResearch(h.sq, { kind: 'prompt_fix', experiment: 'hex_01m7test0000000000000000000', title: 'A new brief', evidence: {}, before: '', after: brief, label: 'tested' });
    const card = JSON.parse((h.sq.db.prepare('SELECT card FROM hall_suggestions WHERE id = ?').get(id) as { card: string }).card) as { suggest: string; instruction: { text: string } };
    expect(card.suggest).toContain(brief);
    expect(card.instruction.text).toContain(brief);
    expect(() => proposeFromResearch(h.sq, { kind: 'prompt_fix', experiment: 'hex_01m7test0000000000000000001', title: 'Too long', evidence: {}, before: '', after: 'x'.repeat(RESEARCH_BRIEF_MAX + 1), label: 'tested' })).toThrow(/at most 2000/);
  });
});

describe('QC-h8-5: findings about an agent’s schedule hold its rung', () => {
  it('an open act finding whose subject is a schedule but whose evidence names the agent counts', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    expect(actFindingsAbout(h.sq.db, a)).toBe(0);
    applyFindings(h.sq.db, h.sq.now(), [{ detector: 'stale_routine', severity: 'act', subject_kind: 'schedule', subject_id: 'sch_01m7test0000000000000000000', evidence: { schedule: 'sch_01m7test0000000000000000000', agent: a, why: 'disabled' } }]);
    expect(actFindingsAbout(h.sq.db, a)).toBe(1);
  });
});

describe('QC-h8-6: a mediation-drift card sets the pair back to its plan', () => {
  it('a pair changed since its plan was applied is restored to the plan’s mode by Apply', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    await plan(docOf({ nodes: nodesOf({ w: a, r: b }), edges: [edge('wr', 'w', 'r', { kind: 'transfer' })] }));
    expect(h.sq.relationshipMode(a, b)).toBe('hold');
    fresh();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: a, to_id: b, mode: 'pass_through' })).status).toBe(200);
    find('drift', 'edge', `${a}>${b}`, { from: a, to: b, why: 'mode', planned: 'hold', now: 'pass_through' });
    const s = cards().find((x) => x.kind === 'plan_change')!;
    expect(s.card.plan).toBeUndefined();
    expect(s.card.changes[0]).toMatchObject({ target: { kind: 'pair_mode', from: a, to: b }, before: 'pass_through', after: 'hold' });
    expect((await act(s.id, 'apply')).status).toBe(200);
    expect(h.sq.relationshipMode(a, b)).toBe('hold');
  });
});

describe('QC-h8-7: a pack never carries a task an experiment holds out', () => {
  it('held-out tasks of a running experiment are left out of both task selections, and counted', async () => {
    const { a, tasks } = await experimentSetup();
    const id = await plan(docOf({ nodes: nodesOf({ w: a }) }), false);
    for (const which of ['all', 'plan'] as const) {
      const r = await h.api('GET', `/api/v1/hall/packs/export?plan=${id}&tasks=${which}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const pack = r.body as unknown as HallPack;
      expect(pack.tasks.map((t) => t.title).sort(), which).toEqual(['Visible 0', 'Visible 1']);
      expect(pack.left_out.held_out_tasks, which).toBe(2);
    }
    expect(tasks).toHaveLength(4);
  });
});

describe('QC-h8-8: a pack’s 256 KB is in bytes', () => {
  it('twelve tasks of 7,900 CJK characters (fewer than 100,000 characters, over 280 KB) are refused on export and import', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const id = await plan(docOf({ nodes: nodesOf({ w: a }) }), false);
    const cjk = '測'.repeat(7900);
    for (let i = 0; i < 12; i++) expect((await h.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: cjk, entry_id: a, state: 'ready' })).status).toBe(200);
    const exp = await h.api('GET', `/api/v1/hall/packs/export?plan=${id}&tasks=all`);
    expect([exp.status, exp.body.message]).toEqual([409, expect.stringMatching(/larger than 256 KB/)]);
    // The same as an import: built from a smaller export.
    const small = (await h.api('GET', `/api/v1/hall/packs/export?plan=${id}&tasks=none`)).body as unknown as HallPack;
    const big = { ...small, tasks: Array.from({ length: 12 }, (_, i) => ({ title: `Task ${i}`, instruction: cjk, good_result: '', checks: [], skill: null, held_out: false, node: null })) };
    expect(JSON.stringify(big).length).toBeLessThan(256 * 1024);
    expect(() => readPack(h.sq, big)).toThrow(/larger than 256 KB/);
    const before = (h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_tasks').get() as { n: number }).n;
    fresh();
    const r = await h.api('POST', '/api/v1/hall/packs/import', { pack: big });
    expect(r.status).toBe(400);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_tasks').get() as { n: number }).n).toBe(before);
  });
});
