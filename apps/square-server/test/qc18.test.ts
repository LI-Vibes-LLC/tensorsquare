import express from 'express';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC18: the last B6 round.

const TOKEN = 'canary-api-token-0123456789abcdef';
let h: Harness;
let srv: http.Server;
let base: string;
let privateHits = 0;
let docsHits = 0;
let agent: { id: string; key: string };
let f: Client;

beforeEach(async () => {
  privateHits = 0;
  docsHits = 0;
  const app = express();
  app.post('/api/docs', express.json(), (_req, res) => (docsHits++, res).status(201).set('location', '/api/docs/%2e%2e%2fprivate').json({ ok: true }));
  app.use('/api/private', (_req, res) => {
    privateHits++;
    res.json({ secret: true });
  });
  app.use((req, res, next) => {
    if (/%2e%2e/i.test(req.url)) privateHits++;
    next();
  });
  app.put('/api/flaky/1', express.json(), (_req, res) => res.json({ ok: true }));
  app.get('/api/flaky/1', (_req, res) => res.status(500).json({ error: 'down' }));
  srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  h = await harness();
  agent = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
  f = await h.mcp(agent.key);
});

afterEach(async () => {
  await h.close();
  await new Promise((r) => srv.close(r));
});

const entry = async (id: string, value: string) => {
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'auth' });
  return h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value });
};
const api = async () => {
  const r = await h.api('POST', '/api/v1/connections', { provider: 'api', name: 'API', config: { base_url: `${base}/api`, targets: [{ name: 'docs', path_prefix: '/docs', writable: true }, { name: 'flaky', path_prefix: '/flaky', writable: true }] }, capabilities: { read: 'on', write: 'held' }, agents: [agent.id] });
  const id = (r.body.connection as { id: string }).id;
  expect((await entry(id, `Bearer ${TOKEN}`)).status).toBe(200);
  await h.api('POST', `/api/v1/connections/${id}/test`);
  return id;
};
const approveFirst = async () => {
  const e = ((await h.api('GET', '/api/v1/today')).body.held_effects as { id: string; args_hash: string }[])[0]!;
  return (await h.api('POST', `/api/v1/effects/${e.id}/decide`, { approve: true, args_hash: e.args_hash })).body.effect as { id: string; status: string; receipt: Record<string, unknown> };
};

describe('QC18', () => {
  it('QC18-2: a POST’s Location with encoded traversal is not read back', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'POST', path: '/docs', body: { a: 1 } } });
    const out = await approveFirst();
    expect(out.status).toBe('unknown');
    expect(privateHits).toBe(0);
  });

  it('QC18-8: a readback that fails is "not checked", never a match', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'flaky', method: 'PUT', path: '/flaky/1', body: {} } });
    const out = await approveFirst();
    expect(out.status).toBe('unknown');
    expect(out.receipt.postcondition).toBe('not_checked');
  });

  it('QC18-3: disconnecting an agent moves the connection’s revision on', async () => {
    const id = await api();
    const rev = ((await h.api('GET', `/api/v1/connections/${id}`)).body.connection as { rev: number }).rev;
    await h.api('POST', `/api/v1/agents/${agent.id}/disconnect`);
    expect((await h.api('PATCH', `/api/v1/connections/${id}`, { expected_rev: rev, agents: [agent.id] })).status).toBe(409);
  });

  it('QC18-6: replacing an agent’s rules from an older revision is refused', async () => {
    const rev = await h.rulesRev(agent.id);
    expect((await h.api('PATCH', `/api/v1/agents/${agent.id}`, { rules_rev: rev, rules: [{ effect: 'deny', action: 'message.ask', target: '*' }] })).status).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${agent.id}`, { rules_rev: rev, rules: [{ effect: 'allow', action: '*', target: 'kind:agent' }] })).status).toBe(409);
    expect((await h.api('PATCH', `/api/v1/agents/${agent.id}`, { rules: [] })).status).toBe(409);
  });

  it('QC18-10: a credential too short to be scrubbed is refused', async () => {
    const r = await h.api('POST', '/api/v1/connections', { provider: 'api', name: 'API', config: { base_url: `${base}/api`, targets: [{ name: 'docs', path_prefix: '/docs', writable: false }] }, capabilities: { read: 'on' }, agents: [agent.id] });
    const id = (r.body.connection as { id: string }).id;
    expect((await entry(id, 'Bearer abcdefg')).status).toBe(400);
    expect((await entry(id, `Basic ${Buffer.from('user:short').toString('base64')}`)).status).toBe(400);
  });

  it('QC18-9: reading a change’s state waits while the Square is paused', async () => {
    const id = await api();
    const out = await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'POST', path: '/docs', body: { a: 1 } } });
    await h.api('POST', '/api/v1/pause', { paused: true });
    expect((await h.tool(f, 'square_effect', { effect_id: out.effect_id })).error).toBe('PAUSED');
  });

  it('QC18-5: two tasks of one request are both queued for cancellation', async () => {
    const reqId = 'req_00000000000000000000000000';
    const now = new Date().toISOString();
    const ins = h.sq.db.prepare('INSERT OR IGNORE INTO remote_cancellations (request_id, remote_task_id, url, principal_id, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run(reqId, 'task-a', 'https://old.example/a2a', agent.id, 'x', now);
    ins.run(reqId, 'task-b', 'https://new.example/a2a', agent.id, 'x', now);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM remote_cancellations WHERE request_id = ?').get(reqId) as { n: number }).n).toBe(2);
  });
});

describe('QC73: an approval waits on its session', () => {
  it('QC73-1: signed out while the approved change waited for custody, it is not sent', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'POST', path: '/docs', body: { a: 1 } } });
    const e = ((await h.api('GET', '/api/v1/today')).body.held_effects as { id: string; args_hash: string }[])[0]!;
    let unblock!: () => void;
    const put = h.sq.journal.custody.putSegment.bind(h.sq.journal.custody);
    h.sq.journal.custody.putSegment = async (o) => {
      await new Promise<void>((r) => (unblock = r));
      return put(o);
    };
    const decided = h.api('POST', `/api/v1/effects/${e.id}/decide`, { approve: true, args_hash: e.args_hash });
    await new Promise((r) => setTimeout(r, 100));
    h.sq.db.prepare('DELETE FROM sessions').run();
    h.sq.journal.custody.putSegment = put;
    unblock();
    // Signed out, its answer is 401 (QC75-3); the change itself was canceled, not sent.
    expect((await decided).status).toBe(401);
    expect((h.sq.db.prepare('SELECT status FROM effects WHERE id = ?').get(e.id) as { status: string }).status).toBe('canceled');
    expect(docsHits).toBe(0);
  });
});
