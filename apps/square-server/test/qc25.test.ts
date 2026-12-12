import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES, findSecrets } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { egress } from '../src/connections/egress.js';
import { credentialLive, withCredential } from '../src/mcp/credential.js';
import { harness, type Harness } from './helpers.js';

// QC25: the first B9 round.

let h: Harness;
let builder: { id: string; key: string };
let rx: http.Server;
let rxUrl = '';
let got: string[] = [];

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
  got = [];
  rx = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push(b);
      res.end();
    });
  });
  await new Promise<void>((r) => rx.listen(0, '127.0.0.1', r));
  rxUrl = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/wake`;
});

afterEach(async () => {
  await new Promise((r) => rx.close(r));
  await h.close();
});

const allowWake = async (effect: 'allow' | 'deny' = 'allow') =>
  h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect, action: 'wake.subscribe', target: '*' }] });

describe('QC25: wake-ups', () => {
  it('QC25-5: only with the owner’s allowance, and a later deny drops what was queued', async () => {
    const b = await h.mcp(builder.key);
    expect((await h.tool(b, 'square_wake_subscribe', { url: rxUrl })).error).toBe('FORBIDDEN');
    await allowWake();
    expect((await h.tool(b, 'square_wake_subscribe', { url: rxUrl })).error).toBeUndefined();
    const sender = await h.addAgent({ name: 'Sender', vendor: 'openai' });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'hello' });
    await allowWake('deny');
    await h.worker.network();
    expect(got).toHaveLength(0);
  });

  it('QC25-11: an address carrying a credential is refused, encoded or not', async () => {
    await allowWake();
    const b = await h.mcp(builder.key);
    expect((await h.tool(b, 'square_wake_subscribe', { url: `${rxUrl}?token=${builder.key}` })).error).toBe('INVALID_REQUEST');
    expect((await h.tool(b, 'square_wake_subscribe', { url: `${rxUrl}?token=${encodeURIComponent(builder.key).replace('_', '%5F')}` })).error).toBe('INVALID_REQUEST');
  });

  it('QC25-12: paused, a wake waits; resumed, it is sent', async () => {
    await allowWake();
    const b = await h.mcp(builder.key);
    await h.tool(b, 'square_wake_subscribe', { url: rxUrl });
    const sender = await h.addAgent({ name: 'Sender', vendor: 'openai' });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'hello' });
    await h.api('POST', '/api/v1/pause', { paused: true });
    await h.worker.network();
    expect(got).toHaveLength(0);
    await h.api('POST', '/api/v1/pause', { paused: false });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('QC25-14: work already waiting when it subscribes gets its first wake', async () => {
    const sender = await h.addAgent({ name: 'Sender', vendor: 'openai' });
    await h.tool(await h.mcp(sender.key), 'square_ask', { to: ['Builder'], text: 'waiting already' });
    h.sq.db.prepare('DELETE FROM wake_marks').run();
    await allowWake();
    await h.tool(await h.mcp(builder.key), 'square_wake_subscribe', { url: rxUrl });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });
});

describe('QC25: sign-in for apps', () => {
  const CALLBACK = 'http://127.0.0.1:9/callback';
  const register = async (redirect: string, name = 'Local app') => {
    const r = await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }) });
    return { status: r.status, body: (await r.json()) as Record<string, string> };
  };

  it('QC25-3: the new credentials are found by the screen', () => {
    for (const p of ['tsat', 'tsrt', 'tsac', 'tswk']) expect(findSecrets(`${p}_${randomBytes(32).toString('base64url')}`).length).toBeGreaterThan(0);
  });

  it('QC25-4: a call whose sign-in ended sends nothing', async () => {
    expect(withCredential(() => false, () => credentialLive())).toBe(false);
    expect(credentialLive()).toBe(true);
    await expect(withCredential(() => false, () => egress(rxUrl, { method: 'POST', hosts: [new URL(rxUrl).host], allowPrivate: true, body: 'x' }))).rejects.toThrow(/Stopped before sending/);
    expect(got).toHaveLength(0);
  });

  it('QC25-6, QC25-10: the same registration is reused; encoded traversal out of an allowed prefix is refused', async () => {
    await h.api('PUT', '/api/v1/apps', { enabled: true });
    const a = await register(CALLBACK);
    const b = await register(CALLBACK);
    expect(b.body.client_id).toBe(a.body.client_id);
    expect((await register('https://chatgpt.com/connector/oauth/%2e%2e/%2e%2e/cb')).status).toBe(400);
    const clients = (await h.api('GET', '/api/v1/apps')).body.clients as { id: string }[];
    expect(clients).toHaveLength(1);
    expect((await h.api('DELETE', `/api/v1/apps/clients/${clients[0]!.id}`)).status).toBe(200);
    expect((await h.api('GET', '/api/v1/apps')).body.clients).toEqual([]);
  });

  it('QC25-16: an app signed in counts as the agent connecting', async () => {
    await h.api('PUT', '/api/v1/apps', { enabled: true });
    const c = (await register(CALLBACK)).body;
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: c.client_id!, redirect_uri: CALLBACK, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const a = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    const request = new URL(a.headers.get('location')!, h.base).searchParams.get('request')!;
    const code = new URL((await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: builder.id })).body.redirect as string).searchParams.get('code')!;
    const t = (await (await fetch(`${h.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: c.client_id! }) })).json()) as { access_token: string };
    await h.tool(await h.mcp(t.access_token), 'square_whoami');
    expect((h.sq.db.prepare('SELECT last_seen_at FROM principals WHERE id = ?').get(builder.id) as { last_seen_at: string | null }).last_seen_at).not.toBeNull();
  });
});
