import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { getPrincipal, type Principal } from '../src/principals.js';
import { analystOf } from '../src/hall/research/jobs.js';
import type { PlanDoc, PlanEdge } from '../src/hall/shape/plan.js';
import { harness, type Harness } from './helpers.js';

// TensorHall integration 2: lane C's H4/H5/H7 joined to H1/H2/H3. The send path's one Hall check now holds
// H3's plan caps and H4's bench containment together (H-14); every Hall send refusal is HALL_LIMIT and is counted; the
// analyst is the policy catalog's hall.analyst too. Stand-in agents only.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const here = path.dirname(fileURLToPath(import.meta.url));
const src = (f: string) => fs.readFileSync(path.join(here, '..', 'src', f), 'utf8');
const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const agentNode = (id: string, agent: string) => ({ id, who: { kind: 'agent' as const, agent_id: agent } });
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 4, checked_by: 'reviewer', expected_minutes: null, daily_cap: null, ...o });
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
/** A bench thread as H4's runs make one: the owner's question to the entry agent, the thread marked, its members. */
function benchThread(entry: string, members: string[], o: { open?: boolean; max_turns?: number; deadline_ms?: number } = {}): string {
  const q = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [entry], text: 'A bench task' });
  h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES (?, 'run', 'hrn_x', ?, ?, ?)").run(q.thread_id, o.open === false ? 0 : 1, o.max_turns ?? 15, o.deadline_ms ?? h.sq.now() + 20 * 60_000);
  for (const m of members) h.sq.db.prepare('INSERT INTO hall_bench_members (thread_id, principal_id) VALUES (?, ?)').run(q.thread_id, m);
  h.sq.inbox(P(entry), { claim: true });
  return q.thread_id;
}
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as { code: string }).code;
  }
  return 'none';
};

describe('Integration 2: one Hall check on the send path (H-14)', () => {
  it('Square.submit calls the Hall exactly once; the bench is that check’s first step', () => {
    const square = src('square.ts');
    expect(square.match(/hallGate\(/g)?.length).toBe(1);
    expect(square).not.toMatch(/benchSendCheck\(/);
    // The release paths keep H4's guard.
    expect(square.match(/benchReleaseGuard\(/g)?.length).toBe(1);
    const gate = src('hall/shape/gate.ts');
    expect(gate.match(/benchSendCheck\(/g)?.length).toBe(1);
    expect(gate.indexOf('benchSendCheck(')).toBeLessThan(gate.indexOf("getSetting(db, HALL_SETTING) === 'off'"));
  });

  it('bench refusals and holds survive in the one check, with the Hall’s one code, and are counted', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, outsider] = await agents(3);
    const t = benchThread(a!.id, [a!.id, b!.id], { max_turns: 2 });
    // A copy for someone outside the run is held as a bench copy, and can't be released.
    const out = h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', threadId: t, to: [b!.id, outsider!.id], text: 'Help me' });
    const by = Object.fromEntries(out.deliveries.map((d) => [d.recipient_id, d]));
    expect(by[outsider!.id]!.state).toBe('held');
    expect(by[outsider!.id]!.reason).toMatch(/TensorHall test run \(bench run\)/);
    expect(by[b!.id]!.state).not.toBe('held');
    // Turn 2 is the last; the third agent message is refused, HALL_LIMIT, and counted as a bench refusal.
    h.sq.inbox(P(b!.id), { claim: true });
    h.sq.submit({ sender: P(b!.id), binding: 'mcp', intent: 'reply', requestId: out.requests.find((r) => r.recipient_id === b!.id)!.id, text: 'Done' });
    expect(code(() => h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'reply', threadId: t, to: [b!.id], text: 'More' }))).toBe('HALL_LIMIT');
    // Not a member: refused.
    expect(code(() => h.sq.submit({ sender: P(outsider!.id), binding: 'mcp', intent: 'reply', threadId: t, to: [a!.id], text: 'Me too' }))).not.toBe('none');
    // The deadline: past it, refused.
    const late = benchThread(a!.id, [a!.id, b!.id], { deadline_ms: h.sq.now() - 1 });
    expect(code(() => h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', threadId: late, to: [b!.id], text: 'Late' }))).toBe('HALL_LIMIT');
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM hall_refusals WHERE kind = 'bench'").get() as { n: number }).n).toBeGreaterThanOrEqual(2);
    // Side containment: an agent in bench work writing elsewhere is held for the owner.
    const side = h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', to: [outsider!.id], text: 'Elsewhere' });
    expect(side.deliveries[0]!.state).toBe('held');
    expect(side.deliveries[0]!.reason).toMatch(/sent while this agent was in a TensorHall test run/);
  });

  it('with the Hall switched off the bench still contains (it only restricts); plan caps are not enforced', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c] = await agents(3);
    await applied(docOf({ nodes: [agentNode('a', a!.id), agentNode('c', c!.id)], edges: [edge('ac', 'a', 'c', { daily_cap: 1 })] }));
    const t = benchThread(b!.id, [b!.id]);
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    // Switching off fenced H4's open bench threads; containment holds whatever the switch says.
    expect(code(() => h.sq.submit({ sender: P(b!.id), binding: 'mcp', intent: 'reply', threadId: t, to: [h.sq.ownerId()], text: 'Still here' }))).toBe('HALL_LIMIT');
    // H3's cap (1 a day from a to c) isn't enforced while the Hall is off.
    h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', to: [c!.id], text: 'One' });
    h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', to: [c!.id], text: 'Two' });
  });

  it('plan caps, rungs and event loops survive beside the bench in the same check', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const [a, b, c] = await agents(3);
    await applied(
      docOf({
        nodes: [agentNode('a', a!.id), agentNode('b', b!.id), agentNode('c', c!.id)],
        edges: [edge('ab', 'a', 'b', { daily_cap: 1 }), edge('ac', 'a', 'c')],
        ladders: [{ node: 'a' }],
        loops: [{ id: 'l1', label: 'Draft and review', brief: '', members: ['b', 'c'], writer: 'b', reviewer: 'c', stop: 'reviewer_accepts', round_cap: 2, minutes_cap: 60, daily_cap: 6, wake: 'event', wake_at: null, step_down: true }],
      }),
    );
    const one = h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', to: [b!.id], text: 'One' });
    // The rung (1 open question) refuses a second question; the daily cap (1 a day to b) refuses a second message.
    expect(code(() => h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'ask', to: [c!.id], text: 'Two at once' }))).toBe('HALL_LIMIT');
    expect(code(() => h.sq.submit({ sender: P(a!.id), binding: 'mcp', intent: 'reply', threadId: one.thread_id, to: [b!.id], text: 'A second today' }))).toBe('HALL_LIMIT');
    // The event loop opens its run in the same check.
    const first = h.sq.submit({ sender: P(b!.id), binding: 'mcp', intent: 'ask', to: [c!.id], text: 'Draft' });
    expect(h.sq.db.prepare('SELECT started_by FROM hall_loop_runs WHERE thread_id = ?').get(first.thread_id)).toEqual({ started_by: 'event' });
    expect((h.sq.db.prepare("SELECT kind, COUNT(*) AS n FROM hall_refusals GROUP BY kind ORDER BY kind").all() as { kind: string; n: number }[]).map((r) => r.kind)).toEqual(['edge_cap', 'rung']);
  });

  it('the analyst is also the policy catalog’s hall.analyst: a rule denying it takes the tools away', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const an = await h.addAgent({ name: 'Analyst', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
    fresh();
    expect((await h.api('PUT', '/api/v1/hall/analyst', { agent_id: an.id })).status).toBeLessThan(300);
    expect(analystOf(h.sq)?.id).toBe(an.id);
    expect((await (await h.mcp(an.key)).listTools()).tools.map((t) => t.name)).toContain('hall_next_job');
    const rules = [...(P(an.id).rules as unknown[]), { effect: 'deny', action: 'hall.analyst', target: '*' }];
    expect((await h.api('PATCH', `/api/v1/agents/${an.id}`, { rules, rules_rev: await h.rulesRev(an.id) })).status).toBeLessThan(300);
    expect(analystOf(h.sq)).toBeNull();
    expect((await (await h.mcp(an.key)).listTools()).tools.map((t) => t.name)).not.toContain('hall_next_job');
  });
});
