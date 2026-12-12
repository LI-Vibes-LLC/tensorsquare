import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { applyFindings } from '../src/hall/health/findings.js';
import { makeSuggestions } from '../src/hall/improve/suggestions.js';
import { benchAvailable, planChangerAvailable, registerBench, registerPlanChanger } from '../src/hall/improve/seams.js';
import { docWidens } from '../src/hall/joins.js';
import { proposeSuggestion } from '../src/hall/research/seam.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { harness, type Harness } from './helpers.js';

// TensorHall integration 4: the seams joined when H6 (Improve) met H3 (plans), H4/H5 (the bench) and H7
// (research), one test each: a suggestion that changes a plan goes through the plan's own apply and undo, with a fresh
// confirmation where it widens; "Try it on the bench first" starts a real comparison; an experiment's result becomes a
// suggestion card, screened and labelled; a plan's apply or undo creates no deny, so H2's deny ownership stays whole.

let h: Harness;
afterEach(async () => {
  registerPlanChanger(null);
  registerBench(null);
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const ownerNode = { id: 'you', who: { kind: 'owner' as const } };
const agentNode = (id: string, agent: string) => ({ id, who: { kind: 'agent' as const, agent_id: agent } });
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 2, minutes_cap: 60, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
const mode = (a: string, b: string) => (h.sq.db.prepare('SELECT mode FROM relationships WHERE from_id = ? AND to_id = ?').get(a, b) as { mode: string } | undefined)?.mode ?? null;
const act = (id: string, a: string) => h.api('POST', `/api/v1/hall/suggestions/${id}`, { act: a });
type Change = { target: { kind: string; what?: string; ref?: Record<string, string>; words?: { what: string; before: string; after: string } }; before: unknown; after: unknown };
const cards = () =>
  (h.sq.db.prepare("SELECT id, kind, source, tested, card, state FROM hall_suggestions WHERE state = 'new' ORDER BY created_ms").all() as { id: string; kind: string; source: string; tested: number; card: string; state: string }[]).map((r) => ({
    ...r,
    card: JSON.parse(r.card) as { changes: Change[]; instruction?: { link: string }; evidence: Record<string, unknown>; saw: string },
  }));
const activeDoc = (planId: string): PlanDoc => {
  const p = h.sq.db.prepare('SELECT active_version FROM hall_plans WHERE id = ?').get(planId) as { active_version: number };
  return JSON.parse((h.sq.db.prepare('SELECT doc FROM hall_plan_versions WHERE plan_id = ? AND version = ?').get(planId, p.active_version) as { doc: string }).doc) as PlanDoc;
};
const version = (planId: string) => (h.sq.db.prepare('SELECT active_version, latest_version FROM hall_plans WHERE id = ?').get(planId) as { active_version: number; latest_version: number });

async function plan(doc: PlanDoc): Promise<string> {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = made.body.id as string;
  const saved = await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: 1 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const pre = await h.api('GET', `/api/v1/hall/plans/${id}/preview`);
  const r = await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.body.version, digest: pre.body.digest });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return id;
}
function find(detector: string, subject_kind: string, subject_id: string, evidence: Record<string, unknown>) {
  applyFindings(h.sq.db, h.sq.now(), [{ detector: detector as never, severity: 'act', subject_kind: subject_kind as never, subject_id, evidence }]);
  makeSuggestions(h.sq);
}

describe('Integration 4, seam 1: plan suggestions go through the plan’s own apply and undo (registerPlanChanger ← H3)', () => {
  it('a pair a plan holds: the card changes the plan’s line; Apply asks again (it widens) and makes a new version; Undo puts it back', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    expect([planChangerAvailable(), benchAvailable()]).toEqual([true, true]);
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    const id = await plan(docOf({ nodes: [ownerNode, agentNode('w', a), agentNode('r', b)], edges: [edge('wr', 'w', 'r', { autonomy: 2 })] }));
    expect(mode(a, b)).toBe('hold');
    const v0 = version(id).active_version;
    find('bottleneck', 'edge', `${a}>${b}`, { from: a, to: b, items: 12, wait_share: 70, unchanged: 12 });
    const [s] = cards();
    // Not a change to the pair behind the plan's back: a change to the plan's line, in the plan's words.
    expect(s!.card.changes).toHaveLength(1);
    const c = s!.card.changes[0]!;
    expect(c.target).toMatchObject({ kind: 'plan', what: 'edge_contract', ref: { plan: id } });
    expect(c.target.words?.after).toMatch(/secrets removed/);
    expect((c.after as PlanDoc).edges[0]).toMatchObject({ autonomy: 3, checked_by: 'owner_after' });
    expect(docWidens(c.before as PlanDoc, c.after as PlanDoc)).toBe(true);
    // It widens: a stale sign-in is asked to confirm, and nothing changed.
    stale();
    const asked = await act(s!.id, 'apply');
    expect([asked.status, asked.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect([version(id).active_version, mode(a, b)]).toEqual([v0, 'hold']);
    fresh();
    expect((await act(s!.id, 'apply')).status).toBe(200);
    // Applied as the plan's next version (H3's apply: the Square's pair set from it in the same transaction).
    expect(version(id).active_version).toBeGreaterThan(v0);
    expect(activeDoc(id).edges[0]!.autonomy).toBe(3);
    expect(mode(a, b)).toBe('auto_redact');
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['hall.suggestion_applied', 'hall.plan_applied']));
    // Undo: through the plan's Undo, back to how it was.
    const undone = await act(s!.id, 'undo');
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(activeDoc(id).edges[0]!.autonomy).toBe(2);
    expect(mode(a, b)).toBe('hold');
  });

  it('a plan loop reviewed on its writer’s vendor gets a reviewer from another; a quiet plan line is taken out; a plan with unapplied changes is never written over', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    const c = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
    const id = await plan(docOf({ nodes: [ownerNode, agentNode('w', a), agentNode('r', b), agentNode('x', c)], edges: [edge('wr', 'w', 'r', { checked_by: 'reviewer', autonomy: 4 }), edge('wx', 'w', 'x')], loops: [loopOf()] }));
    find('same_vendor_review', 'plan', `${id}:l1`, { writer: a, reviewer: b });
    const [rev] = cards();
    expect(rev!.kind).toBe('add_reviewer');
    expect(rev!.card.changes[0]!.target).toMatchObject({ kind: 'plan', what: 'add_reviewer', ref: { plan: id } });
    expect(rev!.card.changes[0]!.target.words).toMatchObject({ before: 'ChatGPT', after: 'Claude' });
    fresh();
    expect((await act(rev!.id, 'apply')).status).toBe(200);
    const doc = activeDoc(id);
    expect(doc.loops[0]).toMatchObject({ reviewer: 'x', writer: 'w' });
    expect(doc.loops[0]!.members).toEqual(expect.arrayContaining(['w', 'x']));
    // A line of the plan nothing went along: taken out of the plan (a new version), and Undo puts it back.
    find('quiet', 'plan', `${id}:wx`, { from: a, to: c, days: 30 });
    const quiet = cards().find((s) => s.card.changes[0]?.target.what === 'edge_contract')!;
    expect(quiet.card.changes[0]!.target.words).toMatchObject({ before: 'In the plan', after: 'Taken out of the plan' });
    expect((await act(quiet.id, 'apply')).status).toBe(200);
    expect(activeDoc(id).edges.map((e) => e.id)).toEqual(['wr']);
    expect((await act(quiet.id, 'undo')).status).toBe(200);
    expect(activeDoc(id).edges.map((e) => e.id).sort()).toEqual(['wr', 'wx']);
    // The owner has saved changes not applied yet: a card never writes over them.
    find('quiet', 'plan', `${id}:wx`, { from: a, to: c, days: 31 });
    const again = cards().find((s) => s.card.changes[0]?.target.what === 'edge_contract')!;
    const rev2 = (h.sq.db.prepare('SELECT rev FROM hall_plans WHERE id = ?').get(id) as { rev: number }).rev;
    const draft = await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc: { ...activeDoc(id), notes: 'Work in progress' }, rev: rev2 });
    expect(draft.status, JSON.stringify(draft.body)).toBe(200);
    const refused = await act(again.id, 'apply');
    expect(refused.status).toBe(409);
    expect(refused.body.message).toMatch(/changes saved and not applied/);
    expect(version(id).latest_version).toBeGreaterThan(version(id).active_version);
  });
});

describe('Integration 4, seam 2: “Try it on the bench first” (registerBench ← H4/H5)', () => {
  it('a card that swaps an agent starts an A/B on the agent’s own ready tasks, within the test budget; with too few tasks it says what to add', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
    find('rework', 'work', 'wrk_1', { work: 'wrk_1', agent: a, sent_back: 3 });
    const [s] = cards();
    expect(s!.kind).toBe('swap_agent');
    const few = await act(s!.id, 'bench');
    expect(few.status).toBe(409);
    expect(few.body.message).toMatch(/Add at least 2 ready bench tasks for Codex/);
    const tasks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await h.api('POST', '/api/v1/hall/tasks', { title: `Task ${i}`, instruction: `Do job ${i}.`, entry_id: a, state: 'ready', checks: [{ kind: 'answered' }] });
      tasks.push((r.body.task as { id: string }).id);
    }
    const ok = await act(s!.id, 'bench');
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const cmp = h.sq.db.prepare('SELECT kind, a_spec, b_spec, task_ids, state FROM hall_comparisons').get() as { kind: string; a_spec: string; b_spec: string; task_ids: string; state: string };
    expect(cmp.kind).toBe('agent');
    expect(JSON.parse(cmp.a_spec)).toMatchObject({ entry_id: a });
    expect(JSON.parse(cmp.b_spec)).toMatchObject({ entry_id: b });
    expect((JSON.parse(cmp.task_ids) as string[]).sort()).toEqual([...tasks].sort());
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_runs WHERE state = 'queued'").get() as { n: number }).n).toBeGreaterThan(0);
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toContain('hall.suggestion_benched');
    // The card is still the owner's to apply or not: the bench only measures.
    expect(cards().map((x) => x.id)).toEqual([s!.id]);
  });
});

describe('Integration 4, seam 3: an experiment’s result becomes a suggestion card (proposeSuggestion → H6)', () => {
  it('screened, labelled untested unless tested, linked to its experiment; the draft stays; Never is respected; a newer result replaces an older card', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const exp = 'hex_01m7test0000000000000000000';
    const draft = (label: 'tested' | 'untested idea', after: string) => ({ source: 'experiment' as const, kind: 'prompt_fix' as const, subject: { kind: 'experiment' as const, id: exp }, title: 'Shorter answers', evidence: { experiment: exp, trials: [{ state: 'kept' }, { state: 'discarded' }], final: { comparison: 'hcm_1', tasks: 2, of: 2, passes_baseline: 1, passes_best: 2 }, holds: true }, before: 'Answer fully.', after, label });
    proposeSuggestion(h.sq, draft('untested idea', 'Answer in one line.'));
    const [s] = cards();
    expect(s).toMatchObject({ kind: 'prompt_fix', source: 'analyst', tested: 0 });
    expect(s!.card.saw).toMatch(/An untested idea/);
    expect(s!.card.instruction?.link).toBe(`/hall/experiments/${exp}`);
    // The result's evidence as the card holds it: flat, named numbers and short texts (the way the experiment writes it).
    expect(s!.card.evidence).toEqual({ experiment: exp, trials_count: 2, final_comparison: 'hcm_1', final_tasks: 2, final_of: 2, final_score_baseline: 1, final_score_best: 2, holds: 'true' });
    expect(s!.card.changes).toEqual([]);
    // The experiment's own record stays (its page reads it).
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_suggestion_drafts WHERE subject_id = ?').get(exp) as { n: number }).n).toBe(1);
    // A tested result replaces the older new card for the same experiment.
    proposeSuggestion(h.sq, draft('tested', 'Lead with the answer.'));
    const now = cards();
    expect(now).toHaveLength(1);
    expect(now[0]).toMatchObject({ tested: 1 });
    expect(now[0]!.card.saw).toMatch(/won on the visible tasks and held/);
    // Something shaped like a credential: no card (the draft is the experiment's record, kept).
    proposeSuggestion(h.sq, draft('tested', 'Use the key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'));
    expect(cards().map((x) => x.id)).toEqual([now[0]!.id]);
    // Never for this kind and experiment: no more cards for it.
    expect((await act(now[0]!.id, 'never')).status).toBe(200);
    proposeSuggestion(h.sq, draft('tested', 'Three lines at most.'));
    expect(cards()).toEqual([]);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_suggestion_drafts WHERE subject_id = ?').get(exp) as { n: number }).n).toBe(4);
  });
});

describe('Integration 4, seam 4: H2’s deny ownership covers what a plan’s apply and undo do', () => {
  it('a plan card’s apply and undo add or take back no deny, and leave the denies the Hall needs (hall_rule_needs) as they were', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    const id = await plan(docOf({ nodes: [ownerNode, agentNode('w', a), agentNode('r', b)], edges: [edge('wr', 'w', 'r', { autonomy: 2 })] }));
    // A deny the Hall needs: applied from a card, owned in hall_rule_needs.
    find('irreversible', 'agent', a, { agent: a, actions: ['message.share_outside'] });
    const deny = cards().find((s) => s.kind === 'deny_rule')!;
    fresh();
    expect((await act(deny.id, 'apply')).status).toBe(200);
    const needs = () => h.sq.db.prepare('SELECT needer, agent_id, rule FROM hall_rule_needs ORDER BY needer').all();
    const rules = (x: string) => JSON.stringify(P(x).rules);
    const before = { needs: needs(), a: rules(a), b: rules(b) };
    expect(before.needs).toHaveLength(1);
    // A plan card: applied and undone through the plan.
    find('bottleneck', 'edge', `${a}>${b}`, { from: a, to: b, items: 12, wait_share: 70, unchanged: 12 });
    const card = cards().find((s) => s.kind === 'autonomy')!;
    expect(card.card.changes[0]!.target).toMatchObject({ kind: 'plan', ref: { plan: id } });
    expect((await act(card.id, 'apply')).status).toBe(200);
    expect({ needs: needs(), a: rules(a), b: rules(b) }).toEqual(before);
    expect((await act(card.id, 'undo')).status).toBe(200);
    expect({ needs: needs(), a: rules(a), b: rules(b) }).toEqual(before);
    // And retiring the plan (H3's own path) leaves the Hall's deny too.
    expect((await h.api('POST', `/api/v1/hall/plans/${id}/retire`, {})).status).toBeLessThan(500);
    expect({ needs: needs(), a: rules(a) }).toEqual({ needs: before.needs, a: before.a });
  });
});
