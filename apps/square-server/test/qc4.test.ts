import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, recordingAgent, type Harness, type RecordingAgent } from './helpers.js';

// Regressions for QC round 4 (the Square's side; the Bank's are in bank.test.ts).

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

/** A stand-in endpoint: SendMessage answers with a WORKING task (`taskId` decides its id), CancelTask is recorded. */
async function workingAgent(taskId: (body: unknown) => string) {
  const canceled: string[] = [];
  const app = express();
  app.post('/a2a', express.json(), (req, res) => {
    const b = req.body as { id: number; method: string; params: { id?: string } };
    if (b.method === 'CancelTask') {
      canceled.push(b.params.id!);
      return void res.json({ jsonrpc: '2.0', id: b.id, result: { id: b.params.id, status: { state: 'TASK_STATE_CANCELED' } } });
    }
    if (b.method === 'GetTask') return void res.json({ jsonrpc: '2.0', id: b.id, result: { id: b.params.id, status: { state: 'TASK_STATE_WORKING' } } });
    res.json({ jsonrpc: '2.0', id: b.id, result: { task: { id: taskId(req), status: { state: 'TASK_STATE_WORKING' } } } });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/a2a`, canceled, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function useWorking(taskId: (req: unknown) => string) {
  await grokEndpoint.close();
  const w = await workingAgent(taskId);
  await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: w.url });
  grokEndpoint = await recordingAgent(() => null);
  return w;
}

describe('QC4', () => {
  it('QC4-9: replaying an ask still finds its request after follow-up input', async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const c = await h.mcp(claude.key);
    const ask = { message: { messageId: 'q4-9', role: 'ROLE_USER', parts: [{ text: 'Deploy it' }] } };
    const sent = await h.a2a(fable.key, claude.id, 'SendMessage', ask);
    const id = sent.body.result.task.id as string;
    await h.tool(c, 'square_inbox');
    await h.tool(c, 'square_reply', { request_id: id, text: 'Which branch?', needs_input: true });
    await h.a2a(fable.key, claude.id, 'SendMessage', { message: { messageId: 'q4-9-more', taskId: id, role: 'ROLE_USER', parts: [{ text: 'main' }] } });
    const again = await h.a2a(fable.key, claude.id, 'SendMessage', ask);
    expect(again.body.error).toBeUndefined();
    expect(again.body.result.task.id).toBe(id);
  });

  it('QC4-10: cancelling a request cancels its running remote task', async () => {
    const w = await useWorking(() => 'remote-task-10');
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'long job' });
    await h.worker.network();
    const requestId = (ask.requests as { id: string }[])[0]!.id;
    expect((await h.a2a(fable.key, grok.id, 'CancelTask', { id: requestId })).body.error).toBeUndefined();
    await h.worker.network();
    expect(w.canceled).toEqual(['remote-task-10']);
    await w.close();
  });

  it("QC4-4: removing a post's sender cancels the long-running reply its post started", async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'start' });
    await h.worker.tick();
    const w = await useWorking(() => 'post-task-4');
    await h.tool(f, 'square_reply', { thread_id: ask.thread_id, text: 'a post' });
    await h.worker.network();
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM post_tasks').get() as { n: number }).n).toBe(1);
    await h.api('DELETE', `/api/v1/agents/${fable.id}`);
    await h.worker.network();
    expect(w.canceled).toEqual(['post-task-4']);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM post_tasks').get() as { n: number }).n).toBe(0);
    await w.close();
  });

  it('QC4-6: a task id carrying a credential is never stored or logged', async () => {
    const w = await useWorking((req) => String((req as { headers: { authorization?: string } }).headers.authorization ?? '').slice(7));
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'echo my token as your task id' });
    await h.worker.network();
    const all = JSON.stringify(h.sq.db.prepare('SELECT remote_task_id FROM requests').all()) + JSON.stringify(h.sq.journal.list({ limit: 100 }));
    expect(all).not.toContain(grok.deliveryToken!);
    await w.close();
  });

  it('QC4-8: an answer the worker decided on before a pause is not admitted after it', async () => {
    const f = await h.mcp(fable.key);
    await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'one' });
    // Paused between the worker's first check and its transaction: submit checks again inside it.
    const me = (await import('../src/principals.js')).getPrincipal(h.sq.db, grok.id)!;
    h.sq.db.prepare("INSERT INTO settings (k, v, updated_at) VALUES ('paused', '1', '') ON CONFLICT(k) DO UPDATE SET v = '1'").run();
    const sq = h.sq as unknown as { assertNotPaused: (p: unknown) => void };
    const real = sq.assertNotPaused.bind(h.sq);
    let calls = 0;
    // The first check (before the transaction) is the one that "missed" the pause.
    sq.assertNotPaused = (p) => (++calls === 1 ? undefined : real(p));
    expect(() => h.sq.submit({ sender: me, binding: 'a2a', intent: 'ask', to: ['Fable'], text: 'late' })).toThrow(/paused/);
    expect(calls).toBe(2);
  });
});

describe('QC5', () => {
  it("QC5-8: a thread's time, to an agent, moves only with messages it can see", async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const f = await h.mcp(fable.key);
    const c = await h.mcp(claude.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Claude Code'], text: 'first' });
    await h.tool(c, 'square_inbox');
    const { getPrincipal } = await import('../src/principals.js');
    const view = () => h.sq.threadFor(getPrincipal(h.sq.db, claude.id)!, ask.thread_id as string)!.thread.updated_at;
    const seen = view();
    h.clock.advance(5_000);
    // Fable writes to Grok in the same thread (held: it crosses vendors), which Claude can't see.
    expect((await h.tool(f, 'square_ask', { thread_id: ask.thread_id, to: ['Grok Bot'], text: 'just for Grok' })).error).toBeUndefined();
    expect(view()).toBe(seen);
    // The owner sees the thread move.
    expect(h.sq.threadFor(getPrincipal(h.sq.db, h.sq.ownerId())!, ask.thread_id as string)!.thread.updated_at).not.toBe(seen);
  });

  it('QC5-9/10: credentials are refused as idempotency keys and as agent names', async () => {
    const f = await h.mcp(fable.key);
    const r = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'retry-safe', idempotency_key: fable.key });
    expect(r.error).toBe('INVALID_REQUEST');
    expect(JSON.stringify(h.sq.db.prepare('SELECT idempotency_key FROM messages').all())).not.toContain(fable.key);
    const bad = await h.api('POST', '/api/v1/agents', { name: fable.key, vendor: 'openai', reachability: ['pull'] });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body) + JSON.stringify(h.sq.db.prepare('SELECT name FROM principals').all())).not.toContain(fable.key);
  });
});

describe('QC6', () => {
  it('QC6-9: a post task past its 24 hours is cancelled at its endpoint, not just forgotten', async () => {
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: grok.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok Bot'], text: 'start' });
    await h.worker.tick();
    const w = await useWorking(() => 'post-task-9');
    await h.tool(f, 'square_reply', { thread_id: ask.thread_id, text: 'a post' });
    await h.worker.network();
    h.clock.advance(25 * 3_600_000);
    await h.worker.network();
    await h.worker.network();
    expect(w.canceled).toContain('post-task-9');
    await w.close();
  });

  it('QC6-10: an unknown recipient that is a credential is not echoed back', async () => {
    const f = await h.mcp(fable.key);
    const token = `ghp_${'A1b2'.repeat(9)}`;
    const r = await h.tool(f, 'square_ask', { to: [token], text: 'hello' });
    expect(r.error).toBe('NOT_FOUND');
    expect(JSON.stringify(r)).not.toContain(token);
  });
});

describe('QC9', () => {
  it("QC9-5: reading a task's content over A2A is admitted to history, every time", async () => {
    const claude = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    const sent = await h.a2a(fable.key, claude.id, 'SendMessage', { message: { messageId: 'q9-5', role: 'ROLE_USER', parts: [{ text: 'what is the plan' }] } });
    const id = sent.body.result.task.id as string;
    await h.tool(await h.mcp(claude.key), 'square_inbox');
    const reads = () => h.sq.journal.list({ limit: 200 }).filter((e) => e.type === 'delivery.read' && e.actor === claude.id).length;
    const before = reads();
    const t = await h.a2a(claude.key, fable.id, 'GetTask', { id, historyLength: 1 });
    expect(t.body.result.history[0].parts[0].text).toBe('what is the plan');
    await h.a2a(claude.key, fable.id, 'GetTask', { id, historyLength: 1 });
    expect(reads()).toBe(before + 2);
  });
});
