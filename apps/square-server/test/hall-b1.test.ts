import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgent, getPrincipal, registerNewAgentRules, type Principal, NO_SESSION } from '../src/principals.js';
import { applyFindings } from '../src/hall/health/findings.js';
import { reconcileStandingDenies, standingDeniesForNewAgent } from '../src/hall/health/antijobs.js';
import { checkFits } from '../src/hall/improve/appliers.js';
import { cardFor } from '../src/hall/improve/kinds.js';
import { makeSuggestions } from '../src/hall/improve/suggestions.js';
import { antiJobsOf } from '../src/hall/shape/seams.js';
import { checkPlan, type PlanDoc, type PlanEdge } from '../src/hall/shape/plan.js';
import { setHall } from '../src/hall/switch.js';
import { switchOff, draftCard } from '../src/help/help.js';
import { harness, type Harness } from './helpers.js';

// TensorHall broad QC round 1 (security and the send path): each finding's test fails if its finding comes back.

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const P = (id: string): Principal => getPrincipal(h.sq.db, id)!;
const owner = () => P(h.sq.ownerId());
const fresh = () => h.sq.db.prepare('UPDATE sessions SET auth_at = ?').run(Math.floor(Date.now() / 1000));
const edge = (id: string, from: string, to: string, o: Partial<PlanEdge> = {}): PlanEdge => ({ id, from, to, kind: 'transfer', context: { thread: 'all', projects: [] }, autonomy: 2, checked_by: 'nobody', expected_minutes: null, daily_cap: null, ...o });
const nodesOf = (ids: Record<string, string>): PlanDoc['nodes'] => [{ id: 'you', who: { kind: 'owner' } }, ...Object.entries(ids).map(([id, agent_id]) => ({ id, who: { kind: 'agent' as const, agent_id } }))];
const docOf = (o: Partial<PlanDoc> & Pick<PlanDoc, 'nodes'>): PlanDoc => ({ schema: 'hall.plan/1', name: 'Test plan', notes: '', template: 'chain', edges: [], loops: [], ladders: [], ...o });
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
async function plan(doc: PlanDoc): Promise<string> {
  fresh();
  const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
  const id = made.body.id as string;
  expect((await h.api('PUT', `/api/v1/hall/plans/${id}`, { doc, rev: 1 })).status).toBe(200);
  return id;
}
const preview = async (id: string) => {
  const b = (await h.api('GET', `/api/v1/hall/plans/${id}/preview`)).body as { version: number; digest: string };
  return { version: b.version, digest: b.digest };
};
const guest = () => createAgent(h.sq.db, h.sq.sealer, { name: 'Alice Research', vendor: 'openai', reachability: ['pull'] }, true, { proof: NO_SESSION('fixture'), kind: 'guest', rules: [] }).principal.id;
const find = (detector: string, subject_kind: string, subject_id: string, evidence: Record<string, unknown>) => {
  applyFindings(h.sq.db, h.sq.now(), [{ detector: detector as never, severity: 'act', subject_kind: subject_kind as never, subject_id, evidence }]);
  makeSuggestions(h.sq);
};

describe('QC-b1-1: no Hall change ever lets a guest’s or a Road’s messages through (H-4)', () => {
  it('no card offers it; a pair change refuses it; an Undo never puts it back; a plan’s Undo leaves it held', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const g = guest();
    // The bottleneck card would let a → guest through with secrets removed: never made.
    const f = { id: 'hfd_000000001000000000000000', key: `bottleneck|edge|${a}>${g}`, detector: 'bottleneck', severity: 'act', subject_kind: 'edge', subject_id: `${a}>${g}`, evidence: { from: a, to: g, items: 12, wait_share: 70, unchanged: 12 }, first_ms: 0, last_ms: 0, state: 'open', snooze_until_ms: null, state_ms: 0, suggestion_id: null };
    expect(cardFor(h.sq, f as never, () => 'x')).toBeNull();
    // Any Hall pair change looser than held, refused before anything changes.
    expect(() => checkFits(h.sq, [{ target: { kind: 'pair_mode', from: a, to: g }, value: 'pass_through' }])).toThrow(/always wait for you/);
    expect(() => checkFits(h.sq, [{ target: { kind: 'pair_mode', from: a, to: g }, value: 'hold' }])).not.toThrow();
    // The owner had let a → guest straight through (the Square allows that); a hold card applied, then undone: still held.
    fresh();
    h.sq.setRelationship(owner(), a, g, 'pass_through', { confirmWidening: () => undefined });
    find('ping_pong', 'pair', `${a}~${g}`, { a, b: g, turns: 6 });
    const card = h.sq.db.prepare("SELECT id FROM hall_suggestions WHERE state = 'new' AND kind = 'autonomy'").get() as { id: string };
    expect((await h.api('POST', `/api/v1/hall/suggestions/${card.id}`, { act: 'apply' })).status).toBe(200);
    expect(h.sq.relationshipMode(a, g)).toBe('hold');
    const undone = await h.api('POST', `/api/v1/hall/suggestions/${card.id}`, { act: 'undo' });
    expect(undone.status).toBe(200);
    expect(h.sq.relationshipMode(a, g)).toBe('hold');
    // A plan holding the pair, applied over the owner's straight-through, then undone: left held, saying why.
    h.sq.setRelationship(owner(), g, a, 'pass_through', { confirmWidening: () => undefined });
    const id = await plan(docOf({ nodes: nodesOf({ w: g, r: a }), edges: [edge('wr', 'w', 'r')] }));
    const pre = await preview(id);
    fresh();
    expect((await h.api('POST', `/api/v1/hall/plans/${id}/apply`, pre)).status).toBe(200);
    expect(h.sq.relationshipMode(g, a)).toBe('hold');
    const u = await h.api('POST', `/api/v1/hall/plans/${id}/undo`);
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect(h.sq.relationshipMode(g, a)).toBe('hold');
    expect(JSON.stringify(u.body)).toMatch(/always wait for you/);
  });
});

describe('QC-b1-2: an assistant in a test run changes no setting outside it', () => {
  it('a switch-off and a card are refused while it is in bench work, and allowed after', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const x = (await h.addAgent({ name: 'Helper', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' })).id;
    const other = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    fresh();
    expect((await h.api('PUT', `/api/v1/agents/${x}/help`, { level: 'manage' })).status).toBe(200);
    // In a bench run now (its thread open, the assistant a member).
    h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES ('thr_bench', 'run', 'hrn_x', 1, 15, ?)").run(h.sq.now() + 60_000);
    h.sq.db.prepare("INSERT INTO hall_bench_members (thread_id, principal_id) VALUES ('thr_bench', ?)").run(x);
    expect(() => switchOff(h.sq, x, { kind: 'disable_agent', agent_id: other })).toThrow(/test run/);
    expect(() => draftCard(h.sq, x, { changes: [{ kind: 'disable_agent', agent_id: other }], explanation: '' })).toThrow(/test run/);
    expect(P(other).status).toBe('active');
    // Out of it (closed, and past the half hour it stays contained): allowed again.
    h.sq.db.prepare("UPDATE hall_bench_threads SET open = 0, contain_until_ms = ? WHERE thread_id = 'thr_bench'").run(h.sq.now() - 1);
    expect(switchOff(h.sq, x, { kind: 'disable_agent', agent_id: other })).toMatchObject({ applied: true });
  });
});

describe('QC-b1-3: an anti-job for all agents binds agents added later', () => {
  it('a new agent takes the deny at once, with its record; one that missed it is reconciled; the contract says enforced only where it is', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] });
    const aj = await h.api('POST', '/api/v1/hall/anti-jobs', { agent: null, words: 'Never uses TensorBank.', enforce: { kind: 'tag', tag: 'bank' } });
    expect(aj.status, JSON.stringify(aj.body)).toBe(200);
    const deny = (id: string) => P(id).rules.some((r) => r.effect === 'deny' && r.action === 'tag:bank');
    const later = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' })).id;
    expect(deny(later)).toBe(true);
    expect(h.sq.db.prepare('SELECT COUNT(*) AS n FROM hall_rule_needs WHERE agent_id = ?').get(later)).toEqual({ n: 1 });
    expect(antiJobsOf(h.sq.db, later)).toEqual([{ says: 'Never uses TensorBank.', enforced: true }]);
    // One added without it (as before this fix): its contract says advice, and the next health pass binds it.
    registerNewAgentRules(null);
    let missed: string;
    try {
      missed = (await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] })).id;
    } finally {
      registerNewAgentRules((db) => standingDeniesForNewAgent(db));
    }
    expect(deny(missed)).toBe(false);
    expect(antiJobsOf(h.sq.db, missed)).toEqual([{ says: 'Never uses TensorBank.', enforced: false }]);
    expect(reconcileStandingDenies(h.sq)).toBe(1);
    expect(deny(missed)).toBe(true);
    expect(antiJobsOf(h.sq.db, missed)[0]!.enforced).toBe(true);
    expect(reconcileStandingDenies(h.sq)).toBe(0);
  });
});

describe('QC-b1-4: a plan change from Plans that only narrows takes effect when history can’t be written', () => {
  it('Apply of a plan that holds a pair, and the Undo of one that let it through, both commit and are logged after', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    fresh();
    h.sq.setRelationship(owner(), a, b, 'pass_through', { confirmWidening: () => undefined });
    const holds = await plan(docOf({ nodes: nodesOf({ w: a, r: b }), edges: [edge('wr', 'w', 'r')] }));
    const pre = await preview(holds);
    let restore = failHistory();
    try {
      const r = await h.api('POST', `/api/v1/hall/plans/${holds}/apply`, pre);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(h.sq.relationshipMode(a, b)).toBe('hold');
    } finally {
      restore();
    }
    // Widening, with history working: straight through. Its Undo narrows back, with history failing.
    const c = (await h.addAgent({ name: 'Claude', vendor: 'anthropic', reachability: ['pull'] })).id;
    const lets = await plan(docOf({ name: 'Lets through', nodes: nodesOf({ w: c, r: b }), edges: [edge('wr', 'w', 'r', { autonomy: 4, checked_by: 'check' })] }));
    fresh();
    expect((await h.api('POST', `/api/v1/hall/plans/${lets}/apply`, await preview(lets))).status).toBe(200);
    expect(h.sq.relationshipMode(c, b)).toBe('pass_through');
    restore = failHistory();
    try {
      const u = await h.api('POST', `/api/v1/hall/plans/${lets}/undo`);
      expect(u.status, JSON.stringify(u.body)).toBe(200);
      expect(h.sq.relationshipMode(c, b)).toBeNull();
    } finally {
      restore();
    }
    expect(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'unlogged_controls'").pluck().get())).toBeGreaterThanOrEqual(2);
  });
});

describe('QC-b1-5: a Hall request whose body outlasts a switch-off changes nothing', () => {
  it('a plan Apply still arriving when the Hall is turned off is answered as if the Hall were off, and applies nothing', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    fresh();
    h.sq.setRelationship(owner(), a, b, 'pass_through', { confirmWidening: () => undefined });
    const id = await plan(docOf({ nodes: nodesOf({ w: a, r: b }), edges: [edge('wr', 'w', 'r')] }));
    const body = JSON.stringify(await preview(id));
    const url = new URL(`${h.base}/api/v1/hall/plans/${id}/apply`);
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request(
        { host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base } },
        (r) => {
          let text = '';
          r.on('data', (c: Buffer) => (text += c.toString()));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, text }));
        },
      );
      req.on('error', reject);
      req.write(body.slice(0, 10));
      // Meanwhile, in another tab: the Hall is switched off.
      setTimeout(() => {
        setHall(h.sq, owner(), false, { confirm: () => undefined });
        req.end(body.slice(10));
      }, 100);
    });
    expect(res.status).toBe(404);
    expect(h.sq.relationshipMode(a, b)).toBe('pass_through');
  });
});

describe('QC-b1-6: no identifier in a plan may hold a credential', () => {
  it('a node, edge or loop id shaped like a key is refused with a generic reason that echoes nothing; nothing is stored', async () => {
    h = await harness({ env: { TS_HALL: 'on' } });
    const a = (await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'] })).id;
    const b = (await h.addAgent({ name: 'ChatGPT', vendor: 'openai', reachability: ['pull'] })).id;
    const key = `sk-${'abcdefghijklmnopqrst'}`;
    for (const doc of [
      docOf({ nodes: [...nodesOf({ r: b }), { id: key, who: { kind: 'agent', agent_id: a } }], edges: [edge('wr', key, 'r')] }),
      docOf({ nodes: nodesOf({ w: a, r: b }), edges: [edge(key, 'w', 'r')] }),
      docOf({ nodes: [...nodesOf({ w: a }), { id: key, who: { kind: 'agent', agent_id: a } }] }),
    ]) {
      const c = checkPlan(h.sq, doc);
      expect(c.errors).toEqual(['Something in this plan looks like a password, key or token. Take it out: plans never hold credentials.']);
      const made = await h.api('POST', '/api/v1/hall/plans', { from: 'template', template: 'chain' });
      const r = await h.api('PUT', `/api/v1/hall/plans/${made.body.id as string}`, { doc, rev: 1 });
      expect(r.status).toBe(400);
      expect(JSON.stringify(r.body)).not.toContain(key);
    }
    expect((h.sq.db.prepare('SELECT doc FROM hall_plan_versions').all() as { doc: string }[]).some((v) => v.doc.includes(key))).toBe(false);
  });
});
