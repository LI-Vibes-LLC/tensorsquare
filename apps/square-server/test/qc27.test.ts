import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC27: the third B9 round.

let h: Harness;
let builder: { id: string; key: string };
let friend: { id: string; key: string };
let hidden: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: string[] = [];

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  friend = await h.addAgent({ name: 'Friend', vendor: 'openai' });
  hidden = await h.addAgent({ name: 'Hidden', vendor: 'openai' });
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

const subscribe = async (extra: Record<string, string>[] = []) => {
  await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }, ...extra] });
  await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
};

describe('QC27', () => {
  it('QC27-2: with something readable left unread, activity it may not read wakes nothing more', async () => {
    await subscribe([{ effect: 'deny', action: 'thread.read', target: hidden.id }]);
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'readable' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    const x = await h.mcp(hidden.key);
    for (let i = 0; i < 3; i++) {
      await h.tool(x, 'square_ask', { to: ['Builder'], text: `hidden ${i}` });
      await h.worker.network();
    }
    expect(got).toHaveLength(1);
    // Something new it can read does wake it.
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'readable too' });
    await h.worker.network();
    expect(got).toHaveLength(2);
  });

  it('QC27-3: a copy that now needs your review wakes nothing', async () => {
    await subscribe();
    await h.api('PUT', '/api/v1/mediation', { from_id: friend.id, to_id: builder.id, mode: 'pass_through' });
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'queued, then held' });
    await h.api('PUT', '/api/v1/mediation', { from_id: friend.id, to_id: builder.id, mode: 'hold' });
    await h.worker.network();
    expect(got).toHaveLength(0);
  });
});
