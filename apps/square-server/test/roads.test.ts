import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signRequest } from '../src/roads/httpsig.js';
import { getRoad, queueRoadDeliveries, rosterForPeer, sendRoadOutbox } from '../src/roads/roads.js';
import { harness, type Harness } from './helpers.js';

// B4: Roads between two Squares (AC-S06). Two whole Squares in this process, each with its own data
// directory and port, talking only through the Road protocol over HTTP.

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

type Road = { id: string; state: string; waiting_for: string | null; remote_agents: { id: string; name: string; remote_id: string }[]; settings: Record<string, unknown> };
const roadOf = async (h: Harness): Promise<Road> => ((await h.api('GET', '/api/v1/roads')).body.roads as Road[])[0]!;

/** A invites, B connects (B's approval), A approves: open on both sides. Returns each side's Road. */
async function openRoad() {
  const inv = await a.api('POST', '/api/v1/roads/invites', { label: 'Bob' });
  expect(inv.status).toBe(200);
  const conn = await b.api('POST', '/api/v1/roads/connect', { code: inv.body.code });
  expect(conn.status, JSON.stringify(conn.body)).toBe(200);
  const ra = await roadOf(a);
  const approved = await a.api('POST', `/api/v1/roads/${ra.id}/approve`);
  expect(approved.status).toBe(200);
  await a.worker.roads();
  return { ra: await roadOf(a), rb: await roadOf(b) };
}

const settings = (expose: string[], over: Record<string, unknown> = {}) => ({ expose, accept: 'all', verbs: ['message.ask', 'message.reply'], mediation: 'pass_through', per_min: 30, ...over });

describe('B4: Roads', () => {
  it('opens only when both owners approved (AC-S06: never one-sided)', async () => {
    const inv = await a.api('POST', '/api/v1/roads/invites', { label: 'Bob' });
    await b.api('POST', '/api/v1/roads/connect', { code: inv.body.code });
    expect(await roadOf(b)).toMatchObject({ state: 'pending', waiting_for: 'them' });
    expect(await roadOf(a)).toMatchObject({ state: 'pending', waiting_for: 'you' });
    // B can't use it yet: its other side hasn't opened.
    const rb = await roadOf(b);
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    expect((await b.api('POST', `/api/v1/roads/${rb.id}/refresh`)).status).toBe(403);
    // The invite works once.
    const again = await harness();
    try {
      expect((await again.api('POST', '/api/v1/roads/connect', { code: inv.body.code })).body.error).toBe('INVITE_INVALID');
    } finally {
      await again.close();
    }
    await a.api('POST', `/api/v1/roads/${(await roadOf(a)).id}/approve`);
    await a.worker.roads();
    expect((await roadOf(a)).state).toBe('open');
    expect((await roadOf(b)).state).toBe('open');
  });

  it('carries an ask and its answer across, each side setting what it lets through', async () => {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
    expect(aRoad.remote_agents.map((x) => x.name)).toEqual(['Grok Bot@test']);
    await b.api('POST', `/api/v1/roads/${rb.id}/refresh`);
    // Fable sees the other Square's Grok and asks it.
    const f = await a.mcp(fable.key);
    const roster = ((await a.tool(f, 'square_roster')).roster as { id: string; name: string }[]).map((p) => p.name);
    expect(roster).toContain('Grok Bot@test');
    const ask = await a.tool(f, 'square_ask', { to: [aRoad.remote_agents[0]!.id], text: 'How did the launch go?' });
    expect(ask.error).toBeUndefined();
    await a.worker.roads();
    await a.worker.roads();
    // On B it arrives from Fable@test, for Grok.
    const g = await b.mcp(grok.key);
    const inbox = (await b.tool(g, 'square_inbox')).items as { text: string; request: { id: string } | null; from: { name: string } }[];
    expect(inbox.map((i) => i.text)).toEqual(['How did the launch go?']);
    await b.tool(g, 'square_reply', { request_id: inbox[0]!.request!.id, text: 'Very well: 400 signups.' });
    await b.worker.roads();
    await b.worker.roads();
    // Back on A: Fable's request is answered.
    const answers = (await a.tool(f, 'square_inbox')).items as { text: string }[];
    expect(answers.map((i) => i.text)).toContain('Very well: 400 signups.');
    // Each side recorded it with the other Square in the chain.
    const chainB = b.sq.journal.list({ limit: 200 }).find((e) => e.type === 'message.submitted' && e.chain[0]?.startsWith('square:did:web:'));
    expect(chainB).toBeDefined();
  });

  it('refuses a bad signature, a changed body and a replay (AC-S06)', async () => {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    const url = `${a.base}/road/v1/roster`;
    const body = JSON.stringify({ road_id: ra.id });
    const send = (headers: Record<string, string>, data = body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: data });
    // Signed by B (the pinned key): accepted once.
    const ok = signRequest(b.sq.identity, 'POST', url, body, Math.floor(Date.now() / 1000));
    expect((await send(ok)).status).toBe(200);
    // The very same request again: a replay.
    expect((await send(ok)).status).toBe(401);
    // A changed body under a good signature.
    const tampered = signRequest(b.sq.identity, 'POST', url, body, Math.floor(Date.now() / 1000));
    expect((await send(tampered, JSON.stringify({ road_id: ra.id, extra: 1 }))).status).toBe(401);
    // Signed by some other Square's key.
    const stranger = await harness();
    try {
      expect((await send(signRequest(stranger.sq.identity, 'POST', url, body, Math.floor(Date.now() / 1000)))).status).toBe(401);
    } finally {
      await stranger.close();
    }
    // Too old.
    expect((await send(signRequest(b.sq.identity, 'POST', url, body, Math.floor(Date.now() / 1000) - 900))).status).toBe(401);
    void rb;
  });

  it('a narrowing takes effect on the next dispatch (AC-S06)', async () => {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
    const f = await a.mcp(fable.key);
    await a.tool(f, 'square_ask', { to: [aRoad.remote_agents[0]!.id], text: 'queued, then narrowed' });
    // Handed to the outbox, then A stops exposing Fable before it is sent.
    const { queueRoadDeliveries } = await import('../src/roads/roads.js');
    expect(queueRoadDeliveries(a.sq)).toBe(1);
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([]));
    await a.worker.roads();
    const g = await b.mcp(grok.key);
    expect((await b.tool(g, 'square_inbox')).items).toEqual([]);
    expect(a.sq.journal.list({ limit: 100 }).map((e) => e.type)).toContain('road.message_dropped');
  });

  it('either side can pause or close it at once, and the other is told', async () => {
    const { ra, rb } = await openRoad();
    await a.api('POST', `/api/v1/roads/${ra.id}/pause`);
    await a.worker.roads();
    expect((await roadOf(b)) as unknown as { peer_paused: boolean }).toMatchObject({ peer_paused: true });
    await a.api('POST', `/api/v1/roads/${ra.id}/resume`);
    await a.worker.roads();
    expect((await roadOf(b)) as unknown as { peer_paused: boolean }).toMatchObject({ peer_paused: false });
    await b.api('POST', `/api/v1/roads/${rb.id}/close`);
    await b.worker.roads();
    expect((await roadOf(a)).state).toBe('closed');
  });

  it('an introduction lands in the other owner’s requests, granting nothing', async () => {
    const { ra } = await openRoad();
    expect((await a.api('POST', `/api/v1/roads/${ra.id}/introduce`, { name: 'Carol Agent', purpose: 'Research partner' })).status).toBe(200);
    await a.worker.roads();
    const reqs = (await b.api('GET', '/api/v1/connect-requests')).body.requests as { name: string; purpose: string }[];
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.purpose).toContain('Introduced by test');
  });
});

describe('QC10: Roads', () => {
  async function connected() {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
    await b.api('POST', `/api/v1/roads/${rb.id}/refresh`);
    return { ra, rb, grokThere: aRoad.remote_agents[0]!.id };
  }

  it('QC10-1: a Road with agents on it closes, on both sides', async () => {
    const { ra } = await connected();
    expect((await a.api('POST', `/api/v1/roads/${ra.id}/close`)).status).toBe(200);
    await a.worker.roads();
    expect((await roadOf(a)).state).toBe('closed');
    expect((await roadOf(b)).state).toBe('closed');
    const f = await a.mcp(fable.key);
    expect(((await a.tool(f, 'square_roster')).roster as { name: string }[]).map((p) => p.name)).not.toContain('Grok Bot@test');
  });

  it("QC10-2: the owner's mediation for a pair survives the other Square's traffic", async () => {
    const { grokThere } = await connected();
    await a.api('PUT', '/api/v1/mediation', { from_id: grokThere, to_id: fable.id, mode: 'hold' });
    const g = await b.mcp(grok.key);
    const fableThere = (((await b.tool(g, 'square_roster')).roster as { id: string; name: string }[]).find((p) => p.name === 'Fable@test'))!.id;
    await b.tool(g, 'square_ask', { to: [fableThere], text: 'hello Fable' });
    // Stepped until it has crossed, at most ten passes of the other Square's Road worker, its clock past any retry wait
    // after the first two (H8: exactly two passes flaked when one call was slow under load).
    const held = async () => ((await a.api('GET', '/api/v1/held')).body.items as unknown[]).length;
    for (let i = 0; i < 10 && (await held()) === 0; i++) {
      if (i >= 2) b.clock.advance(60_000);
      await b.worker.roads();
    }
    expect(a.sq.effectiveMediation(grokThere, fable.id)?.mode).toBe('hold');
    expect(((await a.api('GET', '/api/v1/held')).body.items as unknown[]).length).toBe(1);
  });

  it('QC10-3/17: a queued message whose sender is disabled does not cross, and its sender is told', async () => {
    const { grokThere } = await connected();
    const f = await a.mcp(fable.key);
    const ask = await a.tool(f, 'square_ask', { to: [grokThere], text: 'revoked before it left' });
    const { queueRoadDeliveries } = await import('../src/roads/roads.js');
    expect(queueRoadDeliveries(a.sq)).toBe(1);
    await a.api('PATCH', `/api/v1/agents/${fable.id}`, { status: 'disabled' });
    await a.worker.roads();
    const g = await b.mcp(grok.key);
    expect((await b.tool(g, 'square_inbox')).items).toEqual([]);
    const req = a.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get((ask.requests as { id: string }[])[0]!.id) as { state: string };
    expect(['canceled', 'rejected']).toContain(req.state);
  });

  it("QC10-7: nothing is sent to a Square that can't prove the pinned key", async () => {
    const { ra, grokThere } = await connected();
    // As if the other address now answered with a different key (a stand-in server).
    const { generateKeyPairSync } = await import('node:crypto');
    const other = (generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string }).x;
    a.sq.db.prepare('UPDATE roads SET peer_key = ? WHERE id = ?').run(other, ra.id);
    const f = await a.mcp(fable.key);
    await a.tool(f, 'square_ask', { to: [grokThere], text: 'for the real Grok only' });
    await a.worker.roads();
    await a.worker.roads();
    const g = await b.mcp(grok.key);
    expect((await b.tool(g, 'square_inbox')).items).toEqual([]);
  });

  it('QC10-9: cancelling an ask across the Road stops it on the other side', async () => {
    const { grokThere } = await connected();
    const f = await a.mcp(fable.key);
    const ask = await a.tool(f, 'square_ask', { to: [grokThere], text: 'never mind later' });
    await a.worker.roads();
    await a.worker.roads();
    const reqThere = () => b.sq.db.prepare("SELECT state FROM requests WHERE recipient_id = ? ORDER BY created_at DESC LIMIT 1").get(grok.id) as { state: string };
    expect(reqThere().state).not.toBe('canceled');
    expect((await a.a2a(fable.key, grokThere, 'CancelTask', { id: (ask.requests as { id: string }[])[0]!.id })).body.error).toBeUndefined();
    await a.worker.roads();
    expect(reqThere().state).toBe('canceled');
  });

  it('QC10-11: an agent the other Square stops showing is no longer reachable here', async () => {
    const { ra, rb } = await connected();
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([]));
    await a.api('POST', `/api/v1/roads/${ra.id}/refresh`);
    const f = await a.mcp(fable.key);
    expect(((await a.tool(f, 'square_roster')).roster as { name: string }[]).map((p) => p.name)).not.toContain('Grok Bot@test');
  });
});

describe('QC11: Roads', () => {
  it("QC11-1: a Road without Replying doesn't let an answer cross, whatever the agent's own reply grant", async () => {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
    await b.api('POST', `/api/v1/roads/${rb.id}/refresh`);
    const f = await a.mcp(fable.key);
    await a.tool(f, 'square_ask', { to: [aRoad.remote_agents[0]!.id], text: 'question' });
    await a.worker.roads();
    await a.worker.roads();
    const g = await b.mcp(grok.key);
    const item = ((await b.tool(g, 'square_inbox')).items as { request: { id: string } }[])[0]!;
    // B's owner takes Replying away; Grok's default rules still allow replying to anyone.
    const rbNow = await roadOf(b);
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, { ...settings([grok.id], { verbs: ['message.ask'] }), expected_rev: (rbNow as unknown as { settings_rev: number }).settings_rev });
    const r = await b.tool(g, 'square_reply', { request_id: item.request.id, text: 'should not cross' });
    expect(r.error).toBeDefined();
  });
});

describe('QC12: Roads', () => {
  async function connected() {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
    await b.api('POST', `/api/v1/roads/${rb.id}/refresh`);
    return { ra, rb, grokThere: aRoad.remote_agents[0]!.id };
  }

  it('QC12-1: a message that arrived under pass-through waits for the owner once the Road asks for review', async () => {
    const { rb, grokThere } = await connected();
    const f = await a.mcp(fable.key);
    await a.tool(f, 'square_ask', { to: [grokThere], text: 'arrives, then the Road tightens' });
    await a.worker.roads();
    await a.worker.roads();
    const now = await roadOf(b);
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, { ...settings([grok.id], { mediation: 'hold' }), expected_rev: (now as unknown as { settings_rev: number }).settings_rev });
    const g = await b.mcp(grok.key);
    expect((await b.tool(g, 'square_inbox')).items).toEqual([]);
    expect(((await b.api('GET', '/api/v1/held')).body.items as unknown[]).length).toBe(1);
  });

  it("QC12-2: another Square's agents carry no vendor policy can match (only what they claim, for display)", async () => {
    const { grokThere } = await connected();
    const p = a.sq.db.prepare('SELECT vendor FROM principals WHERE id = ?').get(grokThere) as { vendor: string | null };
    expect(p.vendor).toBeNull();
    expect(((await roadOf(a)).remote_agents[0] as unknown as { vendor: string }).vendor).toBe('xai');
  });

  it('QC12-8: an exchange keeps counting its hops across the Road', async () => {
    const { grokThere } = await connected();
    const f = await a.mcp(fable.key);
    await a.tool(f, 'square_ask', { to: [grokThere], text: 'hop check' });
    await a.worker.roads();
    await a.worker.roads();
    const there = b.sq.db.prepare("SELECT hop FROM messages WHERE kind = 'ask' ORDER BY created_ms DESC LIMIT 1").get() as { hop: number };
    expect(there.hop).toBeGreaterThanOrEqual(1);
  });

  it('QC59-1: an item queued with a version its delivery no longer has is left alone, never sent nor failed', async () => {
    const { ra, rb } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    await b.api('PUT', `/api/v1/roads/${rb.id}/settings`, settings([grok.id]));
    const aRoad = (await a.api('POST', `/api/v1/roads/${ra.id}/refresh`)).body.road as Road;
    const f = await a.mcp(fable.key);
    await a.tool(f, 'square_ask', { to: [aRoad.remote_agents[0]!.id], text: 'The original words' });
    queueRoadDeliveries(a.sq);
    const item = a.sq.db.prepare("SELECT id, local_message_id, recipient_id FROM road_outbox WHERE kind = 'message'").get() as { id: string; local_message_id: string; recipient_id: string };
    expect(item).toBeDefined();
    // Another pass held it back and the owner released an edit: the delivery is at another version now.
    a.sq.db.prepare('UPDATE road_outbox SET version_id = ? WHERE id = ?').run('ver_00000000000000000000000000', item.id);
    expect(await sendRoadOutbox(a.sq)).toBe(0);
    const d = a.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ? AND recipient_id = ?').get(item.local_message_id, item.recipient_id) as { state: string };
    expect(d.state).not.toBe('failed');
    const g = await b.mcp(grok.key);
    expect(((await b.tool(g, 'square_inbox')).items as unknown[]).length).toBe(0);
  });

  it('QC59-4: a Road’s roster revision moves only when what that Road sees moves', async () => {
    const { ra } = await openRoad();
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id]));
    const first = rosterForPeer(a.sq, getRoad(a.sq, ra.id)!).rev;
    // An agent it can't see arrives, and another changes name: nothing it sees changes.
    const hidden = await a.addAgent({ name: 'Hidden', vendor: 'openai' });
    void hidden;
    expect(rosterForPeer(a.sq, getRoad(a.sq, ra.id)!).rev).toBe(first);
    // What it sees changes: the revision grows.
    await a.api('PUT', `/api/v1/roads/${ra.id}/settings`, settings([fable.id, hidden.id]));
    expect(rosterForPeer(a.sq, getRoad(a.sq, ra.id)!).rev).toBeGreaterThan(first);
  });

  it('QC61-1: a Road made after the upgrade starts its revision at 1, whatever the Square-wide counter says', async () => {
    for (let i = 0; i < 3; i++) await a.addAgent({ name: `Hidden ${i}`, vendor: 'openai' });
    const { ra } = await openRoad();
    expect(rosterForPeer(a.sq, getRoad(a.sq, ra.id)!).rev).toBe(1);
  });
});
