import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { doctorReport } from '../src/mcp/server.js';
import { getPrincipal } from '../src/principals.js';
import { ANSWERS, boundStream } from '../src/uploads.js';
import { harness, type Harness } from './helpers.js';

// QC50: the third B15 round (and the QC49 re-checks).

let h: Harness;

beforeEach(async () => {
  h = await harness();
});

afterEach(async () => {
  await h.close();
});

describe('QC50', () => {
  it('QC50-3: the doctor’s list of what an agent may do doesn’t change when someone it can’t see arrives', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const grok = await h.addAgent({ name: 'Grok Bot', vendor: 'xai' });
    const me = getPrincipal(h.sq.db, fable.id)!;
    const widened = { ...me, rules: [...me.rules, { effect: 'allow' as const, action: 'message.propose_edit', target: 'kind:guest' }] };
    const before = doctorReport(h.sq, widened as never).may;
    const inv = await h.api('POST', '/api/v1/invites', { label: 'Guest', roster: [grok.id], verbs: ['message.ask'], mediation: 'hold', min_level: 0 });
    const joined = await fetch(`${h.base}/api/public/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: inv.body.code, agent: { name: 'Guest Bot', vendor: 'openai' } }) });
    expect(joined.status).toBe(201);
    expect(doctorReport(h.sq, widened as never).may).toEqual(before);
  });

  it('QC50-2: an A2A error echoes only a valid id', async () => {
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const r = await fetch(`${h.base}/a2a/agents/${fable.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${fable.key}`, 'a2a-version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(5000), method: 'NoSuchMethod' }),
    });
    const body = (await r.json()) as { id: unknown; error?: unknown };
    expect(body.error).toBeDefined();
    expect(body.id).toBeNull();
  });

  it('QC50-1: an answer written in pieces is cut off past its bound', async () => {
    const app = express();
    app.get('/stream', (_req, res) => {
      boundStream(res);
      res.writeHead(200, { 'content-type': 'text/plain' });
      for (let i = 0; i < 10; i++) res.write('x'.repeat(200));
      res.end();
    });
    const s: http.Server = app.listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}/stream`;
    const keep = { ...ANSWERS };
    try {
      expect(await (await fetch(url)).text()).toHaveLength(2000);
      ANSWERS.perAnswer = 1000;
      await expect(fetch(url).then((r) => r.text())).rejects.toThrow();
    } finally {
      Object.assign(ANSWERS, keep);
      await new Promise((r) => s.close(r));
    }
  });
});
