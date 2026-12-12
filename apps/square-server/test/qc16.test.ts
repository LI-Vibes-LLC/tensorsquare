import express from 'express';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reconcileEffects } from '../src/connections/connections.js';
import { harness, type Harness } from './helpers.js';

// QC16: the first B6 round.

const TOKEN = 'canary-api-token-0123456789abcdef';
let h: Harness;
let srv: http.Server;
let base: string;
let writes = 0;
let doc = { title: 'one', v: 1 };
let agent: { id: string; key: string };
let f: Client;

beforeEach(async () => {
  writes = 0;
  doc = { title: 'one', v: 1 };
  const app = express();
  const authed = (req: express.Request) => req.get('authorization') === `Bearer ${TOKEN}`;
  app.get('/api/docs/1', (req, res) => (authed(req) ? res.set('etag', `"v${doc.v}"`).json({ title: doc.title }) : res.status(401).end()));
  app.put('/api/docs/1', express.json(), (req, res) => {
    if (req.get('if-match') && req.get('if-match') !== `"v${doc.v}"`) return void res.status(412).end();
    writes++;
    doc = { title: (req.body as { title: string }).title, v: doc.v + 1 };
    res.json({ ok: true });
  });
  // No ETag at all.
  app.get('/api/plain/1', (_req, res) => res.json({ title: doc.title }));
  app.put('/api/plain/1', express.json(), (_req, res) => {
    writes++;
    res.json({ ok: true });
  });
  // Echoes the bare token in an ETag and in the body.
  app.get('/api/echo', (req, res) => res.set('etag', `"${(req.get('authorization') ?? '').slice(7)}"`).json({ token: (req.get('authorization') ?? '').slice(7) }));
  app.post('/api/items', express.json(), (_req, res) => res.status(202).json({ queued: true }));
  app.get('/api/private', (_req, res) => res.json({ secret: 'outside the target' }));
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

const enter = async (id: string, name: string, value: string) => {
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name });
  const token = new URL(link.body.url as string).hash.slice(1);
  expect((await h.api('POST', '/api/v1/secret-entry', { token, value })).status).toBe(200);
};

const api = async (targets = [{ name: 'docs', path_prefix: '/docs', writable: true }, { name: 'plain', path_prefix: '/plain', writable: true }, { name: 'echo', path_prefix: '/echo', writable: false }, { name: 'items', path_prefix: '/items', writable: true }]) => {
  const r = await h.api('POST', '/api/v1/connections', { provider: 'api', name: 'API', config: { base_url: `${base}/api`, targets }, capabilities: { read: 'on', write: 'held' }, agents: [agent.id] });
  const id = (r.body.connection as { id: string }).id;
  await enter(id, 'auth', `Bearer ${TOKEN}`);
  const t = await h.api('POST', `/api/v1/connections/${id}/test`);
  expect((t.body.connection as { status: string }).status, JSON.stringify(t.body)).toBe('connected');
  return id;
};
const held = async () => ((await h.api('GET', '/api/v1/today')).body.held_effects as { id: string; args_hash: string; args: { precondition?: unknown } }[]);
const approve = (e: { id: string; args_hash: string }) => h.api('POST', `/api/v1/effects/${e.id}/decide`, { approve: true, args_hash: e.args_hash });

describe('QC16', () => {
  it('QC16-19 and QC16-2: a "/" target qualifies; encoded dot segments never leave a target', async () => {
    const id = await api([{ name: 'docs', path_prefix: '/docs', writable: true }, { name: 'all', path_prefix: '/', writable: false }]);
    for (const path of ['/docs/%2e%2e/private', '/docs/%2E%2E/private', '/docs/..%2fprivate', '/docs/%2fprivate']) {
      expect((await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'docs', path } })).error, path).toBe('INVALID_REQUEST');
    }
  });

  it('QC16-7 and QC16-8: a bare token echoed in a header or body never reaches the agent', async () => {
    const id = await api();
    const r = await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'echo', path: '/echo' } });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('QC16-3: an approval runs only against the target as it is now', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'two' } } });
    const e = (await held())[0]!;
    await h.api('PATCH', `/api/v1/connections/${id}`, { expected_rev: ((await h.api('GET', `/api/v1/connections/${id}`)).body.connection as { rev: number }).rev, config: { base_url: `${base}/api`, targets: [{ name: 'docs', path_prefix: '/docs', writable: false }] } });
    expect((await approve(e)).status).toBe(409);
    expect(writes).toBe(0);
  });

  it('QC16-4: a stale change becomes a new revision: the old approval no longer runs it', async () => {
    const id = await api();
    const read = await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'docs', path: '/docs/1' } });
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'mine' }, precondition: { etag: read.etag } } });
    const e = (await held())[0]!;
    doc = { title: 'theirs', v: 2 };
    expect((await approve(e)).body.effect).toMatchObject({ status: 'held' });
    // The original approval (its hash) no longer matches.
    expect((await approve(e)).status).toBe(409);
    const now = (await held())[0]!;
    expect(now.args_hash).not.toBe(e.args_hash);
    expect(now.args.precondition).toMatchObject({ etag: '"v2"' });
    expect((await approve(now)).body.effect).toMatchObject({ status: 'done' });
    expect(writes).toBe(1);
  });

  it('QC16-5 and QC16-6: a guarded change to an API without ETags is refused, never written unguarded', async () => {
    const id = await api();
    const read = await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'plain', path: '/plain/1' } });
    expect(read.sha256, JSON.stringify(read)).toMatch(/^[0-9a-f]{64}$/);
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'plain', method: 'PUT', path: '/plain/1', body: { title: 'x' }, precondition: { sha256: read.sha256 } } });
    expect((await approve((await held())[0]!)).body.effect).toMatchObject({ status: 'failed' });
    expect(writes).toBe(0);
  });

  it('QC16-20: a POST the Square can’t read back is unknown, not done', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'items', method: 'POST', path: '/items', body: { a: 1 } } });
    expect((await approve((await held())[0]!)).body.effect).toMatchObject({ status: 'unknown' });
  });

  it('QC16-10: a change carrying a credential is refused', async () => {
    const id = await api();
    const r = await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: agent.key } } });
    expect(r.error).toBe('INVALID_REQUEST');
  });

  it('QC16-16: disabling an agent cancels its held changes and its credential requests, for good', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'x' } } });
    await h.tool(f, 'square_need_credential', { connection: id, name: 'auth', why: 'rotate' });
    await h.api('PATCH', `/api/v1/agents/${agent.id}`, { status: 'disabled' });
    await h.api('PATCH', `/api/v1/agents/${agent.id}`, { status: 'active' });
    expect(await held()).toHaveLength(0);
    expect(((await h.api('GET', '/api/v1/today')).body.secret_requests as unknown[]).length).toBe(0);
  });

  it('QC16-18: a change left executing is reconciled as unknown, never run again', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'PUT', path: '/docs/1', body: { title: 'x' } } });
    const e = (await held())[0]!;
    h.sq.db.prepare("UPDATE effects SET status = 'executing', decided_by = 'x', updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(e.id);
    expect(reconcileEffects(h.sq)).toBe(1);
    expect((h.sq.db.prepare('SELECT status FROM effects WHERE id = ?').get(e.id) as { status: string }).status).toBe('unknown');
  });

  it('QC16-13: the prompt counts against the day’s token budget', async () => {
    const r = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'M', config: { base_url: `${base}/v1`, models: ['m1'], budget: { calls_per_day: 10, tokens_per_day: 1000, max_tokens_per_call: 16 } }, capabilities: { call: 'on' }, agents: [agent.id] });
    const id = (r.body.connection as { id: string }).id;
    h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
    const big = 'x'.repeat(5000);
    expect((await h.tool(f, 'square_use', { connection: id, op: 'model.call', args: { model: 'm1', max_tokens: 1, messages: [{ role: 'user', content: big }] } })).error).toBe('PAYLOAD_TOO_LARGE');
  });
});
