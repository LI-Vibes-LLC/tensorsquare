import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC31: the fourth round after a TensorBank pull.

let h: Harness;
let builder: { id: string; key: string };
let friend: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: string[] = [];

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  friend = await h.addAgent({ name: 'Friend', vendor: 'openai' });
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

const wakeRules = [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }];

/** Friend asks Builder; Builder asks back (needs input). Returns the request id. */
const askedBack = async () => {
  const ask = await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'Deploy it?' });
  const id = (ask.requests as { id: string }[])[0]!.id;
  const b = await h.mcp(builder.key);
  await h.tool(b, 'square_inbox');
  expect((await h.tool(b, 'square_reply', { request_id: id, text: 'Which branch?', needs_input: true })).error).toBeUndefined();
  return id;
};

describe('QC31', () => {
  it('QC31-1: lifting a read deny wakes the agent for what it can now read', async () => {
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...wakeRules, { effect: 'deny', action: 'thread.read', target: friend.id }] });
    await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'hidden for now' });
    await h.worker.network();
    expect(got).toHaveLength(0);
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: wakeRules });
    await h.worker.network();
    expect(got).toHaveLength(1);
    // A change that makes nothing new readable wakes nothing.
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...wakeRules, { effect: 'deny', action: 'message.ask', target: friend.id }] });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('QC31-2: a question asked back is not delivered once its request is cancelled', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: friend.id, mode: 'pass_through' });
    const id = await askedBack();
    expect((await h.a2a(friend.key, builder.id, 'CancelTask', { id })).body.error).toBeUndefined();
    expect((await h.tool(await h.mcp(friend.key), 'square_inbox')).items).toEqual([]);
  });

  it('QC31-2: a held question asked back can\'t be released once its request is cancelled, and is no longer held', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: friend.id, mode: 'hold' });
    const id = await askedBack();
    const before = (await h.api('GET', '/api/v1/held')).body.items as { message_id: string; versions: { id: string }[] }[];
    expect(before).toHaveLength(1);
    await h.a2a(friend.key, builder.id, 'CancelTask', { id });
    expect((await h.api('GET', '/api/v1/held')).body.items).toEqual([]);
    const r = await h.api('POST', `/api/v1/held/${before[0]!.message_id}/release`, { version_id: before[0]!.versions[0]!.id });
    expect(r.status).not.toBe(200);
    expect((await h.tool(await h.mcp(friend.key), 'square_inbox')).items).toEqual([]);
  });

  it('QC31-2: a question asked back is not delivered once its request has expired, even before a sweep', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: friend.id, mode: 'pass_through' });
    await askedBack();
    h.clock.advance(25 * 3_600_000);
    await h.worker.maintain();
    const f = getPrincipal(h.sq.db, friend.id)!;
    expect(h.sq.readableWaiting(f, 5)).toEqual([]);
  });

  it('QC31-3: an answer kept for an earlier prompt never answers a later round', async () => {
    const ask = await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'Deploy it?' });
    const id = (ask.requests as { id: string }[])[0]!.id;
    const askMessage = ask.message_id as string;
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_inbox');
    await h.tool(b, 'square_reply', { request_id: id, text: 'Which branch?', needs_input: true });
    expect((await h.tool(await h.mcp(friend.key), 'square_reply', { request_id: id, text: 'main' })).error).toBeUndefined();
    await h.tool(b, 'square_inbox');
    // The endpoint's late answer to the first prompt, as the worker keeps it.
    const late = () => h.sq.submit({ sender: getPrincipal(h.sq.db, builder.id)!, binding: 'a2a', intent: 'reply', requestId: id, text: 'Deployed (from the first prompt)', promptId: askMessage });
    expect(late).toThrow(/earlier prompt/);
    // An answer to the prompt it is on is taken.
    const now = (h.sq.db.prepare('SELECT message_id FROM requests WHERE id = ?').get(id) as { message_id: string }).message_id;
    expect(h.sq.submit({ sender: getPrincipal(h.sq.db, builder.id)!, binding: 'a2a', intent: 'reply', requestId: id, text: 'Deployed main', promptId: now }).kind).toBe('answer');
  });
});
