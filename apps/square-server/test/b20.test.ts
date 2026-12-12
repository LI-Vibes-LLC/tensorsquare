import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { harness, type Harness } from './helpers.js';

// B20: MCP Events on the Square's MCP endpoint (mcp/events.ts, wake/events.ts), against a local receiver that answers
// the signed challenge as a ChatGPT Work chat's callback does. L0: the contract; a live ChatGPT subscription is a manual test.

let h: Harness;
let builder: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: { headers: http.IncomingHttpHeaders; body: string }[] = [];
let status = 200;
let echo = true;

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  got = [];
  status = 200;
  echo = true;
  rx = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const msg = JSON.parse(b) as { type?: string; challenge?: string };
      if (msg.type === 'verification') {
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ challenge: echo ? msg.challenge : 'nope' }));
      }
      got.push({ headers: req.headers, body: b });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((r) => rx.listen(0, '127.0.0.1', r));
  rxUrl = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/events`;
});

afterEach(async () => {
  await new Promise((r) => rx.close(r));
  await h.close();
});

const whsec = () => `whsec_${randomBytes(32).toString('base64')}`;
const keyOf = (s: string) => Buffer.from(s.slice(6), 'base64');

async function rpc(key: string, method: string, params: Record<string, unknown> = {}, modern = method !== 'initialize') {
  const r = await fetch(`${h.base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(modern ? { 'mcp-protocol-version': '2026-07-28' } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await r.text();
  const json = text.startsWith('{') ? text : (text.split('\n').find((l) => l.startsWith('data:')) ?? 'data: {}').slice(5);
  return JSON.parse(json) as { result?: Record<string, unknown>; error?: { code: number; message: string; data?: Record<string, unknown> } };
}

async function allowWake() {
  await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }] });
}

/** Whether one of the Standard Webhooks signatures is the key's. */
function signedBy(key: Buffer, e: { headers: http.IncomingHttpHeaders; body: string }): boolean {
  const want = createHmac('sha256', key).update(`${e.headers['webhook-id']}.${e.headers['webhook-timestamp']}.${e.body}`).digest('base64');
  return String(e.headers['webhook-signature']).split(' ').includes(`v1,${want}`);
}

describe('B20: MCP Events on the Square', () => {
  it('advertises the events capability and lists its events', async () => {
    const init = await rpc(builder.key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect((init.result?.capabilities as Record<string, unknown>).events).toEqual({});
    const list = await rpc(builder.key, 'events/list');
    expect(((list.result?.events as { name: string }[]) ?? []).map((e) => e.name)).toEqual(['inbox.waiting', 'handoff.ready', 'schedule.fired']);
  });

  it('subscribing needs the owner’s wake rule, a whsec_ secret and an address that answers the challenge', async () => {
    const delivery = { mode: 'webhook', url: rxUrl, secret: whsec() };
    expect((await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery })).error?.code).toBe(-32024);
    await allowWake();
    expect((await rpc(builder.key, 'events/subscribe', { name: 'nope', delivery })).error?.code).toBe(-32023);
    expect((await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { ...delivery, secret: 'plain' } })).error?.code).toBe(-32602);
    echo = false;
    const bad = await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery });
    expect(bad.error?.code).toBe(-32015);
    expect(bad.error?.data?.reason).toBe('challenge_failed');
    echo = true;
    const ok = await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery });
    expect(String(ok.result?.id)).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(typeof ok.result?.refreshBefore).toBe('string');
    // Its address is sealed; only its host is kept in the clear.
    expect(JSON.stringify(h.sq.db.prepare("SELECT url, url_sealed FROM wake_subscriptions WHERE format = 'mcp'").all())).not.toContain('/events');
  });

  it('something waiting: one signed event with counts, never content; nothing new, nothing sent; unsubscribed, nothing more', async () => {
    await allowWake();
    const secret = whsec();
    const delivery = { mode: 'webhook', url: rxUrl, secret };
    const sub = await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery });
    const sender = await h.addAgent({ name: 'Sender', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/mediation', { from_id: sender.id, to_id: builder.id, mode: 'pass_through' });
    const s = await h.mcp(sender.key);
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'The launch code is in drawer 7' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    const e = got[0]!;
    expect(signedBy(keyOf(secret), e)).toBe(true);
    expect(e.headers['x-mcp-subscription-id']).toBe(sub.result?.id);
    expect(e.body).not.toContain('drawer');
    expect(e.body).not.toContain('Sender');
    expect(JSON.parse(e.body)).toEqual(expect.objectContaining({ name: 'inbox.waiting', cursor: null, data: expect.objectContaining({ messages: 1 }) }));
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect((await rpc(builder.key, 'events/unsubscribe', { name: 'inbox.waiting', delivery })).result).toEqual({ resultType: 'complete' });
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'another' });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('handoff.ready wakes only for handoffs, naming their messages', async () => {
    await allowWake();
    await rpc(builder.key, 'events/subscribe', { name: 'handoff.ready', delivery: { mode: 'webhook', url: rxUrl, secret: whsec() } });
    const sender = await h.addAgent({ name: 'Sender', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/mediation', { from_id: sender.id, to_id: builder.id, mode: 'pass_through' });
    const s = await h.mcp(sender.key);
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'just a question' });
    await h.worker.network();
    expect(got).toHaveLength(0);
    const sent = await h.tool(s, 'square_ask', { to: ['Builder'], text: 'Draft the plan\n\nRecords handed over: ' });
    // A handoff message, as square_handoff records one (the Bank isn't needed for the wake).
    h.sq.db.prepare('INSERT INTO message_handoffs (message_id, sender_id, record_ids, project, created_at) VALUES (?, ?, ?, ?, ?)').run(sent.message_id, sender.id, '[]', null, new Date().toISOString());
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect(JSON.parse(got[0]!.body).data.handoffs).toEqual([sent.message_id]);
  });

  it('subscribing again renews the same subscription; a new secret is proven and signed beside the old one; 410 ends it', async () => {
    await allowWake();
    const first = whsec();
    const a = await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: first } });
    const second = whsec();
    const b = await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: second }, ttlMs: 7_200_000 });
    expect(b.result?.id).toBe(a.result?.id);
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM wake_subscriptions WHERE format = 'mcp' AND ended_at IS NULL").get() as { n: number }).n).toBe(1);
    const sender = await h.addAgent({ name: 'Sender', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/mediation', { from_id: sender.id, to_id: builder.id, mode: 'pass_through' });
    const s = await h.mcp(sender.key);
    status = 410;
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'one' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect(signedBy(keyOf(second), got[0]!)).toBe(true);
    expect(signedBy(keyOf(first), got[0]!)).toBe(true);
    // Gone: ended, nothing more is sent.
    expect((h.sq.db.prepare("SELECT ended_reason FROM wake_subscriptions WHERE format = 'mcp'").get() as { ended_reason: string }).ended_reason).toBe('gone');
    // TensorHall counts the try that got 410 (QC-h1-6): one attempt, one failure, for the builder.
    expect(h.sq.db.prepare('SELECT SUM(wake_attempts) AS a, SUM(wake_failures) AS f FROM hall_agent_days WHERE agent_id = ?').get(builder.id)).toEqual({ a: 1, f: 1 });
    expect(h.sq.db.prepare('SELECT SUM(n) AS n FROM hall_wake_fails WHERE agent_id = ?').get(builder.id)).toEqual({ n: 1 });
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'two' });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('square_wake_subscribe’s own limit and list are apart from MCP Events subscriptions', async () => {
    await allowWake();
    for (let i = 0; i < 3; i++) await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: `${rxUrl}/${i}`, secret: whsec() } });
    const b = await h.mcp(builder.key);
    expect(((await h.tool(b, 'square_wake_list')).subscriptions as unknown[]).length).toBe(0);
    expect((await h.tool(b, 'square_wake_subscribe', { url: rxUrl, ttl_minutes: 60 })).error).toBeUndefined();
  });
});

describe('QC69: MCP Events after B20’s review', () => {
  async function senders() {
    const a = await h.addAgent({ name: 'Ann', vendor: 'anthropic' });
    const b = await h.addAgent({ name: 'Bob', vendor: 'anthropic' });
    for (const x of [a, b]) await h.api('PUT', '/api/v1/mediation', { from_id: x.id, to_id: builder.id, mode: 'pass_through' });
    return { a, b, am: await h.mcp(a.key), bm: await h.mcp(b.key) };
  }

  it('QC69-3: an event names only what the agent may read when it goes', async () => {
    await allowWake();
    await rpc(builder.key, 'events/subscribe', { name: 'handoff.ready', delivery: { mode: 'webhook', url: rxUrl, secret: whsec() } });
    const { a, am, bm } = await senders();
    const one = await h.tool(am, 'square_ask', { to: ['Builder'], text: 'from Ann' });
    const two = await h.tool(bm, 'square_ask', { to: ['Builder'], text: 'from Bob' });
    for (const m of [one, two]) h.sq.db.prepare('INSERT INTO message_handoffs (message_id, sender_id, record_ids, project, created_at) VALUES (?, ?, ?, NULL, ?)').run(m.message_id, 'x', '[]', new Date().toISOString());
    const { queueWakes, sendWakes } = await import('../src/wake/wake.js');
    queueWakes(h.sq);
    // Builder may no longer read Ann, after the event was queued.
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }, { effect: 'deny', action: 'thread.read', target: a.id }] });
    await sendWakes(h.sq);
    expect(got).toHaveLength(1);
    expect(JSON.parse(got[0]!.body).data.handoffs).toEqual([two.message_id]);
  });

  it('QC69-4: a subscription ends with the key it was made with', async () => {
    await allowWake();
    await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: whsec() } });
    expect((await h.api('POST', `/api/v1/agents/${builder.id}/rotate-key`)).status).toBe(200);
    const { am } = await senders();
    await h.tool(am, 'square_ask', { to: ['Builder'], text: 'hello' });
    await h.worker.network();
    expect(got).toHaveLength(0);
    expect((h.sq.db.prepare("SELECT ended_reason FROM wake_subscriptions WHERE format = 'mcp'").get() as { ended_reason: string }).ended_reason).toBe('signed out');
  });

  it('QC69-5, QC69-6: an unsubscribe while the address is being proven holds; the limit holds for subscribes at once', async () => {
    await allowWake();
    // The receiver answers challenges only when told.
    const waiting: (() => void)[] = [];
    rx.removeAllListeners('request');
    rx.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        const msg = JSON.parse(b) as { challenge?: string };
        waiting.push(() => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ challenge: msg.challenge }));
        });
      });
    });
    const delivery = { mode: 'webhook', url: rxUrl, secret: whsec() };
    const pending = rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery });
    while (waiting.length < 1) await new Promise((r) => setTimeout(r, 20));
    expect((await rpc(builder.key, 'events/unsubscribe', { name: 'inbox.waiting', delivery })).result).toBeDefined();
    waiting.shift()!();
    expect((await pending).error?.code).toBe(-32024);
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM wake_subscriptions WHERE format = 'mcp' AND ended_at IS NULL").get() as { n: number }).n).toBe(0);
    // Six at once to six addresses: at most four are made.
    h.clock.advance(1000);
    const many = Array.from({ length: 6 }, (_, i) => rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: `${rxUrl}/${i}`, secret: whsec() } }));
    for (let t = 0; t < 100 && waiting.length < 4; t++) await new Promise((r) => setTimeout(r, 20));
    while (waiting.length) waiting.shift()!();
    const out = await Promise.all(many);
    expect(out.filter((o) => o.result).length).toBeLessThanOrEqual(4);
    expect((h.sq.db.prepare("SELECT COUNT(*) AS n FROM wake_subscriptions WHERE format = 'mcp' AND ended_at IS NULL").get() as { n: number }).n).toBeLessThanOrEqual(4);
  });

  it('QC69-7: renewing with the new secret keeps the old one in its grace hour', async () => {
    await allowWake();
    const first = whsec();
    const second = whsec();
    await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: first } });
    await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: second } });
    await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: second } });
    const { am } = await senders();
    await h.tool(am, 'square_ask', { to: ['Builder'], text: 'hi' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect(signedBy(keyOf(first), got[0]!)).toBe(true);
    expect(signedBy(keyOf(second), got[0]!)).toBe(true);
  });
});

describe('QC70: MCP Events after QC69', () => {
  it('QC70-9: subscribing again with a new key replaces one whose key was revoked', async () => {
    await allowWake();
    const delivery = { mode: 'webhook', url: rxUrl, secret: whsec() };
    await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery });
    const fresh = ((await h.api('POST', `/api/v1/agents/${builder.id}/rotate-key`)).body as { key: string }).key;
    expect((await rpc(fresh, 'events/subscribe', { name: 'inbox.waiting', delivery })).result?.id).toBeDefined();
    const sender = await h.addAgent({ name: 'Sender', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/mediation', { from_id: sender.id, to_id: builder.id, mode: 'pass_through' });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'hello' });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('QC70-10: unsubscribing what was never subscribed keeps nothing', async () => {
    await allowWake();
    for (let i = 0; i < 5; i++) await rpc(builder.key, 'events/unsubscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: `${rxUrl}/x${i}` } });
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM event_cancels').get() as { n: number }).n).toBe(0);
  });
});

describe('QC71: MCP Events after QC70', () => {
  it('QC71-1: a wake checks the credential its subscription holds at sending, not the one it was picked with', async () => {
    await allowWake();
    await rpc(builder.key, 'events/subscribe', { name: 'inbox.waiting', delivery: { mode: 'webhook', url: rxUrl, secret: whsec() } });
    const sender = await h.addAgent({ name: 'Sender', vendor: 'anthropic' });
    await h.api('PUT', '/api/v1/mediation', { from_id: sender.id, to_id: builder.id, mode: 'pass_through' });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'hello' });
    // Renewed meanwhile under a sign-in that has since ended.
    const log = h.sq.log.bind(h.sq);
    const spy = vi.spyOn(h.sq, 'log').mockImplementation((e) => {
      const r = log(e);
      if (e.type === 'wake.sending') h.sq.db.prepare("UPDATE wake_subscriptions SET key_id = 'key_gone', grant_id = NULL").run();
      return r;
    });
    try {
      await h.worker.network();
    } finally {
      spy.mockRestore();
    }
    expect(got).toHaveLength(0);
  });
});
