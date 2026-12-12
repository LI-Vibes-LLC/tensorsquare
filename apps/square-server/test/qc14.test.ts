import express from 'express';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sealOwnerTotp } from '../src/auth/owner.js';
import { harness, type Harness } from './helpers.js';

// QC14: the second B5 round (and the worker's push fencing, owner TOTP sealing, paging).

let h: Harness;

afterEach(async () => {
  await h.close();
});

const HOP = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
const get = async (p: string, init: RequestInit = {}) => {
  const r = await fetch(`${h.base}${p}`, init);
  const body = await r.text();
  const hs: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    if (!HOP.has(k) && !k.startsWith('ratelimit')) hs[k] = v;
  });
  return { status: r.status, headers: hs, body };
};

describe('QC14', () => {
  it('QC14-3: every method on a Stealth presence path is the unknown-address answer', async () => {
    h = await harness();
    for (const method of ['OPTIONS', 'POST', 'PUT', 'DELETE']) {
      const unknown = await get('/nothing-here', { method });
      expect(unknown.status, method).toBe(404);
      for (const p of ['/profile', '/.well-known/agent-card.json', '/llms.txt']) expect(await get(p, { method }), `${method} ${p}`).toEqual(unknown);
    }
    const head = await get('/profile', { method: 'HEAD' });
    expect(head).toEqual(await get('/nothing-here', { method: 'HEAD' }));
  });

  it('QC14-8: Preview as shows every header served', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/presence', { mode: 'discoverable', audiences: { people: true, agents: true }, profile: { who: { value: 'Hi', chip: 'public' }, agents: [{ id: a.id, good_at: 'x', chip: 'public' }] } });
    for (const [doc, p] of [
      ['html', '/profile'],
      ['jsonld', '/profile.jsonld'],
      ['llms', '/llms.txt'],
      ['did', '/.well-known/did.json'],
      ['card', '/.well-known/agent-card.json'],
    ] as const) {
      const preview = (await h.api('GET', `/api/v1/presence/preview?doc=${doc}&audience=visitor`)).body as { status: number; headers: Record<string, string>; body: string };
      const served = await get(p);
      expect(served.headers, doc).toEqual(preview.headers);
    }
    // And a refused one.
    await h.api('PUT', '/api/v1/presence', { mode: 'stealth' });
    const preview = (await h.api('GET', '/api/v1/presence/preview?doc=html&audience=visitor')).body as { headers: Record<string, string> };
    expect((await get('/profile')).headers).toEqual(preview.headers);
  });

  it('QC14-6: with the Bank app built, an unknown /bank address is the one not-found answer', async () => {
    const web = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bankweb-'));
    fs.writeFileSync(path.join(web, 'index.html'), '<!doctype html><title>Bank</title>');
    h = await harness({ env: { TS_BANK_ADMIN_URL: 'http://127.0.0.1:9', TS_BANK_MCP_URL: 'http://127.0.0.1:9/mcp', TS_BANK_WEB_DIR: web } });
    const unknown = await get('/nothing-here');
    expect(await get('/bank/this-screen-does-not-exist.html')).toEqual(unknown);
    expect((await get('/bank/library')).status).toBe(200);
    expect((await get('/bank/docpress')).status).toBe(200); // TensorBank's Doc Press
    expect((await get('/bank')).status).toBe(200);
  });

  it('QC14-5: the authenticator seed is stored sealed, and an old plaintext one is sealed at start', async () => {
    h = await harness();
    const stored = (h.sq.db.prepare('SELECT totp_secret FROM owner WHERE id = 1').get() as { totp_secret: string }).totp_secret;
    expect(stored.startsWith('v1.')).toBe(true);
    const plain = 'JBSWY3DPEHPK3PXP';
    h.sq.db.prepare('UPDATE owner SET totp_secret = ? WHERE id = 1').run(plain);
    expect(sealOwnerTotp(h.sq.db, h.sq.sealer)).toBe(true);
    const now = (h.sq.db.prepare('SELECT totp_secret FROM owner WHERE id = 1').get() as { totp_secret: string }).totp_secret;
    expect(now).not.toContain(plain);
    expect(h.sq.sealer.open(now, 'owner-totp')).toBe(plain);
    expect(sealOwnerTotp(h.sq.db, h.sq.sealer)).toBe(false);
  });

  it('QC14-7: older conversations and earlier messages are reachable by cursor', async () => {
    h = await harness();
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const ids: string[] = [];
    for (let i = 0; i < 53; i++) ids.push((await h.api('POST', '/api/v1/threads', { to: [a.id], text: `t${i}` })).body.thread_id as string);
    const first = await h.api('GET', '/api/v1/threads');
    expect((first.body.threads as unknown[]).length).toBe(50);
    const second = await h.api('GET', `/api/v1/threads?before=${encodeURIComponent(first.body.next_before as string)}`);
    const all = [...(first.body.threads as { id: string }[]), ...(second.body.threads as { id: string }[])].map((t) => t.id);
    expect(new Set(all).size).toBe(53);
    expect(second.body.next_before).toBeNull();
    const t = ids[0]!;
    for (let i = 0; i < 205; i++) await h.api('POST', `/api/v1/threads/${t}/messages`, { text: `m${i}` });
    const page = await h.api('GET', `/api/v1/threads/${t}`);
    expect((page.body.messages as unknown[]).length).toBe(200);
    const back = await h.api('GET', `/api/v1/threads/${t}?before=${encodeURIComponent(page.body.earlier as string)}`);
    const seen = new Set([...(page.body.messages as { id: string }[]), ...(back.body.messages as { id: string }[])].map((m) => m.id));
    expect(seen.size).toBe(206);
    expect(back.body.earlier).toBeNull();
  }, 30_000); // hundreds of calls: slow on a busy machine

  it('QC14-2: a push that returns after its agent’s address changed is not attached: its task is cancelled at the old one', async () => {
    h = await harness();
    let release: () => void = () => undefined;
    let received = false;
    const app = express();
    app.post('/a2a', express.json(), (req, res) => {
      received = true;
      const b = req.body as { id: number; params: { message: { contextId: string } } };
      release = () => res.json({ jsonrpc: '2.0', id: b.id, result: { task: { id: 'remote-late', contextId: b.params.message.contextId, status: { state: 'TASK_STATE_WORKING' } } } });
    });
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const oldUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/a2a`;
    const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic' });
    const grok = await h.addAgent({ name: 'Grok', vendor: 'anthropic', reachability: ['a2a_push'], a2a_url: oldUrl });
    const f = await h.mcp(fable.key);
    const ask = await h.tool(f, 'square_ask', { to: ['Grok'], text: 'long job' });
    const reqId = (ask.requests as { id: string }[])[0]!.id;
    const tick = h.worker.network();
    for (let i = 0; i < 100 && !received; i++) await new Promise((r) => setTimeout(r, 20));
    expect(received).toBe(true);
    await h.api('PATCH', `/api/v1/agents/${grok.id}`, { a2a_url: 'http://127.0.0.1:9/a2a' });
    release();
    await tick;
    expect((h.sq.db.prepare('SELECT remote_task_id FROM requests WHERE id = ?').get(reqId) as { remote_task_id: string | null }).remote_task_id).toBeNull();
    expect(h.sq.db.prepare('SELECT url, remote_task_id FROM remote_cancellations WHERE request_id = ?').get(reqId)).toEqual({ url: oldUrl, remote_task_id: 'remote-late' });
    await new Promise((r) => srv.close(r));
  });
});
