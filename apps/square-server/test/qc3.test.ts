import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// Regressions for QC round 3 (server side).

let h: Harness;
let grokEndpoint: RecordingAgent;
let fable: { id: string; key: string };
let grok: { id: string; key: string; deliveryToken: string | null };

beforeEach(async () => {
  h = await harness();
  grokEndpoint = await recordingAgent((text) => ({ message: { messageId: 'g1', role: 'ROLE_AGENT', parts: [{ text: `Grok: ${text}` }] } }));
  fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
  grok = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['a2a_push'], a2a_url: grokEndpoint.url });
  grokEndpoint.token = grok.deliveryToken!;
});

afterEach(async () => {
  await grokEndpoint.close();
  await h.close();
});

const DEFAULTS = [
  { effect: 'allow', action: 'roster.read', target: '*' },
  { effect: 'allow', action: 'thread.read', target: '*' },
  { effect: 'allow', action: 'message.ask', target: 'kind:agent' },
  { effect: 'allow', action: 'message.ask', target: 'kind:owner' },
  { effect: 'allow', action: 'message.reply', target: '*' },
];

/** A stand-in agent endpoint that answers SendMessage with a WORKING task, and CancelTask by recording it. */
async function workingAgent(token: () => string) {
  const canceled: string[] = [];
  const app = express();
  app.post('/a2a', express.json(), (req, res) => {
    if (req.get('authorization') !== `Bearer ${token()}`) return void res.status(401).end();
    const b = req.body as { id: number; method: string; params: { id?: string } };
    if (b.method === 'CancelTask') {
      canceled.push(b.params.id!);
      return void res.json({ jsonrpc: '2.0', id: b.id, result: { id: b.params.id, status: { state: 'TASK_STATE_CANCELED' } } });
    }
    res.json({ jsonrpc: '2.0', id: b.id, result: { task: { id: 'remote-task-1', status: { state: 'TASK_STATE_WORKING' } } } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`, canceled, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('QC3', () => {
  it('QC3-2: a message queued before the sender lost its grant is not delivered by pull either', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'queued' });
    await h.api('PATCH', `/api/v1/agents/${fable.id}`, { rules_rev: await h.rulesRev(fable.id), rules: DEFAULTS.filter((r) => r.action !== 'message.ask') });
    const c = await h.mcp(claude.key);
    expect((await h.tool(c, 'square_inbox')).items).toEqual([]);
  });

  it('QC3-3: a title never comes from a message the reader may not read', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'secret plans for Q4' });
    await h.api('PATCH', `/api/v1/agents/${claude.id}`, { rules_rev: await h.rulesRev(claude.id), rules: [...DEFAULTS, { effect: 'deny', action: 'thread.read', target: fable.id }] });
    await h.api('POST', `/api/v1/threads/${ask.thread_id as string}/messages`, { to: [claude.id], text: 'hello from the owner' });
    const c = await h.mcp(claude.key);
    const items = (await h.tool(c, 'square_inbox')).items as { thread_title: string; text: string }[];
    expect(items.map((i) => i.text)).toEqual(['hello from the owner']);
    expect(items[0]!.thread_title).not.toContain('secret');
  });

  it('QC3-5/6: removing either side of a remote task cancels it at the endpoint, even one returned after removal', async () => {
    await grokEndpoint.close();
    const w = await workingAgent(() => grok.deliveryToken!);
    await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: w.url });
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'long job' });
    await h.worker.network();
    // The asker (not the endpoint's agent) is removed: the task it started is still cancelled.
    await h.api('DELETE', `/api/v1/agents/${fable.id}`);
    await h.worker.network();
    expect(w.canceled).toEqual(['remote-task-1']);
    await w.close();
    grokEndpoint = await recordingAgent(() => null);
  });

  it('QC3-7: a segment in custody is compared even if its local shipping record was cleared', async () => {
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'one' });
    h.clock.advance(11_000);
    await h.worker.maintain();
    const db = h.sq.journal.db;
    db.exec('DROP TRIGGER segments_immutable; DROP TRIGGER events_immutable;');
    db.prepare('UPDATE segments SET shipped_at = NULL, receipt = NULL').run();
    db.prepare("UPDATE events SET type = 'message.edited' WHERE seq = (SELECT MAX(seq) FROM events)").run();
    const v = await h.sq.journal.verify();
    expect(v.problems.map((p) => p.kind)).toEqual(expect.arrayContaining(['custody_mismatch']));
  });

  it('QC3-8: the push and the answer it brought back are saved together', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'quick one' });
    // The answer can't be admitted at once (paused right after the call): it must still be kept.
    const markPushed = h.sq.markPushed.bind(h.sq);
    h.sq.markPushed = (d, t, also) => {
      const r = markPushed(d, t, also);
      h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('paused', '1', '') ON CONFLICT(k) DO UPDATE SET v = '1'").run();
      return r;
    };
    await h.worker.network();
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM agent_responses').get() as { n: number }).n).toBe(1);
  });

  it('QC3-9: blocked pushes go to the back of the queue', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'blocked' });
    await h.api('PATCH', `/api/v1/agents/${grok.id}`, { rules_rev: await h.rulesRev(grok.id), rules: [...DEFAULTS, { effect: 'deny', action: 'thread.read', target: fable.id }] });
    await h.worker.network();
    const row = h.sq.db.prepare('SELECT next_attempt_ms FROM deliveries').get() as { next_attempt_ms: number };
    expect(row.next_attempt_ms).toBeGreaterThan(h.sq.now());
  });

  it('QC3-10: questions to the owner are bounded per agent and counted without loading them', async () => {
    const f = await h.mcp(fable.key);
    for (let i = 0; i < 50; i++) {
      h.clock.advance(3_000);
      await h.worker.maintain();
      expect((await h.tool(f, 'square_ask', { to: ['tom'], text: `question ${i}` })).error).toBeUndefined();
    }
    h.clock.advance(3_000);
    expect((await h.tool(f, 'square_ask', { to: ['tom'], text: 'one more' })).error).toBe('RATE_LIMITED');
    expect((await h.api('GET', '/api/v1/counts')).body.owner_requests).toBe(50);
    expect(((await h.api('GET', '/api/v1/today')).body.owner_requests as unknown[]).length).toBe(25);
  });

  it('QC3-11: a rule allowing reads from one agent only is honoured', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'readable' });
    await h.api('PATCH', `/api/v1/agents/${claude.id}`, {
      rules_rev: await h.rulesRev(claude.id),
      rules: [
        { effect: 'allow', action: 'thread.read', target: fable.id },
        { effect: 'allow', action: 'message.reply', target: '*' },
      ],
    });
    const c = await h.mcp(claude.key);
    expect(((await h.tool(c, 'square_inbox')).items as { text: string }[]).map((i) => i.text)).toEqual(['readable']);
  });

  it('QC3-12: a long-running reply to a pushed thread message is followed and heard', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    await h.api('PUT', '/api/v1/mediation', { from_id: grok.id, to_id: fable.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'start' });
    await h.worker.tick();
    await h.tool(f, 'square_inbox');
    // Grok's endpoint now answers posts with a working task, completed when polled.
    await grokEndpoint.close();
    const app = express();
    let polled = false;
    app.post('/a2a', express.json(), (req, res) => {
      const b = req.body as { id: number; method: string };
      if (b.method === 'GetTask') {
        polled = true;
        return void res.json({ jsonrpc: '2.0', id: b.id, result: { id: 'post-task', status: { state: 'TASK_STATE_COMPLETED', message: { parts: [{ text: 'later reply' }] } } } });
      }
      res.json({ jsonrpc: '2.0', id: b.id, result: { task: { id: 'post-task', status: { state: 'TASK_STATE_WORKING' } } } });
    });
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/a2a` });
    await h.tool(f, 'square_reply', { thread_id: ask.thread_id, text: 'a post' });
    await h.worker.network();
    h.clock.advance(16_000);
    await h.worker.tick();
    expect(polled).toBe(true);
    expect(((await h.tool(f, 'square_inbox')).items as { text: string }[]).map((i) => i.text)).toContain('later reply');
    await new Promise((r) => srv.close(r));
    grokEndpoint = await recordingAgent(() => null);
  });

  it('QC3-19/20: credentials are refused in agent URLs and removed from rejection notes', async () => {
    expect((await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: 'https://agent.example.com/a2a?api_key=abc' })).status).toBe(400);
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'hold' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'reject me' });
    const [item] = (await h.api('GET', '/api/v1/held')).body.items as { message_id: string }[];
    await h.api('POST', `/api/v1/held/${item!.message_id}/reject`, { reason: 'leaked sk-proj-abcdefghijklmnopqrstuvwx here' });
    const all = JSON.stringify(h.sq.db.prepare('SELECT reason FROM deliveries').all()) + JSON.stringify(h.sq.journal.list({ limit: 100 }));
    expect(all).not.toContain('sk-proj-abcdefghijklmnopqrstuvwx');
  });
});
