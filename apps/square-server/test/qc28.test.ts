import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPrincipal } from '../src/principals.js';
import { queueWakes, sendWakes } from '../src/wake/wake.js';
import { harness, type Harness } from './helpers.js';

// QC28: the first round after a TensorBank pull (all six findings were in the Square's own B9 code).

let h: Harness;
let builder: { id: string; key: string };
let friend: { id: string; key: string };
let other: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: string[] = [];

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  friend = await h.addAgent({ name: 'Friend', vendor: 'openai' });
  other = await h.addAgent({ name: 'Other', vendor: 'openai' });
  got = [];
  rx = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push(b);
      res.end();
    });
  });
  await new Promise<void>((r) => rx.listen(0, '127.0.0.1', r));
  rxUrl = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/wake`;
});

afterEach(async () => {
  await new Promise((r) => rx.close(r));
  await h.close();
});

const subscribe = async () => {
  await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }] });
  await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
};

describe('QC28', () => {
  it('QC28-1: a call checked before a disable and re-enable stops, however long it waited before its tool began', async () => {
    const c = await h.mcp(builder.key);
    let armed = false;
    // A Bank that answers slowly: while the call waits on it, the owner disables the agent and enables it again.
    const fake = {
      toolsSoon: async () => {
        if (armed) {
          armed = false;
          await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'disabled', rules_rev: await h.rulesRev(builder.id) });
          await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'active', rules_rev: await h.rulesRev(builder.id) });
        }
        return [];
      },
    };
    // Anything else the Square asks of it (the roster it is told about) is accepted.
    (h.sq as { bank: unknown }).bank = new Proxy(fake, { get: (t, k) => (k in t ? t[k as keyof typeof t] : k === 'then' ? undefined : async () => ({})) });
    armed = true;
    expect((await h.tool(c, 'square_whoami')).error).toBe('UNAUTHENTICATED');
    // A call that starts after the re-enable is the agent's again.
    expect(getPrincipal(h.sq.db, builder.id)!.status).toBe('active');
    expect((await h.tool(c, 'square_whoami')).error).toBeUndefined();
  });

  it('QC28-2: a wake goes out only while what it was queued for is still readable', async () => {
    await subscribe();
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'readable, left unread' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Builder'], text: 'about to be hidden' });
    expect(queueWakes(h.sq)).toBe(1);
    // Hidden before it is sent: the first message is still unread, but this wake was not for it.
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, {
      rules_rev: await h.rulesRev(builder.id),
      rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }, { effect: 'deny', action: 'thread.read', target: other.id }],
    });
    await sendWakes(h.sq);
    expect(got).toHaveLength(1);
  });

  it('QC28-3: a request whose claim lapsed wakes its agent again', async () => {
    await subscribe();
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'take this' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect(((await h.tool(await h.mcp(builder.key), 'square_inbox', { claim: true })).items as unknown[]).length).toBe(1);
    await h.worker.network();
    expect(got).toHaveLength(1);
    h.clock.advance(31 * 60_000);
    await h.worker.tick();
    await h.worker.network();
    expect(got).toHaveLength(2);
  });

  it('QC28-4: stale copies ahead of a readable message never hide it from the wake checks', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: friend.id, to_id: builder.id, mode: 'pass_through' });
    const f = await h.mcp(friend.key);
    for (let i = 0; i < 3; i++) await h.tool(f, 'square_ask', { to: ['Builder'], text: `queued ${i}, then held` });
    await h.api('PUT', '/api/v1/mediation', { from_id: friend.id, to_id: builder.id, mode: 'hold' });
    await h.tool(await h.mcp(other.key), 'square_ask', { to: ['Builder'], text: 'readable' });
    const me = getPrincipal(h.sq.db, builder.id)!;
    expect(h.sq.hasReadableWaiting(me)).toBe(true);
    expect(h.sq.readableWaiting(me, 1)).toHaveLength(1);
  });

  it('QC28-6: a sweep never undoes a claim taken again after its lease lapsed', async () => {
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'take this' });
    const b = await h.mcp(builder.key);
    expect(((await h.tool(b, 'square_inbox', { claim: true })).items as unknown[]).length).toBe(1);
    h.clock.advance(31 * 60_000);
    await h.worker.maintain(); // custody catches up
    // Claimed again (the inbox sweeps first), then the worker's sweep: the new claim stands.
    expect(((await h.tool(b, 'square_inbox', { claim: true })).items as unknown[]).length).toBe(1);
    expect(h.sq.sweepRequests().leasesReturned).toBe(0);
    expect((await h.tool(b, 'square_inbox')).items).toEqual([]);
  });
});
