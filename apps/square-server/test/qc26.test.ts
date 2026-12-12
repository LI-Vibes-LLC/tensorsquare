import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC26: the second B9 round.

let h: Harness;
let builder: { id: string; key: string };
let sender: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: string[] = [];

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  sender = await h.addAgent({ name: 'Sender', vendor: 'openai' });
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

const rules = async (extra: Record<string, string>[]) =>
  h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }, ...extra] });

describe('QC26', () => {
  it('QC26-5: a message the agent may not read wakes nothing', async () => {
    await rules([{ effect: 'deny', action: 'thread.read', target: sender.id }]);
    await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'hidden from you' });
    await h.worker.network();
    expect(got).toHaveLength(0);
  });

  it('QC26-2: a wake is in history before it goes, and its outcome after', async () => {
    await rules([]);
    await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'hello' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    const types = h.sq.journal.list({ limit: 20 }).map((e) => e.type);
    expect(types).toContain('wake.sending');
    expect(types).toContain('wake.result');
  });

  it('QC26-6: a malformed escape in the address is refused', async () => {
    await rules([]);
    expect((await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: `${rxUrl}?k=tsak%5F${'a'.repeat(43)}&x=%` })).error).toBe('INVALID_REQUEST');
  });

  it('QC26-7: a deny ends the subscription; allowed again, the agent subscribes again', async () => {
    await rules([]);
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_wake_subscribe', { url: rxUrl });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'one' });
    await rules([{ effect: 'deny', action: 'wake.subscribe', target: '*' }]);
    await h.worker.network();
    await rules([]);
    expect((await h.tool(b, 'square_wake_list')).subscriptions).toEqual([]);
    expect(got).toHaveLength(0);
  });

  it('QC26-8: an app whose name or callback carries a credential is refused', async () => {
    await h.api('PUT', '/api/v1/apps', { enabled: true });
    const reg = async (body: Record<string, unknown>) => (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    expect(await reg({ client_name: builder.key, redirect_uris: ['http://127.0.0.1:9/cb'] })).toBe(400);
    expect(await reg({ client_name: 'x', redirect_uris: [`http://127.0.0.1:9/cb?k=${builder.key}`] })).toBe(400);
  });
});
