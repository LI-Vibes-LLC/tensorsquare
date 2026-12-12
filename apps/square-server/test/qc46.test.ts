import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerPrincipalId } from '../src/auth/owner.js';
import { setSetting } from '../src/db.js';
import { runMonitor, setMonitor } from '../src/presence/monitor.js';
import { getPrincipal } from '../src/principals.js';
import { harness, type Harness } from './helpers.js';

// QC46: the second B14 round (and the QC45 re-checks).

let h: Harness;
let srv: http.Server;
let base = '';
let calls = 0;
let onCall: () => void = () => undefined;
let reply = 'Ada builds analytical engines.';

beforeEach(async () => {
  calls = 0;
  onCall = () => undefined;
  reply = 'Ada builds analytical engines.';
  const app = express();
  app.post('/v1/chat/completions', express.json(), (_req, res) => {
    calls++;
    onCall();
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

async function monitorOn(): Promise<string> {
  const r = await h.api('POST', '/api/v1/connections', { provider: 'model', name: 'Engines', config: { base_url: `${base}/v1`, models: ['m1', 'm2'], budget: { calls_per_day: 10, tokens_per_day: 100_000, max_tokens_per_call: 400 } }, capabilities: { call: 'on' }, agents: [] });
  const id = (r.body.connection as { id: string }).id;
  const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name: 'api_key' });
  await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value: 'sk-test-0123456789abcdef' });
  h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
  const set = await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: id, models: ['m1', 'm2'], questions: ['Who is Ada?'], every: 'daily' });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  return id;
}

const owner = () => getPrincipal(h.sq.db, ownerPrincipalId(h.sq.db)!)!;

describe('QC46: the monitor', () => {
  it('QC46-1: a question with a credential is refused; one saved before is never sent; an answer with one is kept without it', async () => {
    const id = await monitorOn();
    const bad = await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: id, models: ['m1'], questions: ['Who has sk-abcdefghijklmnopqrstuvwxyz0123?'] });
    expect(bad.status).toBe(400);
    const sent: string[] = [];
    const legacy = 'Who has sk-abcdefghijklmnopqrstuvwxyz0123?';
    setSetting(h.sq.db, 'answer_monitor', JSON.stringify({ enabled: true, connection_id: id, models: ['m1'], questions: [legacy, 'Who is Ada?'], every: 'daily' }));
    onCall = () => sent.push('call');
    reply = 'Ada once posted sk-zyxwvutsrqponmlkjihgfedcba9876 by mistake.';
    expect(await runMonitor(h.sq, owner(), { force: true })).toEqual({ asked: 1, changed: 0 });
    expect(sent).toHaveLength(1);
    const kept = (h.sq.db.prepare('SELECT question, answer FROM monitor_results').all() as { question: string; answer: string }[]);
    expect(kept.map((k) => k.question)).toEqual(['Who is Ada?']);
    expect(kept[0]!.answer).not.toContain('sk-zyxw');
    // Turning it off with the old question still there works, and drops it.
    const off = await h.api('PUT', '/api/v1/presence/monitor', { enabled: false, connection_id: id, models: ['m1'], questions: [legacy, 'Who is Ada?'] });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect((off.body.settings as { questions: string[] }).questions).toEqual(['Who is Ada?']);
  });

  it('QC46-2: turned off and on again with the same settings part way through a round, the old round asks nothing more', async () => {
    const id = await monitorOn();
    const s = { enabled: true, connection_id: id, models: ['m1', 'm2'], questions: ['Who is Ada?'], every: 'daily' };
    onCall = () => {
      setMonitor(h.sq, owner(), { ...s, enabled: false });
      setMonitor(h.sq, owner(), s);
    };
    expect(await runMonitor(h.sq, owner(), { force: true })).toEqual({ asked: 1, changed: 0 });
    expect(calls).toBe(1);
  });

  it('QC46-3: one round at a time', async () => {
    await monitorOn();
    const [a, b] = await Promise.allSettled([runMonitor(h.sq, owner(), { force: true }), runMonitor(h.sq, owner(), { force: true })]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(calls).toBe(2);
    // The lease went with the round: the next one runs.
    expect(await runMonitor(h.sq, owner(), { force: true })).toEqual({ asked: 2, changed: 0 });
  });
});

describe('QC47', () => {
  it('QC47-3: a credential across the answer’s cut is still redacted', async () => {
    await monitorOn();
    reply = `${'a'.repeat(3961)} ghp_${'A1b2C3d4E5'.repeat(3)}abcdef and more`;
    await runMonitor(h.sq, owner(), { force: true });
    for (const r of h.sq.db.prepare('SELECT answer FROM monitor_results').all() as { answer: string }[]) {
      expect(r.answer.length).toBeLessThanOrEqual(4000);
      expect(r.answer).not.toContain('ghp_');
    }
  });

  it('QC47-2: history condensed after square.db was pinned: the export stops rather than lose that range', async () => {
    const real = h.sq.journal.status.bind(h.sq.journal);
    const spy = vi.spyOn(h.sq.journal, 'status').mockImplementationOnce(() => ({ ...real(), pruned_through_seq: real().pruned_through_seq - 1 }));
    try {
      const made = await h.api('POST', '/api/v1/exports', {});
      expect(made.status).toBe(409);
      expect(String(made.body.message)).toMatch(/condensed/);
    } finally {
      spy.mockRestore();
    }
  });
});
