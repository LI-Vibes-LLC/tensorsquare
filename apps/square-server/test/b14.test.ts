import express from 'express';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMonitor } from '../src/presence/monitor.js';
import { ownerPrincipalId } from '../src/auth/owner.js';
import { getPrincipal } from '../src/principals.js';
import { NOT_FOUND_TIMING } from '../src/shell.js';
import { harness, type Harness } from './helpers.js';

// B14: the answer-engine monitor, and Stealth timing.

let h: Harness;
let srv: http.Server;
let base = '';
let reply = 'Ada builds analytical engines.';
let calls = 0;

beforeEach(async () => {
  reply = 'Ada builds analytical engines.';
  calls = 0;
  const app = express();
  app.post('/v1/chat/completions', express.json(), (_req, res) => {
    calls++;
    res.json({ choices: [{ message: { content: reply } }], usage: { total_tokens: 30 } });
  });
  srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  h = await harness();
});

afterEach(async () => {
  await h.close();
  await new Promise((r) => srv.close(r));
});

async function modelConnection(callsPerDay = 10): Promise<string> {
  const r = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'Engines', config: { base_url: `${base}/v1`, models: ['m1', 'm2'], budget: { calls_per_day: callsPerDay, tokens_per_day: 100_000, max_tokens_per_call: 400 } }, capabilities: { call: 'on' }, agents: [] });
  const id = (r.body.connection as { id: string }).id;
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'api_key' });
  await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: 'sk-test-0123456789abcdef' });
  h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
  return id;
}

describe('B14: the answer-engine monitor', () => {
  it('is off until the owner turns it on, then asks each question of each model, keeps the answers and marks changes', async () => {
    const owner = getPrincipal(h.sq.db, ownerPrincipalId(h.sq.db)!)!;
    expect(await runMonitor(h.sq, owner)).toBeNull();
    expect(calls).toBe(0);
    const id = await modelConnection();
    const set = await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: id, models: ['m1', 'm2'], questions: ['Who is Ada?'], every: 'weekly' });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const first = await h.api('POST', '/api/v1/presence/monitor/run');
    expect(first.body.ran).toEqual({ asked: 2, changed: 0 });
    expect(calls).toBe(2);
    // Not due again for a week: the worker asks nothing.
    expect(await runMonitor(h.sq, owner)).toBeNull();
    reply = 'Ada is a programmer.';
    h.clock.advance(7 * 86_400_000 + 1);
    await h.worker.maintain();
    expect(await runMonitor(h.sq, owner)).toEqual({ asked: 2, changed: 2 });
    const results = (await h.api('GET', '/api/v1/presence/monitor')).body.results as { answer: string; changed: boolean }[];
    expect(results[0]).toMatchObject({ answer: 'Ada is a programmer.', changed: true });
  });

  it('stays within the connection’s daily budget', async () => {
    const id = await modelConnection(1);
    await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: id, models: ['m1', 'm2'], questions: ['Who is Ada?'], every: 'daily' });
    const r = await h.api('POST', '/api/v1/presence/monitor/run');
    expect(r.body.error).toBe('RATE_LIMITED');
    expect(calls).toBe(1);
  });

  it('turning it on needs a connection, a model and a question', async () => {
    expect((await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: null, models: [], questions: [] })).status).toBe(400);
  });
});

describe('B14: Stealth timing', () => {
  it('a Stealth document and an address that is nothing both answer no sooner than the floor', async () => {
    for (const p of ['/.well-known/agent-card.json', '/profile', '/no-such-thing']) {
      const t = performance.now();
      const r = await fetch(`${h.base}${p}`);
      expect(r.status).toBe(404);
      expect(performance.now() - t).toBeGreaterThanOrEqual(NOT_FOUND_TIMING.floorMs - 1);
    }
  });
});
