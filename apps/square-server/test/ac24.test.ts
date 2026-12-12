import express from 'express';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import type { Client } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// AC-24 (B10): a budget runs out with a bounded stop, and the day's use says how sure it is (reported by the endpoint,
// or the Square's own upper estimate).

let h: Harness;
let srv: http.Server;
let base: string;
let agent: { id: string; key: string };
let f: Client;
let reportUsage = true;

beforeEach(async () => {
  reportUsage = true;
  const app = express();
  app.post('/v1/chat/completions', express.json(), (_req, res) => {
    res.json({ choices: [{ message: { content: 'ok' } }], ...(reportUsage ? { usage: { total_tokens: 42 } } : {}) });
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

async function endpoint(calls: number): Promise<string> {
  const r = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'M', config: { base_url: `${base}/v1`, models: ['m1'], budget: { calls_per_day: calls, tokens_per_day: 100_000, max_tokens_per_call: 50 } }, capabilities: { call: 'on' }, agents: [agent.id] });
  const id = (r.body.connection as { id: string }).id;
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'api_key' });
  const token = new URL(link.body.url as string).hash.slice(1);
  expect((await h.api('POST', '/api/v1/secret-entry', { token, value: 'sk-test-0123456789abcdef' })).status).toBe(200);
  h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
  return id;
}

const call = (id: string) => h.tool(f, 'square_use', { connection: id, op: 'model.call', args: { model: 'm1', messages: [{ role: 'user', content: 'hi' }] } });
const usage = async (id: string) => ((await h.api('GET', '/api/v1/connections')).body.connections as { id: string; usage: { calls: number; tokens: number; tokens_estimated: number } }[]).find((c) => c.id === id)!.usage;

describe('AC-24', () => {
  it('reported use is reported; use the endpoint didn’t report is the Square’s upper estimate, and says so', async () => {
    const id = await endpoint(10);
    expect((await call(id)).error).toBeUndefined();
    expect(await usage(id)).toEqual({ calls: 1, tokens: 42, tokens_estimated: 0 });
    reportUsage = false;
    expect((await call(id)).error).toBeUndefined();
    const u = await usage(id);
    expect(u.calls).toBe(2);
    expect(u.tokens_estimated).toBeGreaterThan(42);
    expect(u.tokens).toBe(42 + u.tokens_estimated);
  });

  it('a spent budget stops calls for the day, and the next day they go again', async () => {
    const id = await endpoint(2);
    await call(id);
    await call(id);
    const stopped = await call(id);
    expect(stopped.error).toBe('RATE_LIMITED');
    h.clock.advance(86_400_000);
    await h.worker.maintain();
    expect((await call(id)).error).toBeUndefined();
  });
});
