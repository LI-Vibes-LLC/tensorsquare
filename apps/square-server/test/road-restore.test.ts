import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tableRule, type RuleContext } from '../src/backup/restore-rules.js';
import { harness, type Harness } from './helpers.js';

// a3-qc, class R1: a Road a restore brings back is `held`. Nothing crosses it, either way and of any kind, whatever its
// revisions say; the owner can only close it, and leaving it is a fresh pairing. Two whole Squares, as in roads.test.ts.

let a: Harness;
let b: Harness;
let fable: { id: string; key: string };
let grok: { id: string; key: string };

beforeEach(async () => {
  a = await harness();
  b = await harness();
  fable = await a.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
  grok = await b.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['pull'] });
});

afterEach(async () => {
  await a.close();
  await b.close();
});

type Road = { id: string; state: string; remote_agents: { id: string; name: string }[] };
const roads = async (h: Harness): Promise<Road[]> => (await h.api('GET', '/api/v1/roads')).body.roads as Road[];
const settings = (expose: string[]) => ({ expose, accept: 'all', verbs: ['message.ask', 'message.reply'], mediation: 'pass_through', per_min: 30 });

async function pair() {
  const inv = await a.api('POST', '/api/v1/roads/invites', { label: 'Bob' });
  expect((await b.api('POST', '/api/v1/roads/connect', { code: inv.body.code })).status).toBe(200);
  const ra = (await roads(a)).find((r) => r.state === 'pending')!;
  expect((await a.api('POST', `/api/v1/roads/${ra.id}/approve`)).status).toBe(200);
  await a.worker.roads();
  const rb = (await roads(b)).find((r) => r.state === 'open')!;
  await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
  await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
  const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
  expect((await b.api('POST', `/api/v1/roads/${rb.id}/refresh`)).status).toBe(200);
  return { ra, rb, grokThere: aRoad.remote_agents[0]!.id };
}

/** The restore's two Road rules alone, on A (the rest of a restore would also sign A's owner out). */
function restoreRoads(h: Harness) {
  const c: RuleContext = { sq: h.sq, db: h.sq.db, at: '2026-11-22T03:00:00.000Z', now: new Date(h.sq.now()).toISOString(), nowMs: h.sq.now(), bankSnapshotAt: null };
  for (const t of ['roads', 'road_outbox']) {
    const rule = tableRule(t)!;
    if (rule.kind !== 'keep') rule.run(c);
  }
}

/** The kinds the code writes into the outbox, by its two ways of writing one: queue() and the cancel's own insert. */
function sourceKinds(): string[] {
  const src = fs.readFileSync(path.resolve(__dirname, '../src/roads/roads.ts'), 'utf8');
  const queued = [...src.matchAll(/queue\(sq, [\w.]+, '(\w+)'/g)].map((m) => m[1]!);
  const inserted = [...src.matchAll(/INSERT OR IGNORE INTO road_outbox[\s\S]*?road\.id,\s*'(\w+)'/g)].map((m) => m[1]!);
  return [...new Set([...queued, ...inserted])].sort();
}

/**
 * The kinds the outbox column actually takes (QC-a3-rc-24): every Road flow driven on A (pair, ask, cancel, introduce,
 * pause), each row's kind recorded as it is written; it must hold every kind the source can write.
 */
async function drivenKinds(): Promise<string[]> {
  a.sq.db.exec("CREATE TEMP TABLE seen_kinds (kind TEXT); CREATE TEMP TRIGGER seen_kind AFTER INSERT ON road_outbox BEGIN INSERT INTO seen_kinds VALUES (NEW.kind); END;");
  const { ra, grokThere } = await pair();
  const f = await a.mcp(fable.key);
  const ask = await a.tool(f, 'square_ask', { to: [grokThere], text: 'One question.' });
  await a.worker.roads();
  await a.worker.roads();
  await a.a2a(fable.key, grokThere, 'CancelTask', { id: (ask.requests as { id: string }[])[0]!.id });
  await a.api('POST', `/api/v1/roads/${ra.id}/introduce`, { name: 'Carol Agent', purpose: 'Research partner' });
  await a.api('POST', `/api/v1/roads/${ra.id}/pause`);
  const kinds = (a.sq.db.prepare('SELECT DISTINCT kind FROM seen_kinds ORDER BY kind').all() as { kind: string }[]).map((r) => r.kind);
  a.sq.db.exec('DROP TRIGGER temp.seen_kind; DROP TABLE temp.seen_kinds;');
  return kinds;
}

describe('a3-qc R1: a restored Road is held', () => {
  it('nothing queued on it leaves, of any kind, and the other side sees nothing', async () => {
    const kinds = await drivenKinds();
    expect(kinds, 'every kind the source writes was driven').toEqual(sourceKinds());
    const ra = (await roads(a)).find((r) => r.state !== 'closed')!;
    restoreRoads(a);
    expect((await roads(a)).find((r) => r.id === ra.id)!.state).toBe('held');
    const t = new Date().toISOString();
    for (const k of kinds) {
      a.sq.db
        .prepare('INSERT INTO road_outbox (id, road_id, kind, idempotency_key, body, next_attempt_ms, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)')
        .run(`out_${k}`, ra.id, k, `ik-${k}`, JSON.stringify({ road_id: 'x', state: 'open', rev: 1_000_000, name: 'Carol Agent', purpose: 'x' }), t);
    }
    const bBefore = JSON.stringify(b.sq.db.prepare('SELECT state, state_rev, peer_state_rev FROM roads').all());
    await a.worker.roads();
    await a.worker.roads();
    expect(a.sq.db.prepare('SELECT COUNT(*) AS n FROM road_outbox').get()).toEqual({ n: 0 });
    expect(JSON.stringify(b.sq.db.prepare('SELECT state, state_rev, peer_state_rev FROM roads').all())).toBe(bBefore);
    expect(((await b.api('GET', '/api/v1/connect-requests')).body.requests as unknown[]).length).toBe(0);
  });

  it('the other side’s traffic is refused: its roster refresh and its ask', async () => {
    const { ra, rb } = await pair();
    restoreRoads(a);
    expect((await b.api('POST', `/api/v1/roads/${rb.id}/refresh`)).status).not.toBe(200);
    const fableThere = ((await b.api('GET', '/api/v1/roads')).body.roads as Road[])[0]!.remote_agents[0]!.id;
    const g = await b.mcp(grok.key);
    await b.tool(g, 'square_ask', { to: [fableThere], text: 'Are you there?' });
    await b.worker.roads();
    await b.worker.roads();
    const f = await a.mcp(fable.key);
    expect((await a.tool(f, 'square_inbox')).items).toEqual([]);
    expect((await roads(a)).find((r) => r.id === ra.id)!.state).toBe('held');
  });

  it('the owner can only close it; pairing again afresh then works', async () => {
    const { ra, rb } = await pair();
    restoreRoads(a);
    for (const verb of ['resume', 'pause']) expect((await a.api('POST', `/api/v1/roads/${ra.id}/${verb}`)).status, verb).toBe(409);
    expect((await a.api('POST', `/api/v1/roads/${ra.id}/close`)).status).toBe(200);
    await a.worker.roads();
    expect((await roads(a)).find((r) => r.id === ra.id)!.state).toBe('closed');
    // The close crosses (a closed Road tells the other side), so B's end closes with no step by B's owner.
    expect((await roads(b)).find((r) => r.id === rb.id)!.state).toBe('closed');
    // A fresh pairing: a new Road, both owners approving again, and an ask crosses it.
    const { ra: ra2, grokThere } = await pair();
    expect(ra2.id).not.toBe(ra.id);
    const f = await a.mcp(fable.key);
    expect((await a.tool(f, 'square_ask', { to: [grokThere], text: 'Back again?' })).error).toBeUndefined();
    await a.worker.roads();
    await a.worker.roads();
    const g = await b.mcp(grok.key);
    expect(((await b.tool(g, 'square_inbox')).items as { text: string }[]).map((i) => i.text)).toContain('Back again?');
  });

  it('rc-12: restored, re-paired, then restored from the same point again: a new invitation from the other side replaces its live Road, and says so', async () => {
    const { ra } = await pair();
    const point = a.sq.db.prepare('SELECT * FROM roads').all() as Record<string, unknown>[];
    // The first restore, a close, a fresh pairing.
    restoreRoads(a);
    await a.api('POST', `/api/v1/roads/${ra.id}/close`);
    await a.worker.roads();
    const { rb: rb2 } = await pair();
    expect((await roads(b)).find((r) => r.id === rb2.id)!.state).toBe('open');
    // A restored again from the same point: its Roads table as it was then (the first Road), held.
    a.sq.db.pragma('foreign_keys = OFF');
    a.sq.db.prepare('DELETE FROM road_agents').run();
    a.sq.db.prepare('DELETE FROM roads').run();
    for (const r of point) a.sq.db.prepare(`INSERT INTO roads (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
    a.sq.db.pragma('foreign_keys = ON');
    restoreRoads(a);
    expect((await a.api('POST', `/api/v1/roads/${ra.id}/close`)).status).toBe(200);
    await a.worker.roads();
    // B still holds its second Road with A, open. B's owner invites; A connects with it.
    expect((await roads(b)).find((r) => r.id === rb2.id)!.state).toBe('open');
    const inv = await b.api('POST', '/api/v1/roads/invites', { label: 'Alice again' });
    const conn = await a.api('POST', '/api/v1/roads/connect', { code: inv.body.code });
    expect(conn.status, JSON.stringify(conn.body)).toBe(200);
    // On B: the old Road closed, the new one waiting for B's owner, its card naming what it replaced; history says so.
    const onB = await roads(b);
    expect(onB.find((r) => r.id === rb2.id)!.state).toBe('closed');
    const pendingB = onB.find((r) => r.state === 'pending') as Road & { replaces: string | null };
    expect(pendingB.replaces).toBe((onB.find((r) => r.id === rb2.id) as unknown as { label: string }).label);
    const types = ((await b.api('GET', '/api/v1/activity')).body.events as { type: string }[]).map((e) => e.type);
    expect(types).toContain('road.replaced');
    // B approves: one open Road on each side, pointing at each other.
    expect((await b.api('POST', `/api/v1/roads/${pendingB.id}/approve`)).status).toBe(200);
    await b.worker.roads();
    const openA = (await roads(a)).filter((r) => r.state === 'open');
    const openB = (await roads(b)).filter((r) => r.state === 'open');
    expect([openA.length, openB.length]).toEqual([1, 1]);
  });
});
