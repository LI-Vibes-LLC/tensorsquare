import { createHash, createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_AGENT_RULES } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

// B9: sign-in for apps (oauth/oauth.ts). L0: the contract, against a local client; live apps are pending.

let h: Harness;
let builder: { id: string; key: string };

beforeEach(async () => {
  h = await harness();
  builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
});

afterEach(async () => {
  await h.close();
});

const CALLBACK = 'http://127.0.0.1:9/callback';
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function turnOn() {
  expect((await h.api('PUT', '/api/v1/apps', { enabled: true })).status).toBe(200);
}

async function register(redirect = CALLBACK) {
  const r = await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Local app', redirect_uris: [redirect] }) });
  return { status: r.status, body: (await r.json()) as Record<string, string> };
}

async function authorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', resource: `${h.base}/mcp`, ...extra });
  return fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
}

const token = async (form: Record<string, string>) => {
  const r = await fetch(`${h.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  return { status: r.status, body: (await r.json()) as Record<string, string | number> };
};

/** The whole flow, as a local app would: register, authorize, the owner allows, exchange. */
async function signIn() {
  const c = (await register()).body;
  const { verifier, challenge } = pkce();
  const a = await authorize(c.client_id!, challenge);
  const request = new URL(a.headers.get('location')!, h.base).searchParams.get('request')!;
  const d = await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: builder.id });
  const back = new URL(d.body.redirect as string);
  const t = await token({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CALLBACK, client_id: c.client_id!, resource: `${h.base}/mcp` });
  return { client: c, verifier, back, code: back.searchParams.get('code')!, t };
}

const whoami = async (bearer: string) => {
  const r = await fetch(`${h.base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } }),
  });
  return { status: r.status, text: await r.text(), challenge: r.headers.get('www-authenticate') };
};

describe('B9: sign-in for apps', () => {
  it('is off until the owner turns it on: its addresses are the one not-found answer, and the challenge names nothing', async () => {
    const missing = await fetch(`${h.base}/.well-known/no-such-thing`);
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp', '/oauth/authorize']) {
      const r = await fetch(`${h.base}${p}`);
      expect(r.status).toBe(missing.status);
      expect(await r.text()).toBe(await (await fetch(`${h.base}/.well-known/no-such-thing`)).text());
    }
    expect((await whoami('tsat_nothing')).challenge ?? '').not.toContain('resource_metadata');
    void missing;
  });

  it('publishes discovery once on: the resource is this Square’s /mcp, PKCE S256 only, no client secrets', async () => {
    await turnOn();
    const pr = (await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(pr.resource).toBe(`${h.base}/mcp`);
    const as = (await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.token_endpoint_auth_methods_supported).toEqual(['none']);
    expect((await whoami('tsat_nothing')).challenge).toContain('resource_metadata');
  });

  it('registers only callbacks on the allow-list or loopback', async () => {
    await turnOn();
    expect((await register('https://evil.example/cb')).status).toBe(400);
    expect((await register('http://evil.example/cb')).status).toBe(400);
    expect((await register('https://chatgpt.com/connector_platform_oauth_redirect')).status).toBe(201);
    expect((await register(CALLBACK)).status).toBe(201);
  });

  it('a full sign-in: the app becomes the agent the owner chose, and nothing more', async () => {
    await turnOn();
    const { back, t } = await signIn();
    expect(back.searchParams.get('state')).toBe('st-1');
    expect(back.searchParams.get('iss')).toBe(h.base);
    expect(t.status).toBe(200);
    const access = t.body.access_token as string;
    expect(access.startsWith('tsat_')).toBe(true);
    expect((await whoami(access)).status).toBe(200);
    const app = await h.mcp(access);
    expect((await h.tool(app, 'square_whoami')).name).toBe('Builder');
    const grants = (await h.api('GET', '/api/v1/apps')).body.grants as { agent_name: string; client_name: string }[];
    expect(grants).toEqual([expect.objectContaining({ agent_name: 'Builder', client_name: 'Local app' })]);
  });

  it('never redirects to a callback the app didn’t register, and refuses a resource that isn’t this Square', async () => {
    await turnOn();
    const c = (await register()).body;
    const { challenge } = pkce();
    const bad = await authorize(c.client_id!, challenge, { redirect_uri: 'http://127.0.0.1:9/elsewhere' });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('location')).toBeNull();
    const unknown = await authorize('ocl_nobody', challenge);
    expect(unknown.status).toBe(400);
    const wrong = await authorize(c.client_id!, challenge, { resource: 'https://other.example/mcp' });
    expect(new URL(wrong.headers.get('location')!).searchParams.get('error')).toBe('invalid_target');
  });

  it('a denial goes back as access_denied and grants nothing', async () => {
    await turnOn();
    const c = (await register()).body;
    const a = await authorize(c.client_id!, pkce().challenge);
    const request = new URL(a.headers.get('location')!, h.base).searchParams.get('request')!;
    const d = await h.api('POST', `/api/v1/apps/requests/${request}`, { deny: true });
    expect(new URL(d.body.redirect as string).searchParams.get('error')).toBe('access_denied');
    expect((await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: builder.id })).status).toBe(404);
    expect((await h.api('GET', '/api/v1/apps')).body.grants).toEqual([]);
  });

  it('a code is spent by any attempt; a reused code ends the grant', async () => {
    await turnOn();
    const { client, verifier, code, t } = await signIn();
    const again = await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: client.client_id! });
    expect(again.body.error).toBe('invalid_grant');
    expect((await whoami(t.body.access_token as string)).status).toBe(401);
  });

  it('a wrong verifier fails and spends the code', async () => {
    await turnOn();
    const c = (await register()).body;
    const { verifier, challenge } = pkce();
    const a = await authorize(c.client_id!, challenge);
    const request = new URL(a.headers.get('location')!, h.base).searchParams.get('request')!;
    const code = new URL((await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: builder.id })).body.redirect as string).searchParams.get('code')!;
    expect((await token({ grant_type: 'authorization_code', code, code_verifier: pkce().verifier, redirect_uri: CALLBACK, client_id: c.client_id! })).body.error).toBe('invalid_grant');
    expect((await token({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: c.client_id! })).body.error).toBe('invalid_grant');
  });

  it('refresh tokens rotate; a used one presented again ends the grant', async () => {
    await turnOn();
    const { client, t } = await signIn();
    const r1 = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token as string, client_id: client.client_id! });
    expect(r1.status).toBe(200);
    expect(r1.body.refresh_token).not.toBe(t.body.refresh_token);
    const replay = await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token as string, client_id: client.client_id! });
    expect(replay.body.error).toBe('invalid_grant');
    expect((await whoami(r1.body.access_token as string)).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: r1.body.refresh_token as string, client_id: client.client_id! })).body.error).toBe('invalid_grant');
  });

  it('access ends with the agent: disabled, its app’s tokens stop at once and don’t come back', async () => {
    await turnOn();
    const { client, t } = await signIn();
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'disabled', rules_rev: await h.rulesRev(builder.id) });
    expect((await whoami(t.body.access_token as string)).status).toBe(401);
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'active', rules_rev: await h.rulesRev(builder.id) });
    expect((await whoami(t.body.access_token as string)).status).toBe(401);
    expect((await token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token as string, client_id: client.client_id! })).body.error).toBe('invalid_grant');
  });

  it('the owner signs an app out, or turns sign-in off: its tokens stop', async () => {
    await turnOn();
    const one = await signIn();
    const grants = (await h.api('GET', '/api/v1/apps')).body.grants as { id: string }[];
    expect((await h.api('DELETE', `/api/v1/apps/grants/${grants[0]!.id}`)).status).toBe(200);
    expect((await whoami(one.t.body.access_token as string)).status).toBe(401);
    const two = await signIn();
    expect((await whoami(two.t.body.access_token as string)).status).toBe(200);
    expect((await h.api('PUT', '/api/v1/apps', { enabled: false })).status).toBe(200);
    expect((await whoami(two.t.body.access_token as string)).status).toBe(401);
    expect((await fetch(`${h.base}/.well-known/oauth-authorization-server`)).status).toBe(404);
  });

  it('agent keys keep working, sign-in on or off', async () => {
    expect((await whoami(builder.key)).status).toBe(200);
    await turnOn();
    expect((await whoami(builder.key)).status).toBe(200);
  });

  it('the owner’s side needs the owner', async () => {
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true }, { cookie: null })).status).toBe(401);
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true }, { csrf: null })).status).toBe(403);
  });
});

describe('B9: client ID metadata documents', () => {
  let doc: http.Server;
  let docUrl = '';
  let body: Record<string, unknown> = {};

  beforeEach(async () => {
    await h.close();
    doc = http.createServer((_req, res) => res.setHeader('content-type', 'application/json').end(JSON.stringify(body)));
    await new Promise<void>((r) => doc.listen(0, '127.0.0.1', r));
    const host = `127.0.0.1:${(doc.address() as AddressInfo).port}`;
    docUrl = `http://${host}/oauth/client.json`;
    h = await harness({ env: { TS_OAUTH_CIMD_HOSTS: host } });
    builder = await h.addAgent({ name: 'Builder', vendor: 'openai' });
    await turnOn();
  });

  afterEach(async () => {
    await new Promise((r) => doc.close(r));
  });

  it('a document from an allowed host that names itself is the client', async () => {
    body = { client_id: docUrl, client_name: 'ChatGPT (local stand-in)', redirect_uris: [CALLBACK] };
    const a = await authorize(docUrl, pkce().challenge);
    expect(a.status).toBe(302);
    const request = new URL(a.headers.get('location')!, h.base).searchParams.get('request')!;
    const d = await h.api('GET', `/api/v1/apps/requests/${request}`);
    expect(d.body.client).toEqual(expect.objectContaining({ kind: 'cimd', name: 'ChatGPT (local stand-in)' }));
  });

  it('a document naming another client, or asking for a secret, is refused', async () => {
    body = { client_id: 'http://127.0.0.1:1/other.json', redirect_uris: [CALLBACK] };
    expect((await authorize(docUrl, pkce().challenge)).status).toBe(400);
    body = { client_id: docUrl, redirect_uris: [CALLBACK], token_endpoint_auth_method: 'client_secret_basic' };
    expect((await authorize(docUrl, pkce().challenge)).status).toBe(400);
  });

  it('a document that prefers a signed key but also supports none (as ChatGPT’s does) signs in as a public client', async () => {
    body = { client_id: docUrl, client_name: 'ChatGPT', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] };
    expect((await authorize(docUrl, pkce().challenge)).status).toBe(302);
    body = { client_id: docUrl, client_name: 'Strict', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['private_key_jwt'] };
    h.sq.db.prepare('DELETE FROM oauth_clients').run();
    expect((await authorize(docUrl, pkce().challenge)).status).toBe(400);
  });

  it('a document from a host not on the list is never fetched', async () => {
    let fetched = false;
    const other = http.createServer((_req, res) => {
      fetched = true;
      res.end('{}');
    });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(other.address() as AddressInfo).port}/c.json`;
    expect((await authorize(url, pkce().challenge)).status).toBe(400);
    expect(fetched).toBe(false);
    await new Promise((r) => other.close(r));
  });
});

describe('B9: the apps an agent can be', () => {
  type S = { id: string; available: boolean; unavailable_reason: string | null; needs_sign_in: boolean; qualification: { live: string }; config?: { text: string } };
  it('declares each supported app, honest about what needs a public address, and none is live-qualified yet', async () => {
    const out = (await h.api('GET', '/api/v1/apps/integrations')).body as { mcp_url: string; surfaces: S[] };
    expect(out.mcp_url).toBe(`${h.base}/mcp`);
    const by = Object.fromEntries(out.surfaces.map((s) => [s.id, s]));
    for (const id of ['chatgpt', 'chatgpt_dot', 'claude_ai', 'grok', 'claude_code', 'codex', 'cursor', 't3', 'hermes', 'mcp', 'a2a']) expect(by[id]).toBeDefined();
    // This test Square is on loopback: apps on their vendor's servers can't reach it.
    expect(by.chatgpt!.available).toBe(false);
    expect(by.chatgpt!.unavailable_reason).toMatch(/public address/);
    expect(by.claude_code!.available).toBe(true);
    expect(by.chatgpt!.needs_sign_in).toBe(true);
    expect(out.surfaces.every((s) => s.qualification.live === 'pending')).toBe(true);
    // Templates only: no key is ever in it.
    expect(JSON.stringify(out)).not.toContain(builder.key);
    expect(by.cursor!.config!.text).toContain('{{KEY}}');
  });

  it('is the owner’s only', async () => {
    expect((await h.api('GET', '/api/v1/apps/integrations', undefined, { cookie: null })).status).toBe(401);
  });
});

describe('B9: wake-ups (AC-19)', () => {
  let rx: http.Server;
  let rxUrl = '';
  let got: { body: string; sig: string; id: string }[] = [];
  let status = 200;

  beforeEach(async () => {
    got = [];
    status = 200;
    rx = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        got.push({ body: b, sig: String(req.headers['x-square-signature'] ?? ''), id: String(req.headers['x-square-wake-id'] ?? '') });
        res.statusCode = status;
        res.end();
      });
    });
    await new Promise<void>((r) => rx.listen(0, '127.0.0.1', r));
    rxUrl = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/wake`;
  });

  afterEach(async () => {
    await new Promise((r) => rx.close(r));
  });

  const verify = (secret: string, w: { body: string; sig: string }) => {
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(w.sig);
    if (!m) return false;
    return require_hmac(secret, `${m[1]}.${w.body}`) === m[2];
  };

  async function setup() {
    // Waking is an external action the owner allows (QC25-5).
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { rules_rev: await h.rulesRev(builder.id), rules: [...DEFAULT_AGENT_RULES, { effect: 'allow', action: 'wake.subscribe', target: '*' }] });
    const b = await h.mcp(builder.key);
    const sub = (await h.tool(b, 'square_wake_subscribe', { url: rxUrl, ttl_minutes: 60 })).subscription as { id: string; secret: string; expires_at: string };
    const sender = await h.addAgent({ name: 'Sender', vendor: 'openai' });
    const s = await h.mcp(sender.key);
    return { b, sub, s };
  }

  it('something waiting: one signed wake with no content; nothing new, no wake; the inbox is the truth', async () => {
    const { b, sub, s } = await setup();
    expect(sub.secret.startsWith('tswk_')).toBe(true);
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'The secret plan is in drawer 7' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect(verify(sub.secret, got[0]!)).toBe(true);
    expect(got[0]!.body).not.toContain('drawer');
    expect(got[0]!.body).not.toContain('Sender');
    expect(JSON.parse(got[0]!.body)).toEqual(expect.objectContaining({ type: 'square.wake', seq: 1, subscription_id: sub.id }));
    await h.worker.network();
    expect(got).toHaveLength(1);
    expect(((await h.tool(b, 'square_inbox')).items as unknown[]).length).toBe(1);
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'And another' });
    await h.worker.network();
    expect(got).toHaveLength(2);
    expect(JSON.parse(got[1]!.body).seq).toBe(2);
  });

  it('unanswered: retried with backoff under the same id, never piling up a second wake', async () => {
    const { s } = await setup();
    status = 500;
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'one' });
    await h.worker.network();
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'two' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    status = 200;
    h.clock.advance(6_000);
    await h.worker.network();
    expect(got).toHaveLength(2);
    expect(got[1]!.id).toBe(got[0]!.id);
    // Then the second message gets its own wake.
    await h.worker.network();
    expect(got).toHaveLength(3);
    expect(JSON.parse(got[2]!.body).seq).toBe(2);
  });

  it('a subscription ends on time: no wakes after, no renewing it, subscribe again', async () => {
    const { b, sub, s } = await setup();
    h.clock.advance(61 * 60_000);
    await h.worker.maintain();
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'late' });
    await h.worker.network();
    expect(got).toHaveLength(0);
    expect((await h.tool(b, 'square_wake_renew', { subscription_id: sub.id })).error).toBeDefined();
    const again = (await h.tool(b, 'square_wake_subscribe', { url: rxUrl })).subscription as { id: string };
    expect(again.id).not.toBe(sub.id);
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('renewed in time, it keeps going', async () => {
    const { b, sub, s } = await setup();
    h.clock.advance(50 * 60_000);
    await h.worker.maintain();
    expect((await h.tool(b, 'square_wake_renew', { subscription_id: sub.id, ttl_minutes: 60 })).error).toBeUndefined();
    h.clock.advance(30 * 60_000);
    await h.worker.maintain();
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'still here' });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('disabling the agent ends its subscriptions and drops what was queued; paused, nothing is sent', async () => {
    const { s } = await setup();
    status = 500;
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'one' });
    await h.worker.network();
    expect(got).toHaveLength(1);
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'disabled', rules_rev: await h.rulesRev(builder.id) });
    status = 200;
    h.clock.advance(6_000);
    await h.worker.network();
    expect(got).toHaveLength(1);
    await h.api('PATCH', `/api/v1/agents/${builder.id}`, { status: 'active', rules_rev: await h.rulesRev(builder.id) });
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'two' });
    await h.worker.network();
    expect(got).toHaveLength(1);
  });

  it('unsubscribing ends it at once; at most two at a time; addresses with credentials are refused', async () => {
    const { b, sub, s } = await setup();
    expect((await h.tool(b, 'square_wake_unsubscribe', { subscription_id: sub.id })).ended).toBe(true);
    await h.tool(s, 'square_ask', { to: ['Builder'], text: 'one' });
    await h.worker.network();
    expect(got).toHaveLength(0);
    await h.tool(b, 'square_wake_subscribe', { url: rxUrl });
    await h.tool(b, 'square_wake_subscribe', { url: rxUrl });
    expect((await h.tool(b, 'square_wake_subscribe', { url: rxUrl })).error).toBe('CONFLICT');
    expect((await h.tool(b, 'square_wake_subscribe', { url: 'http://user:pw@127.0.0.1:1/x' })).error).toBe('INVALID_REQUEST');
  });
});

function require_hmac(secret: string, data: string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}
