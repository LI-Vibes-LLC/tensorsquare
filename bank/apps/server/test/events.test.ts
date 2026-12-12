import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { sealKey } from '../src/google/index.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createPublicApp } from '../src/app.js';
import { checkEvents, listEvents, listSubscriptions, registerEventRoute } from '../src/events.js';
import { injectEventsCapability } from '../src/mcp/events.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, ownerEditRecord, setReviewState } from '../src/records.js';
import { afterBrief } from '../src/digests.js';
import { createSchedule, listRuns, runScheduleNow, setQuietHours, stopRun } from '../src/scheduler.js';
import { posterFromFetch } from '../src/safefetch.js';
import { sha256hex } from '../src/util.js';
import { listDeliveries, retryWakes } from '../src/wake.js';
import { noteRunHandout, runGate } from '../src/runs.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const CALLBACK = 'https://hooks.chatgpt.example/events/abc';
const secretOf = () => `whsec_${randomBytes(32).toString('base64')}`;

/** A Standard Webhooks check written apart from the server's: every v1 signature that matches one of the keys. */
function verifies(headers: Record<string, string>, body: string, secret: string): boolean {
  const key = Buffer.from(secret.slice(6), 'base64');
  const expected = createHmac('sha256', key).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`).digest('base64');
  return headers['webhook-signature']!.split(' ').some((s) => s === `v1,${expected}`);
}

/** The app's callback: answers the challenge (unless told not to) and keeps what it is sent. */
function callback(opts: { echo?: boolean } = {}) {
  const got: { headers: Record<string, string>; body: string; json: Record<string, unknown> }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    const json = JSON.parse(body) as Record<string, unknown>;
    got.push({ headers: init?.headers as Record<string, string>, body, json });
    if (json.type === 'verification') return new Response(JSON.stringify({ challenge: opts.echo === false ? 'wrong' : json.challenge }), { status: 200 });
    void input;
    return new Response('', { status: 202 });
  }) as typeof fetch;
  return { impl, got };
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function start(fetchImpl?: typeof fetch) {
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deps = makeDeps(base, fetchImpl);
  deps.fetch = fetchImpl;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ev-'));
  fs.writeFileSync(path.join(dir, 'connectors.key'), 'c2VjcmV0LWtleS1mb3ItdGVzdHMtb25seS0xMjM0NTY3OA==\n');
  deps.config.connectorsKeyFile = path.join(dir, 'connectors.key');
  open.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  server.on('request', createPublicApp(deps));
  open.push(() => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))));
  const { db } = deps;
  const app = createPrincipal(db, { kind: 'assistant', name: 'ChatGPT Work' });
  db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cli_t', 'dcr', 't', '[]', 'none', '{}', 'x')").run();
  const token = `tbat_${randomBytes(16).toString('hex')}`;
  db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES (?, 'access', 'cli_t', ?, 'memory:read memory:write work:read work:write', ?, 'f', 9999999999, 0)").run(sha256hex(token), app.id, deps.config.mcpResource);
  const rpc = async (method: string, params: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
    });
    return { status: res.status, json: (await res.json()) as { id: number; result?: Record<string, unknown>; error?: { code: number; message: string; data?: { reason?: string } } } };
  };
  return { base, deps, db, app, token, rpc };
}

describe('MCP Events', () => {
  it('advertises the events capability in initialize, signed in or not', async () => {
    const { base, token } = await start();
    for (const auth of [{}, { authorization: `Bearer ${token}` }]) {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...auth },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
      });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).toMatch(/"events":\{\}/);
      expect(text).toMatch(/"tools":/);
    }
    expect(injectEventsCapability('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}}}}\n\n')).toContain('"events":{}');
  });

  it('advertises it in server/discover too (MCP 2026-07-28), and answers events/list with resultType', async () => {
    const { base, token } = await start();
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const call = (method: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method, params: { _meta: meta } }),
      });
    const d = await call('server/discover');
    const text = await d.text();
    expect(d.status, text).toBe(200);
    expect(text).toMatch(/"events":\{\}/);
    const l = (await (await call('events/list')).json()) as { result: { resultType: string; events: unknown[] } };
    expect(l.result.resultType).toBe('complete');
    expect(l.result.events.length).toBe(7);
  });

  it('lists events by who asks, and subscribes only after the address answers the challenge', async () => {
    const cb = callback();
    const { rpc, db } = await start(cb.impl);
    const list = await rpc('events/list', {});
    expect((list.json.result!.events as { name: string; delivery: string[] }[]).map((e) => e.name)).toEqual(['work.pending', 'schedule.fired', 'watch.hit', 'commitment.due', 'handoff.ready', 'brief.changed', 'records.new']);
    const bot = createPrincipal(db, { kind: 'agent', name: 'Juno' });
    expect(listEvents(bot, ['memory:read', 'work:read']).map((e) => e.name)).toEqual(['commitment.due', 'handoff.ready', 'brief.changed', 'records.new']);
    const secret = secretOf();
    const sub = await rpc('events/subscribe', { name: 'work.pending', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret }, cursor: null });
    expect(sub.json.result).toMatchObject({ id: expect.stringMatching(/^sub_[0-9a-f]{32}$/), cursor: null, truncated: false });
    const v = cb.got[0]!;
    expect(v.json).toMatchObject({ type: 'verification', challenge: expect.any(String) });
    expect(v.headers['webhook-id']).toMatch(/^msg_verification_/);
    expect(v.headers['x-mcp-subscription-id']).toBe(sub.json.result!.id);
    expect(verifies(v.headers, v.body, secret)).toBe(true);
    // The same again: the same subscription, renewed; no second challenge (verified recently, same secret).
    const again = await rpc('events/subscribe', { name: 'work.pending', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret }, ttlMs: 600_000 });
    expect(again.json.result!.id).toBe(sub.json.result!.id);
    expect(Date.parse(String(again.json.result!.refreshBefore)) - Date.now()).toBeLessThan(601_000);
    expect(cb.got).toHaveLength(1);
    expect(listSubscriptions(db)).toHaveLength(1);
    expect(JSON.stringify(db.prepare('SELECT * FROM event_subscriptions').all())).not.toContain('hooks.chatgpt.example');
    // Unsubscribe twice: always {}.
    for (let i = 0; i < 2; i++) expect((await rpc('events/unsubscribe', { name: 'work.pending', arguments: {}, delivery: { url: CALLBACK } })).json.result).toEqual({});
    expect(listSubscriptions(db)).toHaveLength(0);
  });

  it('refuses bad requests with the right codes', async () => {
    const bad = callback({ echo: false });
    const { rpc } = await start(bad.impl);
    const d = (over: Record<string, unknown>) => ({ name: 'work.pending', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: secretOf() }, ...over });
    expect((await rpc('events/subscribe', d({ name: 'nope' }))).json.error).toMatchObject({ code: -32023, data: { kind: 'event' } });
    expect((await rpc('events/subscribe', d({ delivery: { mode: 'webhook', url: 'https://10.0.0.5/x', secret: secretOf() } }))).json.error!.code).toBe(-32602);
    expect((await rpc('events/subscribe', d({ delivery: { mode: 'webhook', url: CALLBACK, secret: 'whsec_short' } }))).json.error!.code).toBe(-32602);
    expect((await rpc('events/subscribe', d({ arguments: { colour: 'red' } }))).json.error!.code).toBe(-32602);
    expect((await rpc('events/subscribe', d({}))).json.error).toMatchObject({ code: -32015, data: { reason: 'challenge_failed' } });
    expect((await rpc('events/frobnicate', {})).json.error!.code).toBe(-32601);
    const mismatch = await rpc('events/list', {}, { 'mcp-method': 'tools/list' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error!.code).toBe(-32020);
  });

  it('sends work.pending signed, once per interval, with counts only; a new secret signs alongside the old one', async () => {
    const cb = callback();
    const { rpc, db, deps } = await start(cb.impl);
    const first = secretOf();
    await rpc('events/subscribe', { name: 'work.pending', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: first } });
    const real = { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(cb.impl) };
    expect(await checkEvents(db, real)).toBe(0); // nothing waiting
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    expect(await checkEvents(db, real)).toBe(1);
    const ev = cb.got.at(-1)!;
    expect(ev.json).toMatchObject({ name: 'work.pending', eventId: expect.stringMatching(/^wak_/), data: { pending: 1, by_task: { summarize: 1 } }, cursor: null });
    expect(ev.body).not.toContain('Plan notes');
    expect(verifies(ev.headers, ev.body, first)).toBe(true);
    expect(ev.headers['webhook-id']).toBe(ev.json.eventId);
    const rec2 = insertRecord(db, { kind: 'source', type: 'note', title: 'More', source: 'manual', bodyMd: 'More notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec2]);
    expect(await checkEvents(db, real)).toBe(0); // within 15 minutes
    // Rotated: re-verified with the new secret; events now carry both signatures.
    const second = secretOf();
    await rpc('events/subscribe', { name: 'work.pending', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: second } });
    db.prepare('UPDATE event_subscriptions SET last_sent_at = ?').run(new Date(Date.now() - 16 * 60_000).toISOString());
    expect(await checkEvents(db, real)).toBe(1);
    const rotated = cb.got.at(-1)!;
    expect(verifies(rotated.headers, rotated.body, first) && verifies(rotated.headers, rotated.body, second)).toBe(true);
    expect(listDeliveries(db)[0]).toMatchObject({ route: 'mcp-events', outcome: 'delivered', reason: 'event' });
  });

  it('records.new leaves out what the subscriber saved; a lapsed subscription is sent nothing', async () => {
    const cb = callback();
    const { rpc, db, deps, app } = await start(cb.impl);
    await rpc('events/subscribe', { name: 'records.new', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: secretOf() } });
    const ctx = { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(cb.impl) };
    const later = new Date(Date.now() + 1000).toISOString();
    const mine = insertRecord(db, { kind: 'source', type: 'note', title: 'Mine', source: 'chatgpt', bodyMd: 'Saved by the subscriber itself.', originKind: 'agent', originPrincipalId: app.id, reviewState: 'unreviewed' });
    const theirs = insertRecord(db, { kind: 'source', type: 'note', title: 'Owner note', source: 'manual', bodyMd: 'The owner wrote this.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET created_at = ? WHERE id IN (?, ?)').run(later, mine, theirs);
    expect(await checkEvents(db, ctx)).toBe(1);
    expect(cb.got.at(-1)!.json.data).toEqual({ count: 1, record_ids: [theirs] });
    db.prepare('UPDATE event_subscriptions SET refresh_before = ?, last_sent_at = NULL').run(new Date(Date.now() - 1000).toISOString());
    const next = insertRecord(db, { kind: 'source', type: 'note', title: 'Another', source: 'manual', bodyMd: 'Another note.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(new Date(Date.now() + 2000).toISOString(), next);
    const before = cb.got.length;
    expect(await checkEvents(db, ctx)).toBe(0);
    expect(cb.got.length).toBe(before);
    expect(listSubscriptions(db)[0]!.active).toBe(false);
  });

  it('a schedule can wake through MCP Events: schedule.fired goes to the connection’s subscriptions', async () => {
    registerEventRoute();
    const cb = callback();
    const { rpc, db, deps, app } = await start(cb.impl);
    setQuietHours(db, null);
    await rpc('events/subscribe', { name: 'schedule.fired', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: secretOf() } });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    const s = createSchedule(db, { name: 'Morning work', rule: { type: 'daily', at: '07:30' }, principal_id: app.id, route: { kind: 'mcp-events' } });
    expect(await runScheduleNow(db, s.id, { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(cb.impl) })).toMatchObject({ state: 'delivered' });
    expect(cb.got.at(-1)!.json).toMatchObject({ name: 'schedule.fired', data: { schedule_id: s.id, schedule: 'Morning work', pending: 1 } });
    expect(listRuns(db, s.id)[0]!.state).toBe('delivered');
  });
});

/** The connector seal key the app used (start() points it at a file in a temporary folder). */
function awaitKey(deps: ReturnType<typeof makeDeps>): Buffer {
  return sealKey(deps.config);
}

describe('QC384: event access, delivery and limits', () => {
  const sub = (rpc: Awaited<ReturnType<typeof start>>['rpc'], name: string, secret = secretOf(), url = CALLBACK, args: Record<string, unknown> = {}) =>
    rpc('events/subscribe', { name, arguments: args, delivery: { mode: 'webhook', url, secret } });

  it('QC384-1 and 10: a retry is checked against what may be read now; removing a subscription calls off its deliveries', async () => {
    let status = 503;
    const got: Record<string, unknown>[] = [];
    const impl = (async (_i: string | URL | Request, init?: RequestInit) => {
      const json = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (json.type === 'verification') return new Response(JSON.stringify({ challenge: json.challenge }), { status: 200 });
      got.push(json);
      return new Response('', { status });
    }) as typeof fetch;
    const { rpc, db, deps } = await start(impl);
    await sub(rpc, 'records.new');
    const ctx = { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(impl) };
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Note A.', originKind: 'owner', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Note B.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET created_at = ? WHERE id IN (?, ?)').run(new Date(Date.now() + 1000).toISOString(), a, b);
    expect(await checkEvents(db, ctx)).toBe(1);
    expect(got[0]!.data).toMatchObject({ count: 2 });
    // B being deleted before the retry: it isn't named, and the count follows.
    db.prepare("UPDATE records SET lifecycle_state = 'deletion_pending' WHERE id = ?").run(b);
    status = 202;
    await retryWakes(db, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: Date.now() + 61_000 });
    expect(got[1]!.data).toEqual({ count: 1, record_ids: [a] });
    // A failed event, then the subscription removed: nothing more is sent, even if it is made again.
    status = 503;
    const c = insertRecord(db, { kind: 'source', type: 'note', title: 'C', source: 'manual', bodyMd: 'Note C.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(new Date(Date.now() + 2000).toISOString(), c);
    db.prepare('UPDATE event_subscriptions SET last_sent_at = NULL').run();
    expect(await checkEvents(db, ctx)).toBe(1);
    const sentSoFar = got.length;
    await rpc('events/unsubscribe', { name: 'records.new', arguments: {}, delivery: { url: CALLBACK } });
    await sub(rpc, 'records.new');
    status = 202;
    await retryWakes(db, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: Date.now() + 61_000 });
    expect(got.length).toBe(sentSoFar);
  });

  it('QC384-2: a revoked sign-in ends its subscriptions', async () => {
    const cb = callback();
    const { rpc, db, deps } = await start(cb.impl);
    await sub(rpc, 'records.new');
    db.prepare('UPDATE oauth_tokens SET revoked_at = unixepoch()').run();
    const r = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Note A.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(new Date(Date.now() + 1000).toISOString(), r);
    expect(await checkEvents(db, { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(cb.impl) })).toBe(0);
    expect(listSubscriptions(db)[0]!.active).toBe(false);
  });

  it('QC384-4, 8, 9: exact arguments; the limit holds under concurrent subscribes; a new secret is verified', async () => {
    const cb = callback();
    const { rpc, db, app } = await start(cb.impl);
    for (const args of [{ constructor: ['x'] }, { toString: 'x' }, { project: ['a'] }, { project: 7 }]) {
      const r = await sub(rpc, 'records.new', secretOf(), CALLBACK, args as Record<string, unknown>);
      expect(r.json.error!.code).toBe(-32602);
      expect(r.json.error!.message).not.toMatch(/constructor|toString/);
    }
    // 19 made, then two at once: only one more.
    for (let i = 0; i < 19; i++) {
      db.prepare("INSERT INTO event_subscriptions (id, principal_id, name, args, url_sealed, url_hash, secret_sealed, ttl_ms, refresh_before, state, created_at, updated_at) VALUES (?, ?, 'records.new', '{}', 'x', 'x', 'x', 1, '2999-01-01', '{}', 'x', 'x')").run(`sub_fill${i}`, app.id);
    }
    const both = await Promise.all([sub(rpc, 'records.new', secretOf(), 'https://hooks.chatgpt.example/one'), sub(rpc, 'records.new', secretOf(), 'https://hooks.chatgpt.example/two')]);
    expect(both.filter((r) => r.json.result).length).toBe(1);
    expect(both.filter((r) => r.json.error?.code === -32025).length).toBe(1);
    db.prepare("DELETE FROM event_subscriptions WHERE id LIKE 'sub_fill%'").run();
    // Unsubscribed, then the same address with another secret: challenged again.
    const before = cb.got.filter((g) => g.json.type === 'verification').length;
    await rpc('events/unsubscribe', { name: 'records.new', arguments: {}, delivery: { url: 'https://hooks.chatgpt.example/one' } });
    await rpc('events/unsubscribe', { name: 'records.new', arguments: {}, delivery: { url: 'https://hooks.chatgpt.example/two' } });
    await sub(rpc, 'records.new', secretOf(), 'https://hooks.chatgpt.example/one');
    expect(cb.got.filter((g) => g.json.type === 'verification').length).toBe(before + 1);
  });

  it('QC384-17 and 18: anonymous discovery is advertised; a batch must match the method header', async () => {
    const { base, token } = await start();
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const d = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } }),
    });
    expect(d.status).toBe(200);
    expect(await d.text()).toMatch(/"events":\{\}/);
    const batch = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-method': 'tools/list' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'events/list', params: {} }]),
    });
    expect(batch.status).toBe(400);
  });
});

describe('QC384: runs', () => {
  it('QC384-14 and 15: a run keeps the items it used; stopping a due run in flight blocks until its next occurrence', async () => {
    const { db } = makeDeps();
    setQuietHours(db, null);
    const worker = createPrincipal(db, { kind: 'assistant', name: 'Claude Code' });
    const ids = Array.from({ length: 3 }, (_, i) =>
      createWorkItem(db, 'summarize', [insertRecord(db, { kind: 'source', type: 'note', title: `P${i}`, source: 'manual', bodyMd: `Plan ${i} notes.`, originKind: 'owner', reviewState: 'confirmed' })])!,
    );
    const s = createSchedule(db, { name: 'P', rule: { type: 'interval', minutes: 60 }, principal_id: worker.id, route: { kind: 'pull' }, items_per_run: 3 });
    await runScheduleNow(db, s.id, { sealKey: () => Buffer.alloc(32), playbooksDir: PLAYBOOKS_DIR });
    // As a run begun before the ledger: two used, none recorded.
    db.prepare("UPDATE schedule_runs SET items_handed = 2, state = 'started'").run();
    noteRunHandout(db, worker.id, [ids[0]!]);
    expect(runGate(db, worker.id).blocked).toMatch(/limit of 3/);
    // The schedule's next run already past (a due run being sent): the block still lasts until a future one.
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), s.id);
    const run = stopRun(db, listRuns(db, s.id)[0]!.id);
    expect(run.blocking).toBe(true);
  });
});

describe('QC385: fan-out', () => {
  it('QC385-3: one subscriber delivered, another failing: the other is still retried', async () => {
    registerEventRoute();
    const statusFor = new Map<string, number[]>();
    const sent: string[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      const json = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (json.type === 'verification') return new Response(JSON.stringify({ challenge: json.challenge }), { status: 200 });
      const url = String(input);
      sent.push(url);
      const q = statusFor.get(url) ?? [202];
      return new Response('', { status: q.length > 1 ? q.shift()! : q[0]! });
    }) as typeof fetch;
    const { rpc, db, deps, app } = await start(impl);
    setQuietHours(db, null);
    const A = 'https://hooks.chatgpt.example/a';
    const B = 'https://hooks.chatgpt.example/b';
    statusFor.set(B, [503, 202]);
    for (const url of [A, B]) await rpc('events/subscribe', { name: 'schedule.fired', arguments: {}, delivery: { mode: 'webhook', url, secret: secretOf() } });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan notes for the launch.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    const s = createSchedule(db, { name: 'Morning work', rule: { type: 'daily', at: '07:30' }, principal_id: app.id, route: { kind: 'mcp-events' } });
    expect(await runScheduleNow(db, s.id, { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(impl) })).toMatchObject({ state: 'delivered' });
    await retryWakes(db, { sealKey: () => awaitKey(deps), poster: posterFromFetch(impl), nowMs: Date.now() + 61_000 });
    expect(sent.filter((u) => u === B)).toHaveLength(2);
    expect(sent.filter((u) => u === A)).toHaveLength(1);
  });
});

describe('brief.changed (J)', () => {
  it('is sent when the brief it reads changes, not for the briefs already there', async () => {
    const cb = callback();
    const { rpc, db, deps } = await start(cb.impl);
    const brief = (body: string, basis: string) => {
      const id = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: body, originKind: 'ai', reviewState: 'unreviewed' });
      afterBrief(db, { project: 'Launch', project_folded: 'launch', basis }, id);
      return id;
    };
    const a = brief('## Status\nMarch.', 'b1');
    await rpc('events/subscribe', { name: 'brief.changed', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: secretOf() } });
    const ctx = { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(cb.impl) };
    // The brief there when it subscribed isn't sent.
    expect(await checkEvents(db, ctx)).toBe(0);
    setReviewState(db, a, 'confirmed');
    const b = brief('## Status\nApril.', 'b2');
    // An app of the owner's reads the newest: the pending one.
    expect(await checkEvents(db, ctx)).toBe(1);
    expect(cb.got.at(-1)!.json.data).toEqual({ briefs: [{ project: 'Launch', brief_record_id: b, pending: true }] });
    db.prepare('UPDATE event_subscriptions SET last_sent_at = NULL').run();
    expect(await checkEvents(db, ctx)).toBe(0);
    // QC390-7: accepting it (same record, no longer waiting) and editing it are changes too.
    setReviewState(db, b, 'confirmed');
    expect(await checkEvents(db, ctx)).toBe(1);
    expect(cb.got.at(-1)!.json.data).toEqual({ briefs: [{ project: 'Launch', brief_record_id: b, pending: false }] });
    db.prepare('UPDATE event_subscriptions SET last_sent_at = NULL').run();
    ownerEditRecord(db, b, { bodyMd: '## Status\nApril, confirmed.' });
    expect(await checkEvents(db, ctx)).toBe(1);
  });

  it('QC390-6: a change between subscribing and the first check is sent', async () => {
    const cb = callback();
    const { rpc, db, deps } = await start(cb.impl);
    const id = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: '## Status\nMarch.', originKind: 'ai', reviewState: 'unreviewed' });
    afterBrief(db, { project: 'Launch', project_folded: 'launch', basis: 'b1' }, id);
    await rpc('events/subscribe', { name: 'brief.changed', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: secretOf() } });
    const next = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: '## Status\nApril.', originKind: 'ai', reviewState: 'unreviewed' });
    afterBrief(db, { project: 'Launch', project_folded: 'launch', basis: 'b2' }, next);
    expect(await checkEvents(db, { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(cb.impl) })).toBe(1);
    expect(cb.got.at(-1)!.json.data).toEqual({ briefs: [{ project: 'Launch', brief_record_id: next, pending: false }] });
  });
});

describe('QC391', () => {
  it('QC391-4: a retry never sends a brief newer than the one it was decided for; the newer one is sent once, after', async () => {
    let status = 503;
    const got: Record<string, unknown>[] = [];
    const impl = (async (_i: string | URL | Request, init?: RequestInit) => {
      const json = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (json.type === 'verification') return new Response(JSON.stringify({ challenge: json.challenge }), { status: 200 });
      got.push(json);
      return new Response('', { status });
    }) as typeof fetch;
    const { rpc, db, deps } = await start(impl);
    const brief = (body: string, basis: string) => {
      const id = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Launch: current state', project: 'Launch', source: 'tensorbank', bodyMd: body, originKind: 'ai', reviewState: 'unreviewed' });
      afterBrief(db, { project: 'Launch', project_folded: 'launch', basis }, id);
      return id;
    };
    brief('## Status\nMarch.', 'b1');
    await rpc('events/subscribe', { name: 'brief.changed', arguments: {}, delivery: { mode: 'webhook', url: CALLBACK, secret: secretOf() } });
    const ctx = { sealKey: () => awaitKey(deps), playbooksDir: PLAYBOOKS_DIR, poster: posterFromFetch(impl) };
    brief('## Status\nApril.', 'b2');
    expect(await checkEvents(db, ctx)).toBe(1); // sent, and failed
    const c = brief('## Status\nMay.', 'b3');
    status = 202;
    await retryWakes(db, { sealKey: ctx.sealKey, poster: ctx.poster, nowMs: Date.now() + 61_000 });
    // The retry had nothing still current to say: not sent.
    expect(got.filter((g) => (g.data as { briefs: { brief_record_id: string }[] }).briefs.some((b) => b.brief_record_id === c))).toHaveLength(0);
    db.prepare('UPDATE event_subscriptions SET last_sent_at = NULL').run();
    expect(await checkEvents(db, ctx)).toBe(1);
    expect(got.at(-1)!.data).toEqual({ briefs: [{ project: 'Launch', brief_record_id: c, pending: false }] });
    db.prepare('UPDATE event_subscriptions SET last_sent_at = NULL').run();
    expect(await checkEvents(db, ctx)).toBe(0);
  });
});
