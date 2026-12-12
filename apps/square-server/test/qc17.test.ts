import express from 'express';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// QC17: the second B6 round.

const TOKEN = 'canary-api-token-0123456789abcdef';
let h: Harness;
let srv: http.Server;
let base: string;
let privateHits = 0;
let writes = 0;
let agent: { id: string; key: string };
let f: Client;

beforeEach(async () => {
  privateHits = 0;
  writes = 0;
  const app = express();
  // The token with its dashes written as JSON \u escapes.
  app.get('/api/echo', (req, res) => res.type('application/json').send(`{"t":"${(req.get('authorization') ?? '').slice(7).replace(/-/g, '\\u002d')}"}`));
  app.post('/api/docs', express.json(), (_req, res) => res.status(201).set('location', '/api/private/1').json({ ok: true }));
  app.get('/api/private/1', (_req, res) => {
    privateHits++;
    res.json({ secret: true });
  });
  app.get('/api/star/1', (_req, res) => res.set('etag', '*').json({ v: 1 }));
  app.put('/api/star/1', express.json(), (_req, res) => {
    writes++;
    res.json({ ok: true });
  });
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

const api = async () => {
  const r = await h.api('POST', '/api/v1/connections', {
    provider: 'api',
    name: 'API',
    config: { base_url: `${base}/api`, targets: [{ name: 'echo', path_prefix: '/echo', writable: false }, { name: 'docs', path_prefix: '/docs', writable: true }, { name: 'star', path_prefix: '/star', writable: true }] },
    capabilities: { read: 'on', write: 'held' },
    agents: [agent.id],
  });
  const id = (r.body.connection as { id: string }).id;
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'auth' });
  await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: `Bearer ${TOKEN}` });
  await h.api('POST', `/api/v1/connections/${id}/test`);
  return id;
};
const held = async () => (await h.api('GET', '/api/v1/today')).body.held_effects as { id: string; args_hash: string }[];

describe('QC17', () => {
  it('QC17-2: a credential written with JSON escapes is still scrubbed', async () => {
    const id = await api();
    const r = await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'echo', path: '/echo' } });
    expect(r.error).toBeUndefined();
    expect(JSON.stringify(JSON.parse(String(r.body)))).not.toContain(TOKEN);
  });

  it('QC17-8: a read whose arguments carry a credential is refused before anything is sent or logged', async () => {
    const id = await api();
    expect((await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'echo', path: `/echo/${agent.key}` } })).error).toBe('INVALID_REQUEST');
    expect(JSON.stringify(h.sq.journal.list({ limit: 300 }))).not.toContain(agent.key);
  });

  it('QC17-9: a POST’s Location outside its target is not read back with the credential', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'POST', path: '/docs', body: { a: 1 } } });
    const e = (await held())[0]!;
    const out = (await h.api('POST', `/api/v1/effects/${e.id}/decide`, { approve: true, args_hash: e.args_hash })).body.effect as { status: string; receipt: { location_outside_target?: boolean } };
    expect(out.status).toBe('unknown');
    expect(out.receipt.location_outside_target).toBe(true);
    expect(privateHits).toBe(0);
  });

  it('QC17-15: an ETag of "*" doesn’t make a guarded change', async () => {
    const id = await api();
    const read = await h.tool(f, 'square_use', { connection: id, op: 'api.get', args: { target: 'star', path: '/star/1' } });
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'star', method: 'PUT', path: '/star/1', body: { v: 2 }, precondition: { sha256: read.sha256 } } });
    const e = (await held())[0]!;
    expect(((await h.api('POST', `/api/v1/effects/${e.id}/decide`, { approve: true, args_hash: e.args_hash })).body.effect as { status: string }).status).toBe('failed');
    expect(writes).toBe(0);
  });

  it('QC17-14: a change made from an old revision of a connection is refused', async () => {
    const id = await api();
    const rev = ((await h.api('GET', `/api/v1/connections/${id}`)).body.connection as { rev: number }).rev;
    expect((await h.api('PATCH', `/api/v1/connections/${id}`, { expected_rev: rev, agents: [] })).status).toBe(200);
    // The other tab, still on the old revision, would give the agent back.
    expect((await h.api('PATCH', `/api/v1/connections/${id}`, { expected_rev: rev, agents: [agent.id] })).status).toBe(409);
  });

  it('QC17-5: a held change with no settings binding can’t be approved', async () => {
    const id = await api();
    await h.tool(f, 'square_use', { connection: id, op: 'api.write', args: { target: 'docs', method: 'POST', path: '/docs', body: { a: 1 } } });
    const e = (await held())[0]!;
    h.sq.db.prepare('UPDATE effects SET config_digest = NULL WHERE id = ?').run(e.id);
    expect((await h.api('POST', `/api/v1/effects/${e.id}/decide`, { approve: true, args_hash: e.args_hash })).status).toBe(409);
  });
});
