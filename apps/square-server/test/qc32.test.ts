import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { queueWakes, sendWakes } from '../src/wake/wake.js';
import { harness, type Harness } from './helpers.js';

// QC32: the last of five rounds after a TensorBank pull.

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

describe('QC32', () => {
  it('QC32-1: a wake dropped because its message was hidden still comes once access returns', async () => {
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: wakeRules });
    await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
    await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'hidden while its wake waits' });
    expect(queueWakes(h.sq)).toBe(1);
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...wakeRules, { effect: 'deny', action: 'thread.read', target: friend.id }] });
    await sendWakes(h.sq);
    expect(got).toHaveLength(0);
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: wakeRules });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('QC32-3: a kept answer whose prompt is unknown is refused, never offered to the request', async () => {
    const ask = await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'Deploy it?' });
    const id = (ask.requests as { id: string }[])[0]!.id;
    await h.tool(await h.mcp(builder.key), 'square_inbox');
    h.sq.db
      .prepare('INSERT INTO agent_responses (id, request_id, recipient_id, idempotency_key, text, credentials, needs_input, decline, next_attempt_ms, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?)')
      .run(randomUUID(), id, builder.id, `a2a-answer:${id}:7`, 'from an older round', new Date(h.clock.now()).toISOString());
    await h.worker.network();
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(id) as { state: string }).state).not.toBe('answered');
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM agent_responses').get() as { n: number }).n).toBe(0);
  });

  it('QC32-4: an A2A task read never hands over a question asked back once its request has expired', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: builder.id, to_id: friend.id, mode: 'pass_through' });
    const ask = await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'Deploy it?' });
    const id = (ask.requests as { id: string }[])[0]!.id;
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_inbox');
    await h.tool(b, 'square_reply', { request_id: id, text: 'Which branch?', needs_input: true });
    h.clock.advance(25 * 3_600_000);
    await h.worker.maintain();
    const t = await h.a2a(friend.key, builder.id, 'GetTask', { id });
    expect(t.body.error).toBeUndefined();
    expect(t.body.result?.id).toBe(id);
    expect(JSON.stringify(t.body)).not.toContain('Which branch?');
    expect(t.body.result?.status?.state).not.toBe('TASK_STATE_INPUT_REQUIRED');
  });

  it('QC32-5: a filtered task listing never consumes an answer it doesn\'t return', async () => {
    const ask = await h.tool(await h.mcp(friend.key), 'square_ask', { to: ['Builder'], text: 'Deploy it?' });
    const id = (ask.requests as { id: string }[])[0]!.id;
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_inbox');
    await h.tool(b, 'square_reply', { request_id: id, text: 'Deployed.' });
    const list = await h.a2a(friend.key, builder.id, 'ListTasks', { status: 'TASK_STATE_WORKING' });
    expect(list.body.result?.tasks).toEqual([]);
    const items = (await h.tool(await h.mcp(friend.key), 'square_inbox')).items as { text: string }[];
    expect(items.map((i) => i.text)).toEqual(['Deployed.']);
  });

  it('QC32-6: an agent pages back through a conversation longer than one page', async () => {
    const f = await h.mcp(friend.key);
    const first = await h.tool(f, 'square_ask', { to: ['Builder'], text: 'one' });
    const thread = first.thread_id as string;
    await h.tool(f, 'square_ask', { to: ['Builder'], text: 'two', thread_id: thread });
    await h.tool(f, 'square_ask', { to: ['Builder'], text: 'three', thread_id: thread });
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_inbox');
    const page = await h.tool(b, 'square_thread_read', { thread_id: thread, limit: 2 });
    expect((page.messages as { text: string }[]).map((m) => m.text)).toEqual(['two', 'three']);
    expect(typeof page.earlier).toBe('string');
    const back = await h.tool(b, 'square_thread_read', { thread_id: thread, limit: 2, before: page.earlier as string });
    expect((back.messages as { text: string }[]).map((m) => m.text)).toEqual(['one']);
    expect(back.earlier).toBeNull();
  });
});
