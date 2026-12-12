import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSquareError } from '@tensorsquare/contracts';
import { getPrincipal, type Principal } from '../src/principals.js';
import { hallGate } from '../src/hall/shape/gate.js';
import { pick } from '../src/hall/shape/templates.js';
import { SHAPE_TABLES } from '../src/hall/shape/schema.js';
import type { PlanDoc, PlanEdge, PlanLoop } from '../src/hall/shape/plan.js';
import { asRestored, atRestore, harness, type Harness } from './helpers.js';

// TensorHall H3 (Shape): the picker (AC-H11), the slider's caps (AC-H12, AC-H13), apply and undo (AC-H14,
// AC-H15), loop contracts and the one check in the send path (AC-H16, AC-H17, AC-H18), the trust ladder (AC-H19) and the
// agents' read of their own contract (AC-H21); also the gate's silence (Hall off, no plan), pair caps, bench containment,
// event and scheduled runs, the time cap, step-down, H-1, history and export/restore. Stand-in agents only.

let h: Harness;
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
const later = async (ms: number) => {
  h.clock.advance(ms);
  await h.worker.maintain();
};

const agentNode = (id: string, agent: string) => ({ id, who: { kind: 'agent' as const, agent_id: agent } });
const ownerNode = { id: 'you', who: { kind: 'owner' as const } };
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'consult', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
const loopOf = (o: Partial<PlanLoop> = {}): PlanLoop => ({ id: 'l1', label: 'Draft and review', brief: '', members: ['w', 'r'], writer: 'w', reviewer: 'r', stop: 'reviewer_accepts', round_cap: 1, minutes_cap: 60, daily_cap: 6, wake: 'run_now', wake_at: null, step_down: true, ...o });
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });

async function pair(vendorB = 'openai') {
  const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
  const b = await h.addAgent({ name: 'ChatGPT', vendor: vendorB, reachability: ['pull'] });
  return { a, b };
}

/** A new plan holding this document (a draft from a template, then saved over). */
async function create(doc: PlanDoc): Promise<{ id: string; version: number; rev: number }> {
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = made.body.id as string;
  const saved = await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: 1 });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return { id, version: saved.body.version as number, rev: saved.body.rev as number };
}

async function apply(id: string) {
  const pre = await h.api('GET', `/api/v1/hall/plans/${id}/preview`);
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  const r = await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.body.version, digest: pre.body.digest });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { preview: pre.body as { changes: { subject: string; before: string; after: string; widens: boolean }[]; widens: boolean }, applied: r.body };
}

const mode = (a: string, b: string) => (h.sq.db.prepare('SELECT mode FROM relationships WHERE from_id = ? AND to_id = ?').get(a, b) as { mode: string } | undefined)?.mode ?? null;
const thrown = (fn: () => unknown): { code: string; message: string } => {
  try {
    fn();
  } catch (e) {
    if (isSquareError(e)) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error('did not throw');
};

describe('AC-H11: the picker recommends the simplest template that fits', () => {
  it('each combination of the three answers', async () => {
    expect(pick({ agents: 1, check: false, repeats: false }).recommend).toBe('chain');
    expect(pick({ agents: 1, check: true, repeats: false }).recommend).toBe('chain');
    expect(pick({ agents: 2, check: false, repeats: false }).recommend).toBe('chain');
    expect(pick({ agents: 2, check: true, repeats: false }).recommend).toBe('writer_reviewer');
    expect(pick({ agents: 3, check: true, repeats: false }).recommend).toBe('writer_reviewer');
    expect(pick({ agents: 2, check: true, repeats: true }).recommend).toBe('loop');
    expect(pick({ agents: 3, check: false, repeats: true }).recommend).toBe('loop');
    expect(pick({ agents: 3, check: false, repeats: false }).recommend).toBe('chain');
    // One sentence on why and one on what is given up; the more complex ones are "when you outgrow this", simplest first.
    const p = pick({ agents: 2, check: true, repeats: false });
    expect(p.why.length).toBeGreaterThan(20);
    expect(p.gives_up.length).toBeGreaterThan(20);
    expect(p.outgrow.map((o) => o.id)).toEqual(['loop', 'router', 'fan_out', 'orchestrator', 'council']);
    expect(pick({ agents: 1, check: false, repeats: false }).outgrow[0]!.id).toBe('writer_reviewer');
    // Over the owner API too.
    h = await harness({ env: { TS_HALL: 'on' } });
    expect((await h.api('GET', '/api/v1/hall/plans/pick?agents=2&check=yes&repeats=no')).body).toMatchObject({ recommend: 'writer_reviewer' });
    expect((await h.api('GET', '/api/v1/hall/plans/pick?agents=9')).status).toBe(400);
  });

  it('every template drafts a valid plan that never starts looser than the pairs are now', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair('anthropic');
    for (const t of ['chain', 'router', 'fan_out', 'orchestrator', 'writer_reviewer', 'council', 'loop']) {
      const r = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: t, agents: [a.id, b.id] });
      expect(r.status, t).toBe(200);
      const d = (await h.api('GET', `/api/v1/hall/plans/${r.body.id}`)).body as { doc: PlanDoc; plan: { state: string } };
      expect(d.plan.state).toBe('draft');
      expect(d.doc.template).toBe(t);
      // Across vendors the Square holds: no edge between the two starts above "I approve it".
      for (const e of d.doc.edges) if (e.from !== 'you' && e.to !== 'you') expect(e.autonomy, `${t} ${e.id}`).toBeLessThanOrEqual(2);
    }
    // A draft from the map: none without traffic.
    expect((await h.api('POST', '/api/v1/hall/plans', { from: 'map' })).status).toBe(409);
  });
});

describe('AC-H12, AC-H13, AC-H16: the plan’s own rules', () => {
  it('the slider can’t pass the cap set by “checked by”, nor stop 2 with a guest or a Road; raising needs a fresh confirmation, lowering doesn’t; a reviewer must not be the writer', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    const g = await h.addAgent({ name: 'Visitor', vendor: 'acme', reachability: ['pull'] });
    h.sq.db.prepare("UPDATE principals SET kind = 'guest' WHERE id = ?").run(g.id);
    const nodes = [ownerNode, agentNode('a', a.id), agentNode('b', b.id), agentNode('g', g.id)];
    // Both of one vendor: pass-through now. A plan at stop 2, checked by nobody.
    const base = docOf({ nodes, edges: [edge('ab', 'a', 'b', { autonomy: 2, checked_by: 'nobody' })] });
    const { id } = await create(base);
    // Each save names the revision it began from (QC-h3-10): this helper follows the plan's revision as saves land.
    let rev = 2;
    const save = async (d: PlanDoc, _v: number) => {
      const r = await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc: d, rev });
      if (r.status === 200) rev = r.body.rev as number;
      return r;
    };
    const withEdge = (o: Partial<PlanEdge>, extra: PlanEdge[] = []) => ({ ...base, edges: [edge('ab', 'a', 'b', o), ...extra] });
    for (const [checked_by, max] of [['nobody', 2], ['owner_after', 3], ['reviewer', 4], ['check', 4]] as const) {
      const over = await save(withEdge({ checked_by, autonomy: max + 1 > 4 ? 4 : max + 1 }), 1);
      if (max < 4) {
        expect([checked_by, over.status]).toEqual([checked_by, 400]);
        expect(over.body.message).toMatch(/can go no further than/);
      } else expect([checked_by, over.status]).toEqual([checked_by, 200]);
    }
    // A guest: stop 2 at most, whoever checks.
    const guest = await save(withEdge({ checked_by: 'reviewer', autonomy: 2 }, [edge('bg', 'b', 'g', { checked_by: 'reviewer', autonomy: 3 })]), 1);
    expect([guest.status, guest.body.message]).toEqual([400, expect.stringMatching(/involves a guest or another Square/)]);
    expect((await save(withEdge({ checked_by: 'reviewer', autonomy: 2 }, [edge('bg', 'b', 'g', { checked_by: 'reviewer', autonomy: 2 })]), 1)).status).toBe(200);

    // AC-H13: raising a slider (2 → 3) with no recent proof of who is signed in is refused; lowering isn't.
    await save(withEdge({ checked_by: 'reviewer', autonomy: 2 }), 1);
    stale();
    const raised = await save(withEdge({ checked_by: 'reviewer', autonomy: 3 }), 1);
    expect([raised.status, raised.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect((await save(withEdge({ checked_by: 'reviewer', autonomy: 1 }), 1)).status).toBe(200);
    fresh();
    expect((await save(withEdge({ checked_by: 'reviewer', autonomy: 3 }), 1)).status).toBe(200);

    // AC-H16: a loop whose reviewer is its writer can't be saved; a same-vendor reviewer is allowed with a warning.
    const loopDoc = (o: Partial<PlanLoop>) => ({ ...base, nodes: [ownerNode, agentNode('w', a.id), agentNode('r', b.id)], edges: [], loops: [loopOf(o)] });
    const self = await save(loopDoc({ reviewer: 'w', members: ['w', 'r'] }), 1);
    expect([self.status, self.body.message]).toEqual([400, expect.stringMatching(/reviewer must be a different agent/)]);
    const ok = await save(loopDoc({}), 1);
    expect(ok.status).toBe(200);
    expect((ok.body.warnings as string[]).join(' ')).toMatch(/both run on openai/);
    // Caps are bounded: a round cap over 20 is refused.
    expect((await save(loopDoc({ round_cap: 21 }), 1)).status).toBe(400);
    // Credentials are never stored in a plan (H-5).
    expect((await save({ ...loopDoc({}), notes: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, 1)).status).toBe(400);
  });
});

describe('AC-H14, AC-H15: apply and undo', () => {
  it('apply changes exactly the settings in its preview, in one transaction; undo restores and leaves alone what changed since', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair('anthropic');
    const c = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    // Across vendors: held by default. The plan lets a → b through with secrets removed (checked by the owner afterwards),
    // a → c is edited first, b → c capped at 5 a day, and a has a trust ladder.
    const doc = docOf({
      nodes: [ownerNode, agentNode('a', a.id), agentNode('b', b.id), agentNode('c', c.id)],
      edges: [edge('ab', 'a', 'b', { kind: 'transfer', checked_by: 'owner_after', autonomy: 3 }), edge('ac', 'a', 'c', { kind: 'transfer', autonomy: 1 }), edge('bc', 'b', 'c', { kind: 'transfer', daily_cap: 5 })],
      ladders: [{ node: 'a' }],
    });
    fresh();
    const { id } = await create(doc);
    const pre = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string; widens: boolean; changes: { kind: string; subject: string; widens: boolean }[] };
    // b → c stays at the default (held): nothing to set there; a → b, a → c, the cap and the ladder are.
    expect(pre.changes.map((x) => x.kind).sort()).toEqual(['edge_cap', 'ladder', 'pair_mode', 'pair_mode']);
    expect(pre.widens).toBe(true);
    // Something changed between the preview and the apply: refused, nothing written.
    h.sq.setRelationship(owner(), a.id, c.id, 'hold');
    const conflict = await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre.version, digest: pre.digest });
    expect([conflict.status, conflict.body.error]).toEqual([409, 'CONFLICT']);
    expect(mode(a.id, b.id)).toBeNull();
    h.sq.setRelationship(owner(), a.id, c.id, null);
    // Widening with no recent proof: refused.
    stale();
    const pre2 = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string };
    expect((await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre2.version, digest: pre2.digest })).body.error).toBe('CONFIRM_REQUIRED');
    fresh();
    // A failure part-way through: nothing of it is in force (one transaction).
    h.sq.db.exec("CREATE TEMP TRIGGER fail_ladder BEFORE INSERT ON hall_ladders BEGIN SELECT RAISE(ABORT, 'simulated'); END;");
    expect((await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre2.version, digest: pre2.digest })).status).toBe(500);
    expect([mode(a.id, b.id), mode(a.id, c.id)]).toEqual([null, null]);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_edge_caps').get()).toEqual({ n: 0 });
    expect((h.sq.db.prepare('SELECT state FROM hall_plans WHERE id = ?').get(id) as { state: string }).state).toBe('draft');
    h.sq.db.exec('DROP TRIGGER temp.fail_ladder;');
    // Applied: exactly the preview.
    await h.api('POST', `/api/v1/hall/plans/${id}/apply`, { version: pre2.version, digest: pre2.digest });
    expect([mode(a.id, b.id), mode(a.id, c.id), mode(b.id, c.id), mode(b.id, a.id)]).toEqual(['auto_redact', 'owner_edits', null, null]);
    expect(h.sq.db.prepare('SELECT from_id, to_id, daily_cap FROM hall_edge_caps').all()).toEqual([{ from_id: b.id, to_id: c.id, daily_cap: 5 }]);
    expect(h.sq.db.prepare('SELECT agent_id, rung FROM hall_ladders').all()).toEqual([{ agent_id: a.id, rung: 1 }]);
    // Its agents were told.
    expect((h.sq.db.prepare("SELECT COUNT(DISTINCT principal_id) AS n FROM notices WHERE kind = 'hall.contract_changed'").get() as { n: number }).n).toBe(3);

    // Changed elsewhere since: a → c set back to held by the owner on the Square's own screen.
    h.sq.setRelationship(owner(), a.id, c.id, 'hold');
    const undo = await h.api('POST', `/api/v1/hall/plans/${id}/undo`);
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect((undo.body.left as { subject: string }[]).map((x: { subject: string }) => x.subject)).toEqual([expect.stringMatching(/Codex → Grok/)]);
    expect([mode(a.id, b.id), mode(a.id, c.id)]).toEqual([null, 'hold']);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_edge_caps').get()).toEqual({ n: 0 });
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_ladders').get()).toEqual({ n: 0 });
    expect((h.sq.db.prepare('SELECT state FROM hall_plans WHERE id = ?').get(id) as { state: string }).state).toBe('draft');
    // Every owner action is in history (H-12).
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    for (const t of ['hall.plan_saved', 'hall.plan_applied', 'hall.plan_undone']) expect(types, t).toContain(t);
  });

  it('one active plan per pair; retire keeps the pair modes and stops the caps', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair('anthropic');
    fresh();
    const doc = docOf({ nodes: [agentNode('a', a.id), agentNode('b', b.id)], edges: [edge('ab', 'a', 'b', { autonomy: 1, daily_cap: 3 })] });
    const one = await create(doc);
    await apply(one.id);
    const two = await create({ ...doc, name: 'Second' });
    const clash = await h.api('GET', `/api/v1/hall/plans/${two.id}/preview`);
    expect([clash.status, clash.body.message]).toEqual([409, expect.stringMatching(/already in the active plan “Test plan”/)]);
    // Retire: needs a fresh confirmation (caps go); the mode stays as it is.
    stale();
    expect((await h.api('POST', `/api/v1/hall/plans/${one.id}/retire`)).body.error).toBe('CONFIRM_REQUIRED');
    fresh();
    expect((await h.api('POST', `/api/v1/hall/plans/${one.id}/retire`)).status).toBe(200);
    expect(mode(a.id, b.id)).toBe('owner_edits');
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_edge_caps').get()).toEqual({ n: 0 });
    // Now the second may take the pair.
    expect((await h.api('GET', `/api/v1/hall/plans/${two.id}/preview`)).status).toBe(200);
    // A retired plan can't be applied or changed; a draft never applied can be deleted, an applied one can't.
    expect((await h.api('PUT', `/api/v1/hall/plans/${one.id}`, { doc, rev: 2 })).status).toBe(409);
    expect((await h.api('DELETE', `/api/v1/hall/plans/${one.id}`)).status).toBe(409);
    expect((await h.api('DELETE', `/api/v1/hall/plans/${two.id}`)).status).toBe(200);
  });
});

/** A writer-reviewer loop in force between a and b (of one vendor, nothing held), with its id. */
async function loopPlan(o: Partial<PlanLoop> = {}) {
  const { a, b } = await pair();
  fresh();
  const doc = docOf({ nodes: [ownerNode, agentNode('w', a.id), agentNode('r', b.id)], edges: [edge('wr', 'w', 'r', { checked_by: 'reviewer', autonomy: 4 })], loops: [loopOf(o)] });
  const plan = await create(doc);
  await apply(plan.id);
  return { a, b, plan: plan.id, loop: `${plan.id}:l1` };
}

/** The writer has read the owner's opening message (so it takes part in the run's conversation). */
function writerReads(a: string) {
  h.sq.inbox(P(a), { claim: true });
}

describe('AC-H17, AC-H18: a loop run stops at its round cap', () => {
  it('the next agent message is refused in plain words, the owner’s still goes through, and Today says so', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b, plan, loop } = await loopPlan({ round_cap: 1 });
    const run = await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/run`, { text: 'Write the release notes.' });
    expect(run.status, JSON.stringify(run.body)).toBe(200);
    const thread = run.body.thread_id as string;
    expect(h.sq.db.prepare('SELECT turns_allowed, turns_used FROM hall_thread_caps WHERE thread_id = ?').get(thread)).toEqual({ turns_allowed: 2, turns_used: 0 });
    writerReads(a.id);
    // Turn 1: the writer asks the reviewer. Turn 2: the reviewer answers (the cap is reached with it).
    const q = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: thread, to: [b.id], text: 'Draft attached: please review.' });
    h.sq.inbox(P(b.id), { claim: true });
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'reply', requestId: q.requests[0]!.id, text: 'Two fixes needed.' });
    expect(h.sq.db.prepare('SELECT turns_used, reached_ms IS NOT NULL AS reached FROM hall_thread_caps WHERE thread_id = ?').get(thread)).toEqual({ turns_used: 2, reached: 1 });
    // The next agent message: refused, in plain words, and nothing of it written.
    const before = (h.sq.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
    const refused = thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'reply', threadId: thread, to: [b.id], text: 'Fixed both.' }));
    expect(refused.code).toBe('HALL_LIMIT');
    expect(refused.message).toMatch(/has used all 2 of its turns, so it stops here/);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n).toBe(before);
    // Over MCP, the same words (the agent's own interface).
    const c = await h.mcp(a.key);
    const viaTool = await h.tool(c, 'square_reply', { thread_id: thread, text: 'Fixed both, again.' });
    expect(viaTool.error).toBe('HALL_LIMIT');
    // Not counted as one of the Square's own stops.
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_stops').get()).toEqual({ n: 0 });
    // The owner's own message still goes through.
    const mine = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'reply', threadId: thread, to: [a.id], text: 'Thanks, I’ll take it from here.' });
    expect(mine.deliveries[0]!.state).not.toBe('held');
    // Today tells the owner, at once and after the worker has ended the run.
    const today = (await h.api('GET', '/api/v1/today')).body.hall_shape as { title: string; href: string }[];
    expect(today.map((t) => t.title)).toEqual(['The loop “Draft and review” stopped at its round cap']);
    expect(today[0]!.href).toBe(`/hall/plans/${plan}?show=loops&run=${(h.sq.db.prepare('SELECT id FROM hall_loop_runs').get() as { id: string }).id}`);
    await h.worker.hallShape();
    expect(h.sq.db.prepare('SELECT end_reason, verdict FROM hall_loop_runs').get()).toEqual({ end_reason: 'round_cap', verdict: 'failed' });
    expect(((await h.api('GET', '/api/v1/today')).body.hall_shape as unknown[]).length).toBe(1);
    // "Got it" takes it off Today.
    expect((await h.api('POST', `/api/v1/hall/plans/${plan}/noted`)).status).toBe(200);
    expect((await h.api('GET', '/api/v1/today')).body.hall_shape).toEqual([]);
  });

  it('AC-H18: two sends racing at the cap admit one', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b, loop } = await loopPlan({ round_cap: 1 });
    const run = await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/run`, {});
    const thread = run.body.thread_id as string;
    writerReads(a.id);
    // One turn left: a (turn 1) asks, then two of b's sends race for the last turn. The worker's connection (another
    // process's, as far as SQLite knows) tries while the server's send is inside its transaction: it can't get in.
    h.sq.db.prepare('UPDATE hall_thread_caps SET turns_used = 1 WHERE thread_id = ?').run(thread);
    const other = new Database(h.sq.db.name);
    other.pragma('busy_timeout = 50');
    closers.push(async () => void other.close());
    const gate = { senderId: a.id, human: false, threadId: thread, newThread: false, kind: 'post' as const, recipients: [{ id: b.id, human: false }], now: h.sq.now() };
    let raced: unknown = null;
    const first = h.sq.submit({
      sender: P(a.id),
      binding: 'mcp',
      intent: 'ask',
      threadId: thread,
      to: [b.id],
      text: 'Last turn, first.',
      guard: () => {
        try {
          other.transaction(() => hallGate({ config: h.sq.config, db: other }, gate)).immediate();
        } catch (e) {
          raced = e;
        }
        return true;
      },
    });
    expect(first.message_id).toBeTruthy();
    expect(String((raced as { code?: string })?.code)).toMatch(/SQLITE_BUSY/);
    // Once the first has committed, the other finds the cap reached.
    const second = thrown(() => other.transaction(() => hallGate({ config: h.sq.config, db: other }, gate)).immediate());
    expect(second.code).toBe('HALL_LIMIT');
    expect(h.sq.db.prepare('SELECT turns_used FROM hall_thread_caps WHERE thread_id = ?').get(thread)).toEqual({ turns_used: 2 });
  });

  it('the time cap, the reviewer’s acceptance, the run log, and the loop’s step-down', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b, loop } = await loopPlan({ round_cap: 5, minutes_cap: 30 });
    const runOnce = async () => {
      const r = await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/run`, {});
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      writerReads(a.id);
      return r.body.thread_id as string;
    };
    // One run at a time.
    const t1 = await runOnce();
    expect((await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/run`, {})).status).toBe(409);
    // Accepted by its reviewer: only the reviewer can; the writer can't, nor an agent outside.
    const ca = await h.mcp(a.key);
    const cb = await h.mcp(b.key);
    expect((await h.tool(ca, 'hall_loop_accept', { thread_id: t1 })).error).toBe('NOT_FOUND');
    expect((await h.tool(cb, 'hall_loop_status', { thread_id: t1 })).turns_left).toBe(10);
    expect((await h.tool(cb, 'hall_loop_accept', { thread_id: t1 })).ended).toBe(true);
    expect(thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t1, to: [b.id], text: 'More?' })).message).toMatch(/the run has ended/);
    // The time cap: after 30 minutes the next agent message is refused, and the worker ends the run.
    const t2 = await runOnce();
    await later(31 * 60_000);
    expect(thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t2, to: [b.id], text: 'Late.' })).message).toMatch(/time is up/);
    await h.worker.hallShape();
    // A third run fails too (the owner marks it so): 2 failures in the last 5, so the loop pauses itself.
    const t3 = await runOnce();
    const run3 = (h.sq.db.prepare('SELECT id FROM hall_loop_runs WHERE thread_id = ?').get(t3) as { id: string }).id;
    expect((await h.api('POST', `/api/v1/hall/loop-runs/${run3}/end`, { how: 'stop' })).status).toBe(200);
    expect((await h.api('POST', `/api/v1/hall/loop-runs/${run3}/verdict`, { verdict: 'failed' })).status).toBe(200);
    const log = h.sq.db.prepare('SELECT end_reason, verdict FROM hall_loop_runs ORDER BY started_ms').all();
    expect(log).toEqual([
      { end_reason: 'accepted', verdict: 'good' },
      { end_reason: 'time_cap', verdict: 'failed' },
      { end_reason: 'owner_stopped', verdict: 'failed' },
    ]);
    expect((h.sq.db.prepare('SELECT state FROM hall_plan_loops WHERE id = ?').get(loop) as { state: string }).state).toBe('paused');
    expect(((await h.api('GET', '/api/v1/today')).body.hall_shape as { title: string }[]).map((t) => t.title)).toContain('The loop “Draft and review” paused itself');
    expect((await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/run`, {})).status).toBe(409);
    // Only the owner resumes it, with a fresh confirmation.
    stale();
    expect((await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/state`, { state: 'active' })).body.error).toBe('CONFIRM_REQUIRED');
    fresh();
    expect((await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(loop)}/state`, { state: 'active' })).status).toBe(200);
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    for (const t of ['hall.loop_run_started', 'hall.loop_run_ended', 'hall.loop_paused', 'hall.loop_resumed', 'hall.loop_run_judged']) expect(types, t).toContain(t);
  });

  it('a loop woken by an event opens with the writer’s new conversation; one woken on a schedule is opened by the Hall', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b, loop } = await loopPlan({ wake: 'event', daily_cap: 1, round_cap: 2 });
    const first = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Here is today’s draft.' });
    expect(h.sq.db.prepare('SELECT started_by FROM hall_loop_runs WHERE thread_id = ?').get(first.thread_id)).toEqual({ started_by: 'event' });
    expect(h.sq.db.prepare('SELECT turns_used, turns_allowed FROM hall_thread_caps WHERE thread_id = ?').get(first.thread_id)).toEqual({ turns_used: 1, turns_allowed: 4 });
    // While that run is going, another new conversation is refused; after it ends, the day's cap (1) refuses it.
    expect(thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Another draft.' })).message).toMatch(/already has a run going/);
    const run = (h.sq.db.prepare('SELECT id FROM hall_loop_runs').get() as { id: string }).id;
    await h.api('POST', `/api/v1/hall/loop-runs/${run}/end`, { how: 'done' });
    expect(thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'A third draft.' })).message).toMatch(/run 1 times today, its cap/);
    void loop;
  });

  it('scheduled: the worker opens the run at its time, as the owner’s message to the writer', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const at = new Date(h.sq.now() + 2 * 3_600_000).toISOString().slice(11, 16);
    const { a, loop } = await loopPlan({ wake: 'schedule', wake_at: at, brief: 'Morning review of open pull requests.' });
    await h.worker.hallShape();
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_loop_runs').get()).toEqual({ n: 0 });
    await later(2 * 3_600_000 + 60_000);
    await h.worker.hallShape();
    const r = h.sq.db.prepare('SELECT thread_id, started_by FROM hall_loop_runs WHERE loop_id = ?').get(loop) as { thread_id: string; started_by: string };
    expect(r.started_by).toBe('schedule');
    const m = h.sq.db.prepare('SELECT sender_id FROM messages WHERE thread_id = ?').get(r.thread_id) as { sender_id: string };
    expect(m.sender_id).toBe(h.sq.ownerId());
    expect((h.sq.db.prepare('SELECT recipient_id FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = ?').get(r.thread_id) as { recipient_id: string }).recipient_id).toBe(a.id);
    // A paused Square runs no Hall work (H-9).
    h.sq.setPaused(owner(), true);
    h.clock.advance(86_400_000);
    await h.worker.hallShape();
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_loop_runs').get()).toEqual({ n: 1 });
  });
});

describe('The one check in the send path (H-14): pair caps, bench containment, and silence', () => {
  it('a pair’s daily cap refuses the next agent message, never the owner’s, and opens again the next day', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    fresh();
    const plan = await create(docOf({ nodes: [ownerNode, agentNode('a', a.id), agentNode('b', b.id)], edges: [edge('ab', 'a', 'b', { checked_by: 'reviewer', autonomy: 4, daily_cap: 2 })] }));
    await apply(plan.id);
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'One' });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Two' });
    const r = thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Three' }));
    expect([r.code, r.message]).toEqual(['HALL_LIMIT', expect.stringMatching(/reached the owner’s cap of 2 a day/)]);
    // The other way isn't capped; the owner never is.
    h.sq.submit({ sender: P(b.id), binding: 'mcp', intent: 'ask', to: [a.id], text: 'Back' });
    h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [b.id], text: 'From me' });
    await later(86_400_000);
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Next day' });
  });

  it('in a bench run, a message to someone outside its members is held as “bench run”', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    const c = await h.addAgent({ name: 'Gemini', vendor: 'openai', reachability: ['pull'] });
    const t = h.sq.submit({ sender: owner(), binding: 'owner_ui', intent: 'ask', to: [a.id], text: 'Bench task' });
    h.sq.db.prepare("INSERT INTO hall_thread_caps (thread_id, kind, ref_id, turns_allowed, turns_used, deadline_ms, members) VALUES (?, 'bench', 'run-1', 15, 0, ?, ?)").run(t.thread_id, h.sq.now() + 20 * 60_000, JSON.stringify([a.id, b.id]));
    h.sq.inbox(P(a.id), { claim: true });
    const out = h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', threadId: t.thread_id, to: [b.id, c.id], text: 'Help me with this' });
    const byId = Object.fromEntries(out.deliveries.map((d) => [d.recipient_id, d]));
    expect(byId[b.id]!.state).toBe('queued');
    expect(byId[c.id]!.state).toBe('held');
    expect(byId[c.id]!.reason).toMatch(/bench run/);
  });

  it('with the Hall off, or no plan, the check says nothing', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    fresh();
    const plan = await create(docOf({ nodes: [agentNode('a', a.id), agentNode('b', b.id)], edges: [edge('ab', 'a', 'b', { checked_by: 'reviewer', autonomy: 4, daily_cap: 1 })], ladders: [{ node: 'a' }] }));
    await apply(plan.id);
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'One' });
    expect(thrown(() => h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Two' })).code).toBe('HALL_LIMIT');
    expect((await h.api('PUT', '/api/v1/settings/hall', { on: false })).status).toBe(200);
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Two, Hall off' });
    h.sq.submit({ sender: P(a.id), binding: 'mcp', intent: 'ask', to: [b.id], text: 'Three, Hall off' });
    // No tool while off, and the agent's doctor says nothing of it.
    const c = await h.mcp(a.key);
    expect((await c.listTools()).tools.filter((t) => /^hall_/.test(t.name))).toEqual([]);
    expect((await h.tool(c, 'square_doctor')).hall).toBeUndefined();
  });
});

describe('AC-H19: the trust ladder', () => {
  it('a rung is offered after 5 verified runs, never raised without the owner, and steps down after 2 failures in 5', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const lead = await h.addAgent({ name: 'Lead', vendor: 'openai', reachability: ['pull'] });
    const w1 = await h.addAgent({ name: 'Worker one', vendor: 'openai', reachability: ['pull'] });
    const w2 = await h.addAgent({ name: 'Worker two', vendor: 'openai', reachability: ['pull'] });
    fresh();
    const plan = await create(
      docOf({ template: 'fan_out', nodes: [agentNode('l', lead.id), agentNode('w1', w1.id), agentNode('w2', w2.id)], edges: [edge('a1', 'l', 'w1', { checked_by: 'reviewer', autonomy: 4 }), edge('a2', 'l', 'w2', { checked_by: 'reviewer', autonomy: 4 })], ladders: [{ node: 'l' }] }),
    );
    await apply(plan.id);
    // Rung 1: one question open at a time (across messages).
    const ask = (to: string[], text: string) => h.sq.submit({ sender: P(lead.id), binding: 'mcp', intent: 'ask', to, text });
    const answer = (out: ReturnType<typeof ask>) => {
      for (const r of out.requests) {
        h.sq.inbox(P(r.recipient_id), { claim: true });
        h.sq.submit({ sender: P(r.recipient_id), binding: 'mcp', intent: 'reply', requestId: r.id, text: `Answer ${r.id.slice(-4)}` });
      }
    };
    const q1 = ask([w1.id], 'Question 1');
    const refused = thrown(() => ask([w2.id], 'Question 2 at once'));
    expect([refused.code, refused.message]).toEqual(['HALL_LIMIT', expect.stringMatching(/one question open at a time/)]);
    expect(thrown(() => answer(ask([w1.id, w2.id], 'Both')))).toMatchObject({ code: 'HALL_LIMIT' });
    answer(q1);
    const threads = [q1.thread_id];
    for (let i = 2; i <= 5; i++) {
      const q = ask([w1.id], `Question ${i}`);
      answer(q);
      threads.push(q.thread_id);
    }
    const detail = async () => ((await h.api('GET', `/api/v1/hall/plans/${plan.id}`)).body.ladders as { rung: number; offer: unknown; in_a_row: number; threads: unknown[] }[])[0]!;
    expect((await detail()).threads.length).toBe(5);
    for (const [i, t] of threads.entries()) {
      expect((await h.api('POST', `/api/v1/hall/ladders/${lead.id}/marks`, { thread_id: t, verified: true })).status).toBe(200);
      if (i < 4) expect((await detail()).offer).toBeNull();
    }
    // Offered, not raised.
    expect(await detail()).toMatchObject({ rung: 1, in_a_row: 5, offer: { to: 2, open_limit: 3 } });
    expect(((await h.api('GET', '/api/v1/today')).body.hall_shape as { title: string }[]).map((t) => t.title)).toContain('Lead can move up to rung 2');
    // Only by the owner, with a fresh confirmation; an agent can't (no route, no tool).
    stale();
    expect((await h.api('POST', `/api/v1/hall/ladders/${lead.id}/raise`)).body.error).toBe('CONFIRM_REQUIRED');
    expect((await fetch(`${h.base}/api/v1/hall/ladders/${lead.id}/raise`, { method: 'POST', headers: { cookie: h.cookie, authorization: `Bearer ${lead.key}`, 'content-type': 'application/json' }, body: '{}' })).status).toBe(403);
    fresh();
    expect((await h.api('POST', `/api/v1/hall/ladders/${lead.id}/raise`)).body).toEqual({ rung: 2 });
    // Rung 2: three open at once.
    const both = ask([w1.id, w2.id], 'Both now');
    // Two failures in the last 5 at this rung: one rung down, and Today says so.
    answer(both);
    const more = ask([w1.id], 'Another');
    answer(more);
    await h.api('POST', `/api/v1/hall/ladders/${lead.id}/marks`, { thread_id: both.thread_id, verified: false });
    expect((await detail()).rung).toBe(2);
    await h.api('POST', `/api/v1/hall/ladders/${lead.id}/marks`, { thread_id: more.thread_id, verified: false });
    expect((await detail()).rung).toBe(1);
    expect(((await h.api('GET', '/api/v1/today')).body.hall_shape as { title: string }[]).map((t) => t.title)).toContain('Lead stepped down to rung 1 of its trust ladder');
    const types = ((await h.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    for (const t of ['hall.rung_raised', 'hall.rung_stepped_down', 'hall.ladder_run_marked']) expect(types, t).toContain(t);
  });
});

describe('AC-H21: hall_contract is the agent’s own', () => {
  it('returns its own contracts and nobody else’s; read-only; denied by a rule, gone', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a, b } = await pair();
    const c = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const d = await h.addAgent({ name: 'Gemini', vendor: 'google', reachability: ['pull'] });
    fresh();
    const p1 = await create(docOf({ name: 'Ours', nodes: [ownerNode, agentNode('w', a.id), agentNode('r', b.id)], edges: [edge('wr', 'w', 'r', { checked_by: 'reviewer', autonomy: 4, daily_cap: 9 }), edge('ow', 'you', 'w', { kind: 'transfer' })], loops: [loopOf()] }));
    await apply(p1.id);
    const p2 = await create(docOf({ name: 'Theirs', nodes: [agentNode('c', c.id), agentNode('d', d.id)], edges: [edge('cd', 'c', 'd', { autonomy: 1 })], ladders: [{ node: 'c' }] }));
    await apply(p2.id);
    const ca = await h.mcp(a.key);
    const mine = await h.tool(ca, 'hall_contract');
    expect(JSON.stringify(mine)).not.toMatch(/Theirs|Grok|Gemini/);
    const plans = mine.plans as { plan: string; connections: { with: string; daily_cap: number | null }[]; loops: { you_are: string }[] }[];
    expect(plans.map((p) => p.plan)).toEqual(['Ours']);
    expect(plans[0]!.connections.map((x) => x.with).sort()).toEqual(['ChatGPT', 'the owner']);
    expect(plans[0]!.loops[0]!.you_are).toBe('the writer');
    expect(mine.trust_ladder).toBeNull();
    const cc = await h.mcp(c.key);
    const theirs = await h.tool(cc, 'hall_contract');
    expect(JSON.stringify(theirs)).not.toMatch(/Ours|Codex|ChatGPT/);
    expect(theirs.trust_ladder).toMatchObject({ rung: 1, questions_open_at_once: 1 });
    // The doctor has the same section.
    expect((await h.tool(ca, 'square_doctor')).hall).toMatchObject({ plans: [{ plan: 'Ours' }] });
    // No tool changes anything (H-1): the read, the status, the reviewer's acceptance and H5's own usage report (a claim).
    expect((await ca.listTools()).tools.filter((t) => /^hall_/.test(t.name)).map((t) => t.name).sort()).toEqual(['hall_contract', 'hall_loop_accept', 'hall_loop_status', 'hall_report_usage']);
    // An agent's key on the owner's API: refused.
    for (const [m, p] of [['GET', '/api/v1/hall/plans'], ['POST', `/api/v1/hall/plans/${p1.id}/undo`], ['PUT', `/api/v1/hall/plans/${p1.id}`]] as const)
      expect((await fetch(`${h.base}${p}`, { method: m, headers: { cookie: h.cookie, authorization: `Bearer ${a.key}`, 'content-type': 'application/json' }, body: m === 'GET' ? undefined : '{}' })).status, p).toBe(403);
    // A rule denying hall.read: no Hall tools for that agent.
    const rev = await h.rulesRev(d.id);
    const rules = [...(P(d.id).rules as unknown[]), { effect: 'deny', action: 'hall.read', target: '*' }];
    expect((await h.api('PATCH', `/api/v1/agents/${d.id}`, { rules, rules_rev: rev })).status).toBeLessThan(300);
    const cd = await h.mcp(d.key);
    // Its contract's tools go (H5's hall_report_usage is the agent's own claim, not a read of its contract: it stays).
    expect((await cd.listTools()).tools.filter((t) => /^hall_/.test(t.name) && t.name !== 'hall_report_usage')).toEqual([]);
  });
});

describe('H-11: plans export and restore', () => {
  it('a Square with plans, loops, runs and ladders exports and restores with identical rows', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const { a } = await loopPlan({ round_cap: 2 });
    void a;
    const lid = (h.sq.db.prepare('SELECT id FROM hall_plan_loops').get() as { id: string }).id;
    await h.api('POST', `/api/v1/hall/loops/${encodeURIComponent(lid)}/run`, {});
    const rows = (t: string, db = h.sq.db) => db.prepare(`SELECT * FROM ${t}`).all().map((r) => JSON.stringify(r)).sort();
    const source = Object.fromEntries(SHAPE_TABLES.map((t) => [t, rows(t)]));
    for (const t of ['hall_plans', 'hall_plan_versions', 'hall_plan_loops', 'hall_loop_runs', 'hall_thread_caps']) expect(source[t]!.length, t).toBeGreaterThan(0);
    const made = await h.api('POST', '/api/v1/exports');
    expect(made.status).toBe(200);
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const { openSquare, closeSquare } = await import('../src/boot.js');
    const { loadConfig } = await import('../src/config.js');
    const { restoreBundle } = await import('../src/backup/restore.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-hall-h3-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7997', TS_ALLOW_PRIVATE_AGENT_URLS: '1', TS_HALL: 'on' }));
    try {
      const since = Date.now();
      const report = restoreBundle(target, bytes);
      for (const t of SHAPE_TABLES) {
        expect(report.tables[t] ?? 0, t).toBe(source[t]!.length);
        expect(atRestore(t, rows(t, target.db), since), t).toEqual(asRestored(t, source[t]!));
      }
    } finally {
      closeSquare(target);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
