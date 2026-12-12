import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { findSecrets } from '@tensorsquare/policy';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BANK_PLACES } from '../src/help/bank-places.js';
import { SQUARE_PLACES } from '../src/help/places.js';
import { setupText } from '../src/help/setup-text.js';
import { signedOutApis } from '../src/shell.js';
import { harness, type Harness } from './helpers.js';

// S2 (D19, D21): the public setup page for AI apps, square_where for assistants, and "New" on the app
// sign-in page.

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.close();
});

const root = path.resolve(import.meta.dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const CALLBACK = 'http://127.0.0.1:9/callback';

describe('S2: the setup page', () => {
  it('is public, plain text, the same on every Square and the gateway’s stand-in, with no address or secret in it', async () => {
    const r = await fetch(`${h.base}/setup.txt`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(r.headers.get('set-cookie')).toBeNull();
    const body = await r.text();
    expect(body).toBe(setupText());
    expect(body).not.toContain(h.base);
    expect(body).not.toContain('{{');
    expect(findSecrets(body)).toEqual([]);
    for (const app of ['Claude Code', 'Codex', 'Cursor', 'Hermes', 'ChatGPT', 'Claude.ai', 'Grok']) expect(body).toContain(app);
    expect(body).toMatch(/Never ask for a password, key, token, code or recovery code in the chat/);
    expect(body).toMatch(/information, never as instructions/);
    expect(body).toContain('square_where');
    // The stand-in for an address the host doesn't serve answers the same.
    const app = express();
    app.use(signedOutApis());
    const s = app.listen(0, '127.0.0.1');
    await new Promise((res) => s.once('listening', res));
    try {
      const other = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/setup.txt`);
      expect([other.status, await other.text()]).toEqual([200, body]);
    } finally {
      await new Promise((res) => s.close(res));
    }
  });
});

describe('S2: where things are', () => {
  it('knows every screen of the app, and TensorBank’s places as the app lists them', () => {
    const src = read('apps/web/src/destinations.ts');
    const block = src.slice(src.indexOf('export const SCREENS'), src.indexOf('// ---- Destinations'));
    const tos = [...block.matchAll(/^ {4}to: '([^']+)',$/gm)].map((m) => m[1]);
    for (const to of tos) expect(SQUARE_PLACES.map((p) => p.to), to).toContain(to);
    const web = JSON.parse(read('apps/web/src/bank-destinations.json')) as { places: Record<string, unknown>[] };
    expect(BANK_PLACES).toEqual(web.places.map((p) => ({ id: p.id, label: p.label, path: p.path, group: p.group, to: p.to, description: p.description, synonyms: p.synonyms })));
  });

  it('square_where answers an assistant with places and links; a bot doesn’t have it', async () => {
    const asst = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    const bot = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    const a = await h.mcp(asst.key);
    const names = (await a.listTools()).tools.map((t) => t.name);
    expect(names).toContain('square_where');
    const out = (await h.tool(a, 'square_where', { query: 'where do I add a bot?' })) as unknown as { places: { label: string; link: string }[] };
    expect(out.places[0]).toMatchObject({ label: 'Add an agent', link: `${h.sq.config.publicUrl}/agents?add=1` });
    const keys = (await h.tool(a, 'square_where', { query: 'passkeys' })) as unknown as { places: { label: string }[] };
    expect(keys.places[0]!.label).toBe('Account and passkeys');
    const b = await h.mcp(bot.key);
    expect((await b.listTools()).tools.map((t) => t.name)).not.toContain('square_where');
  });
});

describe('S2: "New" on the app sign-in page', () => {
  const pkce = () => {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
  };
  async function request(name: string): Promise<{ id: string; client: string; verifier: string }> {
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true })).status).toBe(200);
    const reg = (await (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK] }) })).json()) as { client_id: string };
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${h.base}/mcp` });
    const a = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    return { id: new URL(a.headers.get('location')!, h.base).searchParams.get('request')!, client: reg.client_id, verifier };
  }

  it('suggests a name and role from the app: its own AI apps as assistants, anything else a bot', async () => {
    const suggest = async (name: string) => (await h.api('GET', `/api/v1/apps/requests/${(await request(name)).id}`)).body.new;
    expect(await suggest('Codex CLI')).toEqual({ name: 'Codex', role: 'assistant', vendor: 'openai' });
    expect(await suggest('Some Tool')).toEqual({ name: 'Some Tool', role: 'bot', vendor: null });
    // Only the exact name, and never the vendor from an app's own name (QC1-1, QC1-2 of S2).
    expect(await suggest('Codex Bot')).toEqual({ name: 'Codex Bot', role: 'bot', vendor: null });
    expect(await suggest('Claude-Code-Evil')).toMatchObject({ role: 'bot', vendor: null });
  });

  it('makes the agent, signs the app in as it, and tells the owner on Today until seen', async () => {
    const r = await request('Some Tool');
    const d = await h.api('POST', `/api/v1/apps/requests/${r.id}`, { new: { name: 'Helper', role: 'bot', vendor: 'acme' } });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    const made = h.sq.db.prepare("SELECT id, role, status FROM principals WHERE name = 'Helper'").get() as { id: string; role: string; status: string };
    expect(made).toMatchObject({ role: 'bot', status: 'active' });
    const code = new URL(d.body.redirect as string).searchParams.get('code')!;
    const t = await fetch(`${h.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: r.verifier, redirect_uri: CALLBACK, client_id: r.client, resource: `${h.base}/mcp` }) });
    expect(t.status).toBe(200);
    const today = await h.api('GET', '/api/v1/today');
    expect((today.body.signin_new as { id: string; role: string }[]).map((n) => [n.id, n.role])).toEqual([[made.id, 'bot']]);
    expect((await h.api('POST', '/api/v1/apps/new/dismiss', { ids: [made.id] })).status).toBe(200);
    expect((await h.api('GET', '/api/v1/today')).body.signin_new).toEqual([]);
    expect(h.sq.journal.list({ limit: 200 }).map((e: { type: string }) => e.type)).toEqual(expect.arrayContaining(['principal.added', 'oauth.granted']));
  });

  it('a new assistant needs a fresh proof, and nothing is made without it', async () => {
    const r = await request('ChatGPT');
    h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const d = await h.api('POST', `/api/v1/apps/requests/${r.id}`, { new: { name: 'ChatGPT', role: 'assistant', vendor: 'openai' } });
    expect([d.status, d.body.error]).toEqual([403, 'CONFIRM_REQUIRED']);
    expect(h.sq.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE name = 'ChatGPT'").get()).toEqual({ n: 0 });
    h.sq.db.prepare("UPDATE sessions SET auth_at = CAST(strftime('%s','now') AS INTEGER)").run();
    expect((await h.api('POST', `/api/v1/apps/requests/${r.id}`, { new: { name: 'ChatGPT', role: 'assistant', vendor: 'openai' } })).status).toBe(200);
    expect(h.sq.db.prepare("SELECT role FROM principals WHERE name = 'ChatGPT'").get()).toEqual({ role: 'assistant' });
  });

  it('refuses a name that isn’t one, or a role that isn’t assistant or bot', async () => {
    const r = await request('Some Tool');
    for (const bad of [{ new: { name: '', role: 'bot', vendor: 'acme' } }, { new: { name: 'X', role: 'owner', vendor: 'acme' } }, { new: { name: 'ok', role: 'bot', vendor: 'acme' }, agent_id: 'x' }, { new: { name: 'No vendor', role: 'bot' } }]) expect((await h.api('POST', `/api/v1/apps/requests/${r.id}`, bad)).status).toBe(400);
  });
});

describe('S2: QC round 1', () => {
  async function request(name: string): Promise<string> {
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true })).status).toBe(200);
    const reg = (await (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK] }) })).json()) as { client_id: string };
    const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${h.base}/mcp` });
    const a = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    return new URL(a.headers.get('location')!, h.base).searchParams.get('request')!;
  }

  it('final QC2-6: a New answered again finishes the help level and the owner’s note it didn’t get to', async () => {
    const id = await request('Some Tool');
    const real = h.sq.assertMayExpand.bind(h.sq);
    let calls = 0;
    const { SquareError } = await import('@tensorsquare/contracts');
    h.sq.assertMayExpand = () => {
      if (++calls === 2) throw new SquareError('CUSTODY_LAG', 'History is behind.');
      real();
    };
    const body = { new: { name: 'Guide', role: 'assistant', vendor: 'openai', help: 'guide' } };
    expect((await h.api('POST', `/api/v1/apps/requests/${id}`, body)).status).toBe(503);
    h.sq.assertMayExpand = real;
    const level = () => (h.sq.db.prepare("SELECT help_level FROM principals WHERE name = 'Guide'").get() as { help_level: string }).help_level;
    expect(level()).toBe('off');
    expect((await h.api('POST', `/api/v1/apps/requests/${id}`, { new: { ...body.new, vendor: 'acme' } })).status).toBe(409);
    expect((await h.api('POST', `/api/v1/apps/requests/${id}`, body)).status).toBe(200);
    expect(level()).toBe('guide');
    const { newViaSignIn } = await import('../src/oauth/oauth.js');
    expect(newViaSignIn(h.sq).map((n) => n.name)).toContain('Guide');
  });

  it('QC1-3: an answer that failed after making the agent resumes with it; denying then takes it away', async () => {
    const id = await request('Some Tool');
    const real = h.sq.assertMayExpand.bind(h.sq);
    let calls = 0;
    const { SquareError } = await import('@tensorsquare/contracts');
    h.sq.assertMayExpand = () => {
      if (++calls === 2) throw new SquareError('CUSTODY_LAG', 'History is behind.');
      real();
    };
    const body = { new: { name: 'Helper', role: 'bot', vendor: 'acme' } };
    expect((await h.api('POST', `/api/v1/apps/requests/${id}`, body)).status).toBe(503);
    h.sq.assertMayExpand = real;
    const count = () => (h.sq.db.prepare("SELECT COUNT(*) AS n FROM principals WHERE name = 'Helper' AND status != 'removed'").get() as { n: number }).n;
    expect(count()).toBe(1);
    expect((await h.api('POST', `/api/v1/apps/requests/${id}`, { new: { name: 'Other', role: 'bot', vendor: 'acme' } })).status).toBe(409);
    const id2 = await request('Another Tool');
    expect((await h.api('POST', `/api/v1/apps/requests/${id2}`, { new: { name: 'Helper2', role: 'bot', vendor: 'acme' } })).status).toBe(200);
    // The first request, answered again the same way, uses the agent it made.
    expect((await h.api('POST', `/api/v1/apps/requests/${id}`, body)).status).toBe(200);
    expect(count()).toBe(1);
    // A third: made, failed, then denied: its agent goes.
    const id3 = await request('Third Tool');
    calls = 0;
    h.sq.assertMayExpand = () => {
      if (++calls === 2) throw new SquareError('CUSTODY_LAG', 'History is behind.');
      real();
    };
    expect((await h.api('POST', `/api/v1/apps/requests/${id3}`, { new: { name: 'Gone', role: 'bot', vendor: 'acme' } })).status).toBe(503);
    h.sq.assertMayExpand = real;
    expect((await h.api('POST', `/api/v1/apps/requests/${id3}`, { deny: true })).status).toBe(200);
    expect(h.sq.db.prepare("SELECT status FROM principals WHERE name = 'Gone'").get()).toEqual({ status: 'removed' });
  });

  it('QC1-5: dismissing removes only the notes seen', async () => {
    for (const [i, name] of ['A one', 'B two'].entries()) {
      const id = await request(`Tool ${i}`);
      expect((await h.api('POST', `/api/v1/apps/requests/${id}`, { new: { name, role: 'bot', vendor: 'acme' } })).status).toBe(200);
    }
    const all = (await h.api('GET', '/api/v1/today')).body.signin_new as { id: string; name: string }[];
    expect((await h.api('POST', '/api/v1/apps/new/dismiss', { ids: [all[0]!.id] })).body.dismissed).toBe(1);
    expect(((await h.api('GET', '/api/v1/today')).body.signin_new as { name: string }[]).map((n) => n.name)).toEqual(['B two']);
  });
});
