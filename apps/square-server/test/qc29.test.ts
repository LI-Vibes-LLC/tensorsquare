import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC29: the second round after a TensorBank pull.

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

/** Many messages from one agent to Builder, straight through the Square's pipeline (as square_ask does). */
const send = async (from: { id: string }, n: number, label: string) => {
  const sender = getPrincipal(h.sq.db, from.id)!;
  for (let i = 0; i < n; i++) {
    h.sq.submit({ sender, binding: 'mcp', intent: 'ask', to: ['Builder'], text: `${label} ${i}` });
    if (i % 25 === 24) {
      h.clock.advance(61_000); // within the per-minute limit
      await h.worker.maintain(); // history reaches custody
    }
  }
};

describe('QC29', () => {
  it('QC29-2: something new still wakes an agent with more than 200 readable messages left unread', async () => {
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }] });
    await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
    await send(friend, 210, 'old');
    await h.worker.maintain();
    await h.worker.network();
    expect(got).toHaveLength(1);
    await send(other, 1, 'new');
    await h.worker.maintain();
    await h.worker.network();
    expect(got).toHaveLength(2);
  }, 30_000); // hundreds of calls: slow on a busy machine

  it('QC29-3: past the inbox\'s re-hold budget, a readable message behind stale copies is still handed over', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: friend.id, to_id: builder.id, mode: 'pass_through' });
    await send(friend, 110, 'queued, then held');
    await h.api('PUT', '/api/v1/mediation', { from_id: friend.id, to_id: builder.id, mode: 'hold' });
    await send(other, 1, 'readable');
    await h.worker.maintain();
    const items = (await h.tool(await h.mcp(builder.key), 'square_inbox')).items as { text: string }[];
    expect(items.map((i) => i.text)).toEqual(['readable 0']);
  });

  it('QC29-4: a delivery stopped after the inbox chose it is not handed over', async () => {
    await send(friend, 1, 'about to be stopped');
    await h.worker.maintain();
    const b = await h.mcp(builder.key);
    // The moment between choosing and taking (the history check runs there): the worker stops the delivery.
    const check = h.sq.journal.assertLagWithinBounds.bind(h.sq.journal);
    h.sq.journal.assertLagWithinBounds = () => {
      check();
      h.sq.db.prepare("UPDATE deliveries SET state = 'rejected', reason = 'stopped' WHERE recipient_id = ? AND state IN ('queued','delivered')").run(builder.id);
    };
    expect((await h.tool(b, 'square_inbox')).items).toEqual([]);
  });
});
