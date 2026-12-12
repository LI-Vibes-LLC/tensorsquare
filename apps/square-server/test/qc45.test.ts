import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerPrincipalId } from '../src/auth/owner.js';
import { restoreBundle } from '../src/backup/restore.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { setSetting } from '../src/db.js';
import { runMonitor } from '../src/presence/monitor.js';
import { getPrincipal } from '../src/principals.js';
import type { Square } from '../src/square.js';
import { CALLS, callSlots } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC45: the first B14 round (and the QC44 re-checks).

let h: Harness;
let srv: http.Server;
let base = '';
let calls = 0;
let onCall: () => void = () => undefined;
const opened: Square[] = [];

beforeEach(async () => {
  calls = 0;
  onCall = () => undefined;
  const app = express();
  app.post('/v1/chat/completions', express.json(), (_req, res) => {
    calls++;
    onCall();
    res.json({ choices: [{ message: { content: 'Ada builds analytical engines.' } }], usage: { total_tokens: 30 } });
  });
  srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  h = await harness();
});

afterEach(async () => {
  for (const s of opened.splice(0)) closeSquare(s);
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

describe('QC45: the monitor asks only while it is still wanted and allowed', () => {
  it('QC45-4: turned off part way through a round, it asks nothing more', async () => {
    await monitorOn();
    onCall = () => setSetting(h.sq.db, 'answer_monitor', JSON.stringify({ enabled: false }));
    const out = await runMonitor(h.sq, owner(), { force: true });
    expect(calls).toBe(1);
    expect(out).toEqual({ asked: 1, changed: 0 });
  });

  it('QC45-1: paused, or the connection changed, after a call is admitted and before it is sent: it is not sent', async () => {
    const id = await monitorOn();
    const admit = h.sq.journal.admitExternal.bind(h.sq.journal);
    let meanwhile: () => void = () => undefined;
    const spy = vi.spyOn(h.sq.journal, 'admitExternal').mockImplementation(async (e) => {
      const out = await admit(e);
      meanwhile();
      return out;
    });
    try {
      for (const change of [() => setSetting(h.sq.db, 'paused', '1'), () => void h.sq.db.prepare('UPDATE connections SET rev = rev + 1 WHERE id = ?').run(id)]) {
        meanwhile = change;
        await expect(runMonitor(h.sq, owner(), { force: true })).rejects.toThrow();
        expect(calls).toBe(0);
        setSetting(h.sq.db, 'paused', '0');
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('QC45-5: turning it on waits for history; turning it off never does', async () => {
    const id = await monitorOn();
    const spy = vi.spyOn(h.sq, 'assertMayExpand').mockImplementation(() => {
      throw new Error('history is behind');
    });
    try {
      const off = await h.api('PUT', '/api/v1/presence/monitor', { enabled: false, connection_id: id, models: ['m1'], questions: ['Who is Ada?'] });
      expect(off.status).toBe(200);
      const on = await h.api('PUT', '/api/v1/presence/monitor', { enabled: true, connection_id: id, models: ['m1'], questions: ['Who is Ada?'] });
      expect(on.status).not.toBe(200);
      expect((await h.api('GET', '/api/v1/presence/monitor')).body.settings).toMatchObject({ enabled: false });
    } finally {
      spy.mockRestore();
    }
  });

  it('QC45-6: what the engines said comes back with an export', async () => {
    await monitorOn();
    await runMonitor(h.sq, owner(), { force: true });
    const made = await h.api('POST', '/api/v1/exports', {});
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const r = await fetch(`${h.base}/api/v1/exports/${(made.body.manifest as { id: string }).id}/download`, { headers: { cookie: h.cookie } });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-'));
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: dir, TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
    opened.push(target);
    const rep = restoreBundle(target, Buffer.from(await r.arrayBuffer()));
    expect(rep.tables.monitor_results).toBe(2);
    expect((target.db.prepare('SELECT COUNT(*) AS n FROM monitor_results').get() as { n: number }).n).toBe(2);
  });
});

describe('QC45-2: MCP calls running at once are bounded', () => {
  it('past the per-caller bound, refused at once; a slot is held until the handler ends', async () => {
    const app = express();
    const slot = callSlots((req) => req.get('x-who') ?? null);
    const waiting: (() => void)[] = [];
    app.post('/call', slot, (_req, res) => {
      res.locals.inHandler = true;
      waiting.push(() => {
        res.json({ ok: true });
        (res.locals.freeCall as () => void)();
      });
    });
    const s = app.listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/call`;
    try {
      const held = Array.from({ length: CALLS.perCaller }, () => fetch(url, { method: 'POST', headers: { 'x-who': 'a' } }));
      await vi.waitFor(() => expect(waiting.length).toBe(CALLS.perCaller));
      expect((await fetch(url, { method: 'POST', headers: { 'x-who': 'a' } })).status).toBe(503);
      // Another caller still has room.
      const other = fetch(url, { method: 'POST', headers: { 'x-who': 'b' } });
      await vi.waitFor(() => expect(waiting.length).toBe(CALLS.perCaller + 1));
      waiting.shift()!();
      expect((await held[0]!).status).toBe(200);
      const again = fetch(url, { method: 'POST', headers: { 'x-who': 'a' } });
      await vi.waitFor(() => expect(waiting.length).toBe(CALLS.perCaller + 1));
      for (const w of waiting.splice(0)) w();
      expect((await again).status).toBe(200);
      expect((await other).status).toBe(200);
      await Promise.all(held);
    } finally {
      await new Promise((r) => s.close(r));
    }
  });
});
