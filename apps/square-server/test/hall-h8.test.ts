import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { exportPack, importPack, PACK_LIMITS, readPack, type HallPack } from '../src/hall/packs.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { harness, type Harness } from './helpers.js';

// TensorHall H8 (Finish): Hall packs (AC-H43) and the Square's schedule setter made
// restrictive-first for a lowered runs-a-day cap (QC-h6-1's remainder).

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const KEY = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const SQUARE_ID = /\b[a-z]{2,10}_[0-9a-z]{26}\b/;
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: ['Launch'] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: 10, ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: 'Keep it short.', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 3, minutes_cap: 30, daily_cap: 4, wake: 'run_now', wake_at: null, step_down: true, ...o });
const events = async () => ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
const count = (table: string) => (h.sq.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

async function setup() {
  h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
  const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
  const b = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
  const c = (await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] })).id;
  const doc: PlanDoc = {
    schema: 'hall.plan/1',
    name: 'Writer and reviewer',
    notes: 'Our weekly notes.',
    template: 'writer_reviewer',
    nodes: [{ id: 'you', who: { kind: 'owner' } }, { id: 'w', who: { kind: 'agent', agent_id: a } }, { id: 'r', who: { kind: 'agent', agent_id: b } }, { id: 'x', who: { kind: 'role', role: 'An editor' } }],
    edges: [edge('wr', 'w', 'r', { checked_by: 'reviewer', autonomy: 4 })],
    loops: [loopOf()],
    ladders: [],
  };
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const plan = made.body.id as string;
  const saved = await h.api('PUT', `/api/v1/hall/plans/${plan}`, { doc, rev: 1 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const task = async (body: Record<string, unknown>) => {
    const r = await h.api('POST', '/api/v1/hall/tasks', { title: 'Summarise the week', instruction: 'Summarise the week in three lines.', state: 'ready', checks: [{ kind: 'answered' }], ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body.task as { id: string }).id;
  };
  await task({ entry_id: a, others: [c], checks: [{ kind: 'answered' }, { kind: 'handoff_returned', agent_id: b }], good_result: 'Three short lines.', skill: 'summaries' });
  await task({ title: 'Review a draft', instruction: 'Review the draft and say what to fix.', entry_id: b, held_out: true });
  await task({ title: 'Something else', instruction: 'Not for this plan.', entry_id: c });
  return { a, b, c, plan };
}

describe('AC-H43: a Hall pack exports a plan, its contracts and a task set with nothing secret in it, and imports as drafts only', () => {
  it('the file: agents as roles, nothing that only makes sense in this Square, what was left out counted; history', async () => {
    const { plan } = await setup();
    const r = await h.api('GET', `/api/v1/hall/packs/export?plan=${plan}&tasks=plan`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const pack = r.body as unknown as HallPack;
    const text = JSON.stringify(pack);
    expect(text).not.toMatch(SQUARE_ID);
    expect(pack.schema).toBe('hall.pack/1');
    expect(pack.plan.nodes.map((n) => n.who)).toEqual([{ kind: 'owner' }, { kind: 'role', role: 'Codex' }, { kind: 'role', role: 'Claude' }, { kind: 'role', role: 'An editor' }]);
    // The contracts travel whole; only the project names (this Square's) are left out.
    expect(pack.plan.edges[0]).toMatchObject({ autonomy: 4, checked_by: 'reviewer', daily_cap: 10, context: { thread: 'all', projects: [] } });
    expect(pack.plan.loops[0]).toMatchObject({ round_cap: 3, minutes_cap: 30, daily_cap: 4, brief: 'Keep it short.' });
    // The tasks for this plan's agents, each with the node it goes to; the agent outside the plan, the hand-off check's
    // agent and the record ids left out, and counted.
    expect(pack.tasks.map((t) => [t.title, t.node, t.held_out])).toEqual([
      ['Summarise the week', 'w', false],
      ['Review a draft', 'r', true],
    ]);
    expect(pack.tasks[0]!.checks).toEqual([{ kind: 'answered' }]);
    expect(pack.left_out).toEqual({ agents_made_roles: 2, project_names: 1, task_agents: 1, handoff_checks: 1 });
    expect((await h.api('GET', `/api/v1/hall/packs/export?plan=${plan}&tasks=all`)).body.tasks).toHaveLength(3);
    expect((await h.api('GET', `/api/v1/hall/packs/export?plan=${plan}&tasks=none`)).body.tasks).toEqual([]);
    expect(await events()).toContain('hall.pack_exported');
    // An agent's key is refused (owner routes only, H-1).
    const k = (await h.addAgent({ name: 'Probe', vendor: 'openai', reachability: ['pull'] })).key;
    const asAgent = await fetch(`${h.base}/api/v1/hall/packs/export?plan=${plan}`, { headers: { authorization: `Bearer ${k}` } });
    expect(asAgent.status).not.toBe(200);
  });

  it('credential-shaped text never leaves: redacted in the file, and counted', async () => {
    const { plan } = await setup();
    // Text that slipped in before (written below the checks): it is redacted on the way out, never exported.
    const v = h.sq.db.prepare('SELECT version, doc FROM hall_plan_versions WHERE plan_id = ? ORDER BY version DESC LIMIT 1').get(plan) as { version: number; doc: string };
    const doc = JSON.parse(v.doc) as PlanDoc;
    doc.loops[0]!.brief = `Use ${KEY} to log in.`;
    h.sq.db.prepare('UPDATE hall_plan_versions SET doc = ? WHERE plan_id = ? AND version = ?').run(JSON.stringify(doc), plan, v.version);
    h.sq.db.prepare("UPDATE hall_tasks SET instruction = ? WHERE title = 'Summarise the week'").run(`Log in with ${KEY} first.`);
    const pack = exportPack(h.sq, owner(), plan, { tasks: 'plan' });
    expect(JSON.stringify(pack)).not.toContain('sk-ant-api03');
    expect(pack.left_out.redacted).toBe(2);
  });

  it('import: drafts only, after a fresh confirmation; the roles to fill; tasks with no agent chosen; history', async () => {
    const { plan } = await setup();
    const pack = (await h.api('GET', `/api/v1/hall/packs/export?plan=${plan}&tasks=plan`)).body;
    const preview = await h.api('POST', '/api/v1/hall/packs/preview', { pack });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body).toMatchObject({ name: 'Writer and reviewer', roles: ['Codex', 'Claude', 'An editor'], lines: 1, loops: 1, tasks: [{ title: 'Summarise the week', for: 'Codex' }, { title: 'Review a draft', for: 'Claude', held_out: true }] });
    const before = { plans: count('hall_plans'), tasks: count('hall_tasks'), modes: count('relationships') };
    stale();
    const asked = await h.api('POST', '/api/v1/hall/packs/import', { pack });
    expect([asked.status, asked.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect({ plans: count('hall_plans'), tasks: count('hall_tasks'), modes: count('relationships') }).toEqual(before);
    fresh();
    const done = await h.api('POST', '/api/v1/hall/packs/import', { pack });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const id = done.body.plan_id as string;
    const row = h.sq.db.prepare('SELECT name, state, active_version FROM hall_plans WHERE id = ?').get(id) as { name: string; state: string; active_version: number | null };
    // A draft (never applied), named apart from the plan it came from.
    expect(row).toEqual({ name: 'Writer and reviewer (imported)', state: 'draft', active_version: null });
    const doc = JSON.parse((h.sq.db.prepare('SELECT doc FROM hall_plan_versions WHERE plan_id = ?').get(id) as { doc: string }).doc) as PlanDoc;
    expect(doc.nodes.filter((n) => n.who.kind === 'role')).toHaveLength(3);
    const tasks = h.sq.db.prepare('SELECT state, entry_id, others, held_out FROM hall_tasks WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(done.body.task_ids)) as { state: string; entry_id: string | null; others: string; held_out: number }[];
    expect(tasks).toEqual([
      { state: 'draft', entry_id: null, others: '[]', held_out: 0 },
      { state: 'draft', entry_id: null, others: '[]', held_out: 1 },
    ]);
    // Nothing in the Square changed: no pair, no cap.
    expect(count('relationships')).toBe(before.modes);
    expect(await events()).toEqual(expect.arrayContaining(['hall.pack_imported', 'hall.plan_saved', 'hall.task_saved']));
  });

  it('a malformed, oversized, foreign or credential-carrying pack creates nothing', async () => {
    const { plan } = await setup();
    fresh();
    const good = (await h.api('GET', `/api/v1/hall/packs/export?plan=${plan}&tasks=plan`)).body as unknown as HallPack;
    const before = { plans: count('hall_plans'), tasks: count('hall_tasks') };
    const bad: [string, unknown][] = [
      ['not a pack', { hello: 'world' }],
      ['another schema', { ...good, schema: 'hall.pack/2' }],
      ['an extra field', { ...good, extra: 1 }],
      ['an agent by id', { ...good, plan: { ...good.plan, nodes: [...good.plan.nodes, { id: 'z', who: { kind: 'agent', agent_id: 'prn_01m7kyf5cny42mg74znm156c6w' } }] } }],
      ['a Square id in a word', { ...good, plan: { ...good.plan, notes: 'see prn_01m7kyf5cny42mg74znm156c6w' } }],
      ['a credential', { ...good, tasks: [{ ...good.tasks[0]!, instruction: `Use ${KEY}.` }] }],
      ['a task for a node it lacks', { ...good, tasks: [{ ...good.tasks[0]!, node: 'nobody' }] }],
      ['a plan its checks refuse', { ...good, plan: { ...good.plan, loops: [{ ...good.plan.loops[0]!, writer: 'nobody' }] } }],
      ['too many tasks', { ...good, tasks: Array.from({ length: PACK_LIMITS.tasks + 1 }, () => good.tasks[0]) }],
      ['oversized', { ...good, plan: { ...good.plan, notes: 'x'.repeat(2000) }, tasks: Array.from({ length: 40 }, () => ({ ...good.tasks[0]!, instruction: 'y'.repeat(7900) })) }],
    ];
    for (const [what, pack] of bad) {
      expect(() => readPack(h.sq, pack), what).toThrow();
      const r = await h.api('POST', '/api/v1/hall/packs/import', { pack });
      expect(r.status, `${what}: ${JSON.stringify(r.body)}`).toBeGreaterThanOrEqual(400);
      expect(r.status, what).toBeLessThan(500);
    }
    expect(() => importPack(h.sq, owner(), { ...good, tasks: [{ ...good.tasks[0]!, title: KEY }] }, { confirm: () => undefined })).toThrow(/password, key or token/);
    expect({ plans: count('hall_plans'), tasks: count('hall_tasks') }).toEqual(before);
  });
});

describe('The schedule setter is restrictive-first (QC-h6-1’s remainder, H8)', () => {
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
  it('lowering the runs-a-day cap, setting one, and pausing take effect when history can’t be written; raising it or switching it on does not', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const made = await h.api('POST', '/api/v1/schedules', { agent_id: a, name: 'Digest', prompt: 'Summarise the night.', rule: { type: 'daily', at: '07:30' } });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const id = ((made.body.schedule as { id: string } | undefined)?.id ?? made.body.id) as string;
    const row = () => h.sq.db.prepare('SELECT rev, runs_per_day, enabled FROM schedules WHERE id = ?').get(id) as { rev: number; runs_per_day: number | null; enabled: number };
    const patch = (body: Record<string, unknown>) => h.api('PATCH', `/api/v1/schedules/${id}`, { expected_rev: row().rev, ...body });
    expect((await patch({ runs_per_day: 10 })).status).toBe(200);
    const restore = failHistory();
    try {
      // Narrowing: lower the cap, then pause. Both take effect.
      expect((await patch({ runs_per_day: 4 })).status).toBe(200);
      expect(row().runs_per_day).toBe(4);
      // Widening: raise the cap, or switch it back on later: refused while history can't be written, nothing changed.
      const raised = await patch({ runs_per_day: 8 });
      expect(raised.status).toBeGreaterThanOrEqual(500);
      expect(row().runs_per_day).toBe(4);
      expect((await patch({ runs_per_day: null })).status).toBeGreaterThanOrEqual(500);
      expect(row().runs_per_day).toBe(4);
      expect((await patch({ enabled: false })).status).toBe(200);
      expect(row().enabled).toBe(0);
      expect((await patch({ enabled: true })).status).toBeGreaterThanOrEqual(500);
      expect(row().enabled).toBe(0);
    } finally {
      restore();
    }
    // The gaps are counted for Activity, as for every restrictive control.
    expect(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'unlogged_controls'").pluck().get())).toBeGreaterThanOrEqual(2);
    // With history back, widening works and is logged first.
    expect((await patch({ runs_per_day: 8, enabled: true })).status).toBe(200);
    expect(row()).toMatchObject({ runs_per_day: 8, enabled: 1 });
  });
});

describe('AC-H40: “Graduate to a script” (named here at H8; built at H6)', () => {
  it('makes a brief from the recorded runs and the routine’s own words, and pauses the routine only when the owner applies it', async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const made = await h.api('POST', '/api/v1/schedules', { agent_id: a, name: 'Digest', prompt: 'Summarise the night in three lines.', rule: { type: 'daily', at: '07:30' } });
    const id = ((made.body.schedule as { id: string } | undefined)?.id ?? made.body.id) as string;
    const { applyFindings } = await import('../src/hall/health/findings.js');
    const { makeSuggestions } = await import('../src/hall/improve/suggestions.js');
    applyFindings(h.sq.db, h.sq.now(), [{ detector: 'ready_to_graduate', severity: 'info', subject_kind: 'schedule', subject_id: id, evidence: { schedule: id, agent: a, runs: 20, ran_share: 100, days_unchanged: 40 } }]);
    makeSuggestions(h.sq);
    const s = h.sq.db.prepare("SELECT id, card FROM hall_suggestions WHERE kind = 'graduate' AND state = 'new'").get() as { id: string; card: string };
    const card = JSON.parse(s.card) as { brief: string; changes: { after: unknown }[] };
    expect(card.brief).toMatch(/has run 20 times, 100% as planned/);
    expect(card.brief).toContain('Summarise the night in three lines.');
    // Nothing is paused by the card itself.
    const enabled = () => (h.sq.db.prepare('SELECT enabled FROM schedules WHERE id = ?').get(id) as { enabled: number }).enabled;
    expect(enabled()).toBe(1);
    // The owner's Apply pauses it (an agent can't: AC-H34).
    expect((await h.api('POST', `/api/v1/hall/suggestions/${s.id}`, { act: 'apply' })).status).toBe(200);
    expect(enabled()).toBe(0);
  });
});

describe('Plans as an A/B kind, stricter-or-equal only (H8, 17 Nov)', () => {
  const plan = async (doc: PlanDoc) => {
    fresh();
    const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
    const saved = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    return { id: made.body.id as string, version: saved.body.version as number };
  };
  const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
  const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Stricter', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
  const line = (o: Partial<PlanEdge> = {}): PlanEdge => ({ id: 'wr', from: 'w', to: 'r', kind: 'transfer', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'check', expected_minutes: null, daily_cap: null, ...o });
  const pair = async () => {
    h = await harness({ env: { TS_HALL: 'on' }, billing: 'subscription' });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
    return { a, b };
  };

  it('a stricter version runs, and holds and caps only inside its own runs’ threads; nothing else in the Square changes', async () => {
    const { a, b } = await pair();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: a, to_id: b, mode: 'pass_through' })).status).toBe(200);
    const tasks: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await h.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: `Do job ${i}, asking Claude to check it.`, entry_id: a, others: [b], state: 'ready', checks: [{ kind: 'answered' }] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      tasks.push((r.body.task as { id: string }).id);
    }
    // The version holds Codex → Claude ("I approve it") and caps it at 2 messages: stricter than the Square's "straight through".
    const p = await plan(docOf({ nodes: nodesOf({ w: a, r: b }), edges: [line({ autonomy: 2, checked_by: 'nobody', daily_cap: 2 })] }));
    const made = await h.api('POST', '/api/v1/hall/comparisons', { title: 'Hold Codex to Claude?', kind: 'plan', a: {}, b: { plan_id: p.id, version: p.version }, task_ids: tasks });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const cid = (made.body.comparison as { id: string }).id;
    const runs = h.sq.db.prepare('SELECT version, plan_rules FROM hall_runs WHERE comparison_id = ? ORDER BY queued_ms').all(cid) as { version: string; plan_rules: string | null }[];
    expect(runs.map((r) => r.version)).toEqual(['A', 'B', 'B', 'A']);
    for (const r of runs) expect(r.plan_rules === null).toBe(r.version === 'A');
    expect(JSON.parse(runs.find((r) => r.version === 'B')!.plan_rules!)).toMatchObject({ holds: [`${a}>${b}`], caps: { [`${a}>${b}`]: 2 } });
    // Into tonight's window; each run in turn, Codex writing to Claude inside it.
    const now0 = h.sq.now();
    const d0 = new Date(now0);
    let t = Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate(), 2, 0, 0);
    if (t <= now0) t += 86_400_000;
    h.clock.advance(t - now0);
    await h.worker.maintain();
    const { runBenchPass } = await import('../src/hall/bench/runs.js');
    const seen: Record<'A' | 'B', string[]> = { A: [], B: [] };
    let capped = '';
    for (let i = 0; i < 12 && (seen.A.length === 0 || seen.B.length === 0); i++) {
      await runBenchPass(h.sq);
      const r = h.sq.db.prepare("SELECT version, thread_id, request_id FROM hall_runs WHERE comparison_id = ? AND state = 'running'").get(cid) as { version: 'A' | 'B'; thread_id: string; request_id: string } | undefined;
      if (r && seen[r.version].length === 0) {
        h.sq.inbox(P(a), { claim: true });
        const sent = h.sq.submit({ sender: P(a), binding: 'mcp', intent: 'ask', threadId: r.thread_id, to: [b], text: 'Please check my draft.' });
        seen[r.version] = sent.deliveries.map((x) => `${x.state}${x.reason ? `: ${x.reason}` : ''}`);
        if (r.version === 'B') {
          // Its cap: a second message goes (held), a third is refused in plain words.
          h.sq.submit({ sender: P(a), binding: 'mcp', intent: 'ask', threadId: r.thread_id, to: [b], text: 'And another note.' });
          try {
            h.sq.submit({ sender: P(a), binding: 'mcp', intent: 'ask', threadId: r.thread_id, to: [b], text: 'One more.' });
          } catch (e) {
            capped = (e as Error).message;
          }
        }
        h.sq.submit({ sender: P(a), binding: 'mcp', intent: 'reply', requestId: r.request_id, text: 'Done.' });
      }
      h.clock.advance(60_000);
      await h.worker.maintain();
    }
    // A (the Square as it is): straight through. B: held, saying why; its cap refused the third.
    expect(seen.A[0]).not.toMatch(/^held/);
    expect(seen.B[0]).toMatch(/^held: Held: the plan under test/);
    expect(capped).toMatch(/plan under test .* at most 2 messages/);
    // Outside the runs, nothing changed: the pair is as it was, and a message between them goes straight through.
    expect(h.sq.effectiveMediation(a, b)?.mode).toBe('pass_through');
    // (The rest of the comparison stopped, and past the half hour an agent stays contained after its last run.)
    expect((await h.api('POST', `/api/v1/hall/comparisons/${cid}/cancel`)).status).toBe(200);
    h.clock.advance(31 * 60_000);
    await h.worker.maintain();
    await runBenchPass(h.sq);
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_runs WHERE comparison_id = ? AND state = 'running'").get(cid)).toEqual({ n: 0 });
    const outside = h.sq.submit({ sender: P(a), binding: 'mcp', intent: 'ask', to: [b], text: 'Outside any run.' });
    expect(outside.deliveries[0]!.state).not.toBe('held');
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_edge_caps').get()).toEqual({ n: 0 });
    expect(h.sq.db.prepare('SELECT state FROM hall_plans WHERE id = ?').get(p.id)).toEqual({ state: 'draft' });
  });

  it('a version that would loosen anything is refused at creation, naming the field; nothing is queued', async () => {
    const { a, b } = await pair();
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: a, to_id: b, mode: 'hold' })).status).toBe(200);
    const tasks: string[] = [];
    for (let i = 0; i < 2; i++) tasks.push(((await h.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: `Job ${i}.`, entry_id: a, state: 'ready' })).body.task as { id: string }).id);
    const loose = await plan(docOf({ nodes: nodesOf({ w: a, r: b }), edges: [line()] }));
    const refused = await h.api('POST', '/api/v1/hall/comparisons', { title: 'Let it through?', kind: 'plan', a: {}, b: { plan_id: loose.id, version: loose.version }, task_ids: tasks });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe('This version lets Codex’s messages to Claude go straight through, which your Square holds for your approval today; comparisons can only test stricter plans.');
    // "Secrets removed" where the Square lets messages straight through can't be tested inside a thread: refused, saying so.
    expect((await h.api('PUT', '/api/v1/mediation', { from_id: a, to_id: b, mode: 'pass_through' })).status).toBe(200);
    const redact = await plan(docOf({ name: 'Redact', nodes: nodesOf({ w: a, r: b }), edges: [line({ autonomy: 3, checked_by: 'owner_after' })] }));
    const r2 = await h.api('POST', '/api/v1/hall/comparisons', { title: 'Redact?', kind: 'plan', a: {}, b: { plan_id: redact.id, version: redact.version }, task_ids: tasks });
    expect(r2.status).toBe(409);
    expect(r2.body.message).toMatch(/can only hold or refuse inside its thread/);
    // A cap the Square has today, raised: refused.
    const capped = await plan(docOf({ name: 'Capped', nodes: nodesOf({ w: a, r: b }), edges: [line({ daily_cap: 5 })] }));
    const pre = await h.api('GET', `/api/v1/hall/plans/${capped.id}/preview`);
    expect((await h.api('POST', `/api/v1/hall/plans/${capped.id}/apply`, { version: pre.body.version, digest: pre.body.digest })).status).toBe(200);
    const more = await plan(docOf({ name: 'More', nodes: nodesOf({ w: a, r: b }), edges: [line({ daily_cap: 9 })] }));
    const r3 = await h.api('POST', '/api/v1/hall/comparisons', { title: 'More?', kind: 'plan', a: {}, b: { plan_id: more.id, version: more.version }, task_ids: tasks });
    expect(r3.status).toBe(409);
    expect(r3.body.message).toBe('This version lets Codex send Claude up to 9 messages a day, which your Square caps at 5 today; comparisons can only test stricter plans.');
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_comparisons').get()).toEqual({ n: 0 });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_runs').get()).toEqual({ n: 0 });
  });
});
