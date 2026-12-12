import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { findPlaces } from '../src/help/places.js';
import { gather } from '../src/hall/health/gather.js';
import { runDetectors } from '../src/hall/health/findings.js';
import { utcDay } from '../src/hall/ingest.js';
import { planDrift } from '../src/hall/shape/drift.js';
import { ladderView } from '../src/hall/shape/ladder.js';
import type { PlanDoc, PlanEdge } from '../src/hall/shape/plan.js';
import { harness, type Harness } from './helpers.js';

// TensorHall integration 1: H3 (plans) joined to H1 (see) and H2 (health). Each seam the lanes left for
// each other, joined and tested: H2's plan detectors read H3's plans; H3's rung offer waits on H2's act findings; H3's
// contract carries H2's anti-jobs; H3's drift reads the map's windows (H1); the gate's refusals reach detector 12; the
// rail's places, Today and migrations carry both lanes. Stand-in agents only.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const DAY = 86_400_000;
const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const agentNode = (id: string, agent: string) => ({ id, who: { kind: 'agent' as const, agent_id: agent } });
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });

async function agents(n: number) {
  const out: { id: string; key: string }[] = [];
  for (let i = 0; i < n; i++) out.push(await h.addAgent({ name: `Agent ${String.fromCharCode(65 + i)}`, vendor: 'openai', reachability: ['pull'] }));
  return out;
}
async function applied(doc: PlanDoc): Promise<string> {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const id = made.body.id as string;
  expect((await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: 1 })).status).toBe(200);
  const pre = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body;
  expect((await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.version, digest: pre.digest })).status).toBe(200);
  return id;
}
const edgeDay = (day: string, from: string, to: string, kind: string, hops: number) =>
  h.sq.db.prepare('INSERT INTO hall_edge_days (day, from_id, to_id, kind, hops, answered, returned, read, delivered, waiting, failed, rejected, expired, declined, canceled, held, approx, bytes) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)').run(day, from, to, kind, hops);
const findings = (detector: string) => h.sq.db.prepare("SELECT subject_kind, subject_id, evidence FROM hall_findings WHERE detector = ? AND state = 'open'").all(detector) as { subject_kind: string; subject_id: string; evidence: string }[];

describe('Integration 1: H3 joined to H1 and H2', () => {
  it('H2’s plan detectors read H3’s plans in force: a quiet plan edge, drift in mode, the loops', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c] = await agents(3);
    const plan = await applied(
      docOf({
        nodes: [agentNode('a', a!.id), agentNode('b', b!.id), agentNode('c', c!.id)],
        edges: [edge('ab', 'a', 'b', { autonomy: 1 }), edge('bc', 'b', 'c', { checked_by: 'reviewer', autonomy: 4 })],
        loops: [{ id: 'l1', label: 'Draft and review', brief: '', members: ['a', 'b'], writer: 'a', reviewer: 'b', stop: 'reviewer_accepts', round_cap: 2, minutes_cap: 60, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true }],
      }),
    );
    const input = gather(h.sq);
    expect(input.plans.edges.map((e) => [e.id, e.from, e.to, e.mode]).sort()).toEqual([
      [`${plan}:ab`, a!.id, b!.id, 'owner_edits'],
      [`${plan}:bc`, b!.id, c!.id, 'pass_through'],
    ]);
    expect(input.plans.loops).toEqual([{ id: `${plan}:l1`, writer: a!.id, reviewer: b!.id }]);
    // a → b changed outside the plan; b → c has had no traffic for 30 days.
    h.sq.setRelationship(owner(), a!.id, b!.id, 'pass_through');
    edgeDay(utcDay(h.sq.now()), a!.id, b!.id, 'ask', 3);
    expect(runDetectors(h.sq, { force: true }).ran).toBe(true);
    const drift = findings('drift').map((f) => JSON.parse(f.evidence) as { why: string; planned?: string; now?: string });
    expect(drift).toContainEqual(expect.objectContaining({ why: 'mode', planned: 'owner_edits', now: 'pass_through' }));
    expect(findings('quiet').filter((f) => f.subject_kind === 'plan').map((f) => f.subject_id)).toContain(`${plan}:bc`);
  });

  it('the gate’s rung refusals are counted (never the Square’s own limits) and reach detector 12', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [lead, w1, w2] = await agents(3);
    await applied(docOf({ template: 'fan_out', nodes: [agentNode('l', lead!.id), agentNode('w1', w1!.id), agentNode('w2', w2!.id)], edges: [edge('a1', 'l', 'w1', { checked_by: 'reviewer', autonomy: 4 }), edge('a2', 'l', 'w2', { checked_by: 'reviewer', autonomy: 4 })], ladders: [{ node: 'l' }] }));
    h.sq.submit({ sender: P(lead!.id), binding: 'mcp', intent: 'ask', to: [w1!.id], text: 'First' });
    for (const text of ['Second', 'Third']) expect(() => h.sq.submit({ sender: P(lead!.id), binding: 'mcp', intent: 'ask', to: [w2!.id], text })).toThrow(/trust ladder/);
    // The Square's own limit of 8 recipients a message is not the Hall's: not counted.
    expect(() => h.sq.submit({ sender: P(w1!.id), binding: 'mcp', intent: 'ask', to: Array.from({ length: 9 }, (_, i) => `nobody-${i}`), text: 'Too many' })).toThrow();
    expect(h.sq.db.prepare('SELECT agent_id, kind FROM hall_refusals').all()).toEqual([
      { agent_id: lead!.id, kind: 'rung' },
      { agent_id: lead!.id, kind: 'rung' },
    ]);
    expect(gather(h.sq).plans.rungRefusals).toEqual([{ node: lead!.id, n: 2 }]);
    runDetectors(h.sq, { force: true });
    expect(findings('fan_out').map((f) => [f.subject_kind, f.subject_id])).toContainEqual(['plan', lead!.id]);
  });

  it('H3’s rung offer waits on H2’s open act findings about the node', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [lead, w1] = await agents(2);
    await applied(docOf({ template: 'fan_out', nodes: [agentNode('l', lead!.id), agentNode('w1', w1!.id)], edges: [edge('a1', 'l', 'w1', { checked_by: 'reviewer', autonomy: 4 })], ladders: [{ node: 'l' }] }));
    const ins = h.sq.db.prepare("INSERT INTO hall_ladder_runs (id, agent_id, rung, ref, verified, source, at_ms) VALUES (?, ?, 1, ?, 1, 'owner', ?)");
    for (let i = 0; i < 5; i++) ins.run(`hlu_${i}`, lead!.id, `ref-${i}`, h.sq.now() + i);
    expect(ladderView(h.sq, lead!.id)?.offer).toEqual({ to: 2, open_limit: 3 });
    // An act finding about a line it is on: no offer until it is dealt with.
    h.sq.db.prepare("INSERT INTO hall_findings (id, key, detector, severity, subject_kind, subject_id, evidence, first_ms, last_ms, state, state_ms) VALUES ('hfd_1', 'ping_pong:x', 'ping_pong', 'act', 'pair', ?, '{}', 0, 0, 'open', 0)").run(`${lead!.id}~${w1!.id}`);
    const v = ladderView(h.sq, lead!.id)!;
    expect(v.offer).toBeNull();
    expect(v.waiting_for).toMatch(/1 finding that needs you first/);
    fresh();
    expect((await h.api('POST', `/api/v1/hall/ladders/${lead!.id}/raise`)).status).toBe(409);
    h.sq.db.prepare("UPDATE hall_findings SET state = 'dismissed'").run();
    expect(ladderView(h.sq, lead!.id)?.offer).toEqual({ to: 2, open_limit: 3 });
  });

  it('hall_contract carries the agent’s own anti-jobs and those for all agents, never another agent’s', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b] = await agents(2);
    const ins = h.sq.db.prepare('INSERT INTO hall_anti_jobs (id, agent_id, words, enforce, created_ms) VALUES (?, ?, ?, ?, ?)');
    ins.run('haj_1', a!.id, 'Never emails anyone outside the company', JSON.stringify({ kind: 'action', action: 'connection.send' }), 1);
    // Enforced where the agent really has the deny (QC-b1-3): as the anti-job's own apply would have left it.
    const rules = JSON.parse((h.sq.db.prepare('SELECT rules FROM principals WHERE id = ?').get(a!.id) as { rules: string }).rules) as unknown[];
    h.sq.db.prepare('UPDATE principals SET rules = ? WHERE id = ?').run(JSON.stringify([...rules, { effect: 'deny', action: 'connection.send', target: '*' }]), a!.id);
    ins.run('haj_2', null, 'Never deletes a file', null, 2);
    ins.run('haj_3', b!.id, 'Never books travel', null, 3);
    const mine = await h.tool(await h.mcp(a!.key), 'hall_contract');
    expect(mine.anti_jobs).toEqual([
      { says: 'Never emails anyone outside the company', enforced: true },
      { says: 'Never deletes a file', enforced: false },
    ]);
    expect(JSON.stringify(mine)).not.toMatch(/books travel/);
  });

  it('H3’s drift reads the map’s windows (H1): “the last 7 days” is the map’s 7 UTC days', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c] = await agents(3);
    const plan = await applied(docOf({ nodes: [agentNode('a', a!.id), agentNode('b', b!.id), agentNode('c', c!.id)], edges: [edge('ab', 'a', 'b'), edge('bc', 'b', 'c')] }));
    const doc = JSON.parse((h.sq.db.prepare('SELECT doc FROM hall_plan_versions WHERE plan_id = ?').get(plan) as { doc: string }).doc) as PlanDoc;
    const now = h.sq.now();
    // a → c, which the plan lacks: 7 UTC days ago (outside the map's 7 days) and 6 days ago (inside).
    edgeDay(utcDay(now - 7 * DAY), a!.id, c!.id, 'ask', 5);
    expect(planDrift(h.sq, plan, doc).filter((d) => d.kind === 'unplanned_edge')).toEqual([]);
    edgeDay(utcDay(now - 6 * DAY), a!.id, c!.id, 'ask', 2);
    expect(planDrift(h.sq, plan, doc).filter((d) => d.kind === 'unplanned_edge').map((d) => d.count)).toEqual([2]);
  });

  it('both lanes’ places, Today’s lines, export tables and migrations are there', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    for (const q of ['hall map', 'findings', 'plans']) expect(findPlaces(h.sq, q).places.map((p) => p.link).join(' '), q).toMatch(/\/hall\/(map|findings|plans)/);
    const today = (await h.api('GET', '/api/v1/today')).body as Record<string, unknown>;
    expect(today).toHaveProperty('hall_shape');
    expect(Object.keys(today)).toContain('hall_shape');
    // Migrations in order: H0 56, H1 57, H2 58, H3 59, H4 60, H5 61, H7 62 (integration 2).
    // (Versions after 70 belong to later builds: the site intake is 71.)
    const versions = (h.sq.db.prepare('SELECT version FROM schema_migrations WHERE version <= 70 ORDER BY version DESC LIMIT 15').all() as { version: number }[]).map((r) => r.version);
    expect(versions).toEqual([70, 69, 68, 67, 66, 65, 64, 63, 62, 61, 60, 59, 58, 57, 56]);
    for (const t of ['hall_layout', 'hall_findings', 'hall_plans', 'hall_refusals']) expect(h.sq.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t).toBeTruthy();
  });
});
