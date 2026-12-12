import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bankGoogleLink, bankGoogleState, syncBankGoogle } from '../src/bank/google.js';
import { bankKeys } from '../src/bank/tokens.js';
import { setSetting } from '../src/db.js';
import { freePort, harness, type Harness } from './helpers.js';

// B16: the vault token source. The Bank's Google collectors read through the owner's Google connection in the Square:
// the Bank (the real fork, in this process, in Square mode) holds no Google credential, only a link, and asks the Square
// for an access token when it syncs.

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));

const ACCESS = 'ya29.canary-access-token-b16';
// The Bank's own token: a read-only refresh, never the connection's (QC51-7).
const COLLECT = 'ya29.collect-only-token-b16';
const REFRESH = '1//canary-refresh-token-b16';
const SCOPES = 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/calendar.readonly';

let key: Buffer;
let h: Harness;
let google: { base: string; server: Server; challenge: string | null; refreshes: number; broad: boolean; onRefresh: () => Promise<void>; onCode: () => void };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let bank: { db: any; config: any; servers: Server[]; dir: string; mode: any; client: any; sqGoogle: any };

async function fakeGoogle() {
  const g = { base: '', server: null as unknown as Server, challenge: null as string | null, refreshes: 0, broad: false, onRefresh: async () => undefined, onCode: () => undefined };
  const app = express();
  app.post('/token', express.urlencoded({ extended: false }), async (req, res) => {
    const b = req.body as Record<string, string>;
    if (b.client_id !== 'gclient-0001' || b.client_secret !== 'gsecret-0001') return void res.status(401).json({ error: 'invalid_client' });
    if (b.grant_type === 'authorization_code') {
      if (b.code !== 'good-code' || g.challenge !== createHash('sha256').update(b.code_verifier ?? '').digest('base64url')) return void res.status(400).json({ error: 'invalid_grant' });
      g.onCode();
      const idToken = `x.${Buffer.from(JSON.stringify({ email: 'tom@example.com', sub: 'sub-0001' })).toString('base64url')}.y`;
      return void res.json({ access_token: ACCESS, expires_in: 3600, refresh_token: REFRESH, scope: SCOPES, id_token: idToken });
    }
    if (b.grant_type === 'refresh_token' && b.refresh_token === REFRESH) {
      g.refreshes++;
      await g.onRefresh();
      // Narrowed as asked (or, `broad`, a Google that gives the whole grant anyway).
      if (b.scope) return void res.json({ access_token: COLLECT, expires_in: 3600, scope: g.broad ? `${SCOPES} https://www.googleapis.com/auth/gmail.send` : b.scope });
      return void res.json({ access_token: ACCESS, expires_in: 3600, scope: SCOPES });
    }
    res.status(400).json({ error: 'invalid_grant' });
  });
  app.post('/revoke', (_req, res) => void res.status(200).end());
  g.server = app.listen(0, '127.0.0.1');
  await new Promise((r) => g.server.once('listening', r));
  g.base = `http://127.0.0.1:${(g.server.address() as AddressInfo).port}`;
  return g;
}

async function startBank(k: Buffer) {
  const { loadConfig } = await bankModule('config.ts');
  const { openDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  const client = await bankModule('google/client.ts');
  const sqGoogle = await bankModule('square/google.ts');
  mode.setSquareMode(k);
  const admin = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-b16-bank-'));
  fs.writeFileSync(path.join(dir, 'connectors.key'), randomBytes(32).toString('base64url'));
  const config = loadConfig({ TB_PUBLIC_URL: 'http://127.0.0.1:9', TB_PUBLIC_PORT: '9', TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_CONNECTORS_KEY_FILE: path.join(dir, 'connectors.key'), TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = openDb(config.dbFile);
  const servers = [createAdminApp({ config, db, oauth: new OAuthService(db, config) }).listen(admin, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  return { db, config, servers, dir, mode, client, sqGoogle, adminUrl: `http://127.0.0.1:${admin}/` };
}

beforeEach(async () => {
  key = randomBytes(32);
  google = await fakeGoogle();
  const b = await startBank(key);
  bank = b;
  h = await harness({
    env: {
      TS_BANK_ADMIN_URL: b.adminUrl,
      TS_BANK_MCP_URL: 'http://127.0.0.1:9/mcp',
      // Google is off by default (N2): these tests are of the Google connection itself.
      TS_GOOGLE: 'on',
      TS_GOOGLE_AUTH_URL: `${google.base}/auth`,
      TS_GOOGLE_TOKEN_URL: `${google.base}/token`,
      TS_GOOGLE_REVOKE_URL: `${google.base}/revoke`,
      TS_GOOGLE_GMAIL_BASE: google.base,
      TS_GOOGLE_DRIVE_BASE: google.base,
    },
    beforeOpen: (dir) => {
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
    },
  });
  process.env.TB_SQUARE_URL = h.base;
});

afterEach(async () => {
  delete process.env.TB_SQUARE_URL;
  await h.close();
  await Promise.all(bank.servers.map((s) => new Promise((r) => s.close(r))));
  bank.db.close();
  fs.rmSync(bank.dir, { recursive: true, force: true });
  await new Promise((r) => google.server.close(r));
});

async function connectGoogle(collect: 'on' | 'off' = 'on'): Promise<string> {
  const r = await h.api('POST', '/api/v1/connections', { provider: 'google', name: 'Gmail', capabilities: { collect }, agents: [] });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const id = (r.body.connection as { id: string }).id;
  for (const [name, value] of [
    ['client_id', 'gclient-0001'],
    ['client_secret', 'gsecret-0001'],
  ] as const) {
    const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name });
    await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value });
  }
  const start = await h.api('POST', `/api/v1/connections/${id}/google/start`);
  const url = new URL(start.body.url as string);
  if (collect === 'on') expect(url.searchParams.get('scope')).toContain('calendar.readonly');
  google.challenge = url.searchParams.get('code_challenge');
  const done = await h.api('POST', '/api/v1/oauth/google/finish', { state: url.searchParams.get('state'), code: 'good-code' });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  h.sq.db.prepare("UPDATE connections SET status = 'connected' WHERE id = ?").run(id);
  return id;
}

const bankApi = () => new bank.client.GoogleApi(bank.db, loadBankSealKey(), fetch);
function loadBankSealKey(): Buffer {
  return createHash('sha256').update(fs.readFileSync(path.join(bank.dir, 'connectors.key'), 'utf8').trim()).digest();
}

describe('B16: the vault token source', () => {
  it('the Bank, linked by the Square, gets an access token from the Square, never a Google credential of its own', async () => {
    expect(bankGoogleState(h.sq).state).toBe('off');
    const id = await connectGoogle();
    expect(await syncBankGoogle(h.sq)).toBe('linked');
    expect(bankGoogleState(h.sq)).toEqual({ state: 'linked', connection_id: id });
    const row = bank.db.prepare('SELECT * FROM google_connection WHERE id = 1').get() as { token_sealed: string | null; client_sealed: string | null; account_email: string; scopes: string };
    expect(row.token_sealed).not.toBeNull();
    expect(row.client_sealed).toBeNull();
    expect(row.account_email).toBe('tom@example.com');
    // What the Bank keeps sealed is the link, not a refresh token.
    expect(bank.client.refreshToken(bank.db, loadBankSealKey())).toMatch(/^tensorsquare-link:/);
    const api = bankApi();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await (api as any).accessToken()).toBe(COLLECT);
    // Nothing changed: nothing sent again.
    expect(await syncBankGoogle(h.sq)).toBe('unchanged');
  });

  it('turned off in the Square, the Bank is unlinked at once and gets no token, even with a link it kept', async () => {
    const id = await connectGoogle();
    await syncBankGoogle(h.sq);
    const held = bank.client.refreshToken(bank.db, loadBankSealKey()) as string;
    const rev = ((await h.api('GET', `/api/v1/connections/${id}`)).body.connection as { rev: number }).rev;
    expect((await h.api('PATCH', `/api/v1/connections/${id}`, { expected_rev: rev, capabilities: { collect: 'off' } })).status).toBe(200);
    // Before the worker unlinks it, the Square already refuses the old link.
    const r = await bank.sqGoogle.squareAccessToken(bank.db, loadBankSealKey()).catch((e: Error & { status?: number }) => e);
    expect((r as { status?: number }).status).toBe(409);
    // Unlinked at once by the change itself (QC51-3), or by the next pass.
    await vi.waitFor(() => expect((bank.db.prepare('SELECT token_sealed FROM google_connection WHERE id = 1').get() as { token_sealed: string | null }).token_sealed).toBeNull());
    expect(await syncBankGoogle(h.sq)).toBe('unchanged');
    expect(bankGoogleLink(h.sq)).toBeNull();
    expect(held).toMatch(/^tensorsquare-link:/);
  });

  it('N2: with Google switched off, the Bank is unlinked, gets no token, and its Google screens aren’t reachable', async () => {
    await connectGoogle();
    expect(await syncBankGoogle(h.sq)).toBe('linked');
    (h.sq.config as { googleOn: boolean }).googleOn = false;
    expect(bankGoogleState(h.sq).state).toBe('off');
    const r = await bank.sqGoogle.squareAccessToken(bank.db, loadBankSealKey()).catch((e: Error & { status?: number }) => e);
    expect((r as { status?: number }).status).toBe(409);
    expect(await syncBankGoogle(h.sq)).toBe('unlinked');
    expect(bankGoogleLink(h.sq)).toBeNull();
    expect((bank.db.prepare('SELECT token_sealed FROM google_connection WHERE id = 1').get() as { token_sealed: string | null } | undefined)?.token_sealed ?? null).toBeNull();
    for (const [m, p] of [['GET', '/bank/api/google'], ['POST', '/bank/api/google/sync'], ['GET', '/bank/api/google/calendars'], ['PATCH', '/bank/api/google/labels/x']] as const) {
      const res = await h.api(m, p, m === 'GET' ? undefined : {});
      expect(res.status, p).toBe(404);
      expect(res.body.error).toBe('not_available');
    }
    expect((await h.api('GET', '/bank/api/session')).body.google).toBe(false);
  });

  it('paused, the Square gives no token and the link is withdrawn', async () => {
    await connectGoogle();
    await syncBankGoogle(h.sq);
    setSetting(h.sq.db, 'paused', '1');
    const r = await bank.sqGoogle.squareAccessToken(bank.db, loadBankSealKey()).catch((e: Error & { status?: number }) => e);
    expect((r as { status?: number }).status).toBe(409);
    expect(await syncBankGoogle(h.sq)).toBe('unlinked');
  });

  it('a call not signed with the shared key, replayed, or through the gateway is the one not-found answer', async () => {
    await connectGoogle();
    await syncBankGoogle(h.sq);
    const generation = (bank.client.refreshToken(bank.db, loadBankSealKey()) as string).slice('tensorsquare-link:'.length);
    const call = (auth: string, headers: Record<string, string> = {}) =>
      fetch(`${h.base}/bank-callback/google-token`, { method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify({ generation }) });
    const other = bankKeys(randomBytes(32));
    expect(other.verifyCallback('tsbk_x.y', 0)).toBeNull();
    expect((await call('tsbk_bm9wZQ.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).status).toBe(404);
    const good = bank.mode.squareCallbackToken('google-token') as string;
    expect((await call(good, { 'x-forwarded-for': '203.0.113.9' })).status).toBe(404);
    const ok = await call(good);
    expect(ok.status).toBe(200);
    const got = (await ok.json()) as { access_token: string; expires_at: number };
    expect(got.access_token).toBe(COLLECT);
    // Used for a minute at most (QC51-3).
    expect(got.expires_at).toBeLessThanOrEqual(Date.now() + 60_000);
    expect((await call(good)).status).toBe(404);
    expect((await call(bank.mode.squareCallbackToken('something-else') as string)).status).toBe(404);
  });

  it('two Google connections marked: neither feeds the Bank until one is', async () => {
    await connectGoogle();
    await connectGoogle();
    expect(bankGoogleState(h.sq).state).toBe('several');
    // (The first may have been linked meanwhile, when it was the only one: it is withdrawn.)
    expect(['unchanged', 'unlinked']).toContain(await syncBankGoogle(h.sq));
    expect(bankGoogleLink(h.sq)).toBeNull();
    expect((bank.db.prepare('SELECT token_sealed FROM google_connection WHERE id = 1').get() as { token_sealed: string | null } | undefined)?.token_sealed ?? null).toBeNull();
  });

  it('the Bank’s own Google sign-in is refused through the proxy; its collection settings are not', async () => {
    for (const p of ['/bank/api/google/client', '/bank/api/google/connect', '/bank/api/google/finish', '/bank/api/google/disconnect']) {
      const r = await h.api('POST', p, {});
      expect(r.status, p).toBe(403);
    }
    expect((await h.api('GET', '/bank/api/google')).status).toBe(200);
  });
});


describe('QC51', () => {
  it('QC51-7: a token Google gives with more than read-only scopes is never handed to the Bank', async () => {
    await connectGoogle();
    await syncBankGoogle(h.sq);
    google.broad = true;
    const r = await bank.sqGoogle.squareAccessToken(bank.db, loadBankSealKey()).catch((e: Error & { status?: number }) => e);
    expect((r as { status?: number }).status).toBe(502);
  });

  it('QC51-4: collection turned off while Google is answering a refresh: no token', async () => {
    const id = await connectGoogle();
    await syncBankGoogle(h.sq);
    google.onRefresh = async () => {
      const c = h.sq.db.prepare('SELECT capabilities FROM connections WHERE id = ?').get(id) as { capabilities: string };
      h.sq.db.prepare('UPDATE connections SET capabilities = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(c.capabilities), collect: 'off' }), id);
    };
    const r = await bank.sqGoogle.squareAccessToken(bank.db, loadBankSealKey()).catch((e: Error & { status?: number }) => e);
    expect((r as { status?: number }).status).toBe(409);
  });

  it('QC51-5: with history behind custody’s bounds, no token', async () => {
    await connectGoogle();
    await syncBankGoogle(h.sq);
    const spy = vi.spyOn(h.sq, 'assertMayExpand').mockImplementation(() => {
      throw new Error('history is behind');
    });
    try {
      const r = await bank.sqGoogle.squareAccessToken(bank.db, loadBankSealKey()).catch((e: Error & { status?: number }) => e);
      expect((r as { status?: number }).status).toBe(502);
      expect(google.refreshes).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('QC51-6: a Bank that lost its link (restored from its own backup) is linked again', async () => {
    await connectGoogle();
    await syncBankGoogle(h.sq);
    // The Bank put back to before it was linked (its own backup): no link held.
    bank.db.prepare('UPDATE google_connection SET token_sealed = NULL WHERE id = 1').run();
    expect(await syncBankGoogle(h.sq)).toBe('linked');
    expect(bank.client.refreshToken(bank.db, loadBankSealKey())).toMatch(/^tensorsquare-link:/);
  });

  it('QC51-3: turning collection off in Connections unlinks the Bank at once', async () => {
    const id = await connectGoogle();
    await syncBankGoogle(h.sq);
    const rev = ((await h.api('GET', `/api/v1/connections/${id}`)).body.connection as { rev: number }).rev;
    expect((await h.api('PATCH', `/api/v1/connections/${id}`, { expected_rev: rev, capabilities: { collect: 'off' } })).status).toBe(200);
    await vi.waitFor(() => expect((bank.db.prepare('SELECT token_sealed FROM google_connection WHERE id = 1').get() as { token_sealed: string | null }).token_sealed).toBeNull());
  });
});

describe('QC52', () => {
  it('QC52-2: the Bank applies only a newer link command; a Square behind it moves past and sends again', async () => {
    await connectGoogle();
    expect(await syncBankGoogle(h.sq)).toBe('linked');
    const held = bank.db.prepare("SELECT v FROM square_state WHERE k = 'google_rev'").get() as { v: string };
    // A delayed, older command for another account: refused, the link and its settings untouched.
    expect(() => bank.sqGoogle.squareGoogleLink(bank.db, loadBankSealKey(), { generation: 'conn_x:9', email: 'eve@example.com', sub: 'sub-eve', scopes: [], rev: 1 })).toThrow(/newer/);
    expect((bank.db.prepare('SELECT account_email FROM google_connection WHERE id = 1').get() as { account_email: string }).account_email).toBe('tom@example.com');
    // A Square restored behind the Bank's numbering: its next command is refused, and the one after goes.
    setSetting(h.sq.db, 'bank_google_rev', '0');
    bank.db.prepare('UPDATE google_connection SET token_sealed = NULL WHERE id = 1').run();
    await expect(syncBankGoogle(h.sq)).rejects.toThrow(/newer/);
    expect(await syncBankGoogle(h.sq)).toBe('linked');
    expect(Number((bank.db.prepare("SELECT v FROM square_state WHERE k = 'google_rev'").get() as { v: string }).v)).toBeGreaterThan(Number(held.v));
  });

  it('QC52-1: letting agents read a calendar or a label waits for history; stopping them never does', async () => {
    const spy = vi.spyOn(h.sq, 'assertMayExpand').mockImplementation(() => {
      throw new Error('history is behind');
    });
    try {
      const on = await h.api('PUT', '/bank/api/google/calendars/team%40example.com', { name: 'Team', bots: true });
      expect(on.status).not.toBe(200);
      expect(bank.db.prepare('SELECT bots FROM calendars WHERE calendar_id = ?').get('team@example.com')).toBeUndefined();
      // Collecting without sharing passes as it is.
      expect((await h.api('PUT', '/bank/api/google/calendars/team%40example.com', { name: 'Team', bots: false })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect((await h.api('PUT', '/bank/api/google/calendars/team%40example.com', { bots: true })).status).toBe(200);
    expect((bank.db.prepare('SELECT bots FROM calendars WHERE calendar_id = ?').get('team@example.com') as { bots: number }).bots).toBe(1);
    // Admitted to history before it went.
    expect(h.sq.journal.list({ limit: 50 }).some((e: { type: string }) => e.type === 'bank.authority_changing')).toBe(true);
  });
});

describe('QC53', () => {
  it('QC53-1: a link decided before a newer command is never recorded as current', async () => {
    await connectGoogle();
    const admin = h.sq.bank!.admin.bind(h.sq.bank!);
    const spy = vi.spyOn(h.sq.bank!, 'admin').mockImplementation(async (method: string, p: string, body?: unknown) => {
      // Another process decides something meanwhile (its number taken after this one's).
      if (p === '/square/google/link') setSetting(h.sq.db, 'bank_google_rev', String(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'bank_google_rev'").pluck().get()) + 1));
      return admin(method, p, body);
    });
    try {
      expect(await syncBankGoogle(h.sq)).toBe('unchanged');
      expect(bankGoogleLink(h.sq)?.pending).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // The next pass puts it right.
    expect(await syncBankGoogle(h.sq)).toBe('linked');
  });

  it('QC53-4: a credential-shaped calendar ID is refused before anything is recorded', async () => {
    const id = `tsak_${'A1b2C3d4E5'.repeat(3)}`;
    const r = await h.api('PUT', `/bank/api/google/calendars/${id}`, { name: 'Calendar', bots: true });
    expect(r.status).toBe(400);
    expect(JSON.stringify(h.sq.journal.list({ limit: 100 }))).not.toContain(id);
  });
});

describe('QC54-3', () => {
  it('an unlink decided before another pass changed things is dropped, not sent', async () => {
    const id = await connectGoogle();
    await syncBankGoogle(h.sq);
    const c = h.sq.db.prepare('SELECT capabilities FROM connections WHERE id = ?').get(id) as { capabilities: string };
    h.sq.db.prepare('UPDATE connections SET capabilities = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(c.capabilities), collect: 'off' }), id);
    const admin = h.sq.bank!.admin.bind(h.sq.bank!);
    const spy = vi.spyOn(h.sq.bank!, 'admin').mockImplementation(async (method: string, p: string, body?: unknown) => {
      // While this pass asks the Bank what it holds, another pass decides something.
      if (method === 'GET' && p === '/square/google') setSetting(h.sq.db, 'bank_google_rev', String(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'bank_google_rev'").pluck().get()) + 1));
      return admin(method, p, body);
    });
    try {
      expect(await syncBankGoogle(h.sq)).toBe('unchanged');
      expect(bankGoogleLink(h.sq)).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(await syncBankGoogle(h.sq)).toBe('unlinked');
  });
});

describe('QC58-3', () => {
  it('the Bank reads no body on its admin API without the owner token, nor a compressed one', async () => {
    const url = `${(h.sq.bank!.config.adminUrl as string).replace(/\/$/, '')}/api/square/google/link`;
    const noToken = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 'y'.repeat(1000) }) });
    expect(noToken.status).toBe(401);
    const squeezed = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: `Bearer ${h.sq.bank!.keys.ownerToken}` }, body: 'x' });
    expect(squeezed.status).toBe(415);
  });
});

describe('QC61-3', () => {
  it('the Bank refuses a body that won’t say its length, and more bytes at once than it can hold', async () => {
    const http = await import('node:http');
    const u = new URL(`${(h.sq.bank!.config.adminUrl as string).replace(/\/$/, '')}/api/square/google/link`);
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${h.sq.bank!.keys.ownerToken}`, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end('{}');
    });
    expect(chunked).toBe(411);
    const huge = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${h.sq.bank!.keys.ownerToken}`, 'content-type': 'application/json', 'content-length': String(300 * 1024 * 1024) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => resolve(-2));
      req.write('{');
    });
    expect(huge).toBe(503);
  });
});

describe('QC62', () => {
  it('QC62-4: an export import, streamed to disk, isn’t refused for its size', async () => {
    const http = await import('node:http');
    const u = new URL(`${(h.sq.bank!.config.adminUrl as string).replace(/\/$/, '')}/api/uploads/chatgpt-export`);
    const status = await new Promise<number>((resolve) => {
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${h.sq.bank!.keys.ownerToken}`, 'content-type': 'application/zip', 'content-length': String(300 * 1024 * 1024) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', () => resolve(-1));
      req.write('PK');
    });
    expect(status).not.toBe(503);
    expect(status).not.toBe(411);
  });

  it('QC62-6: a sign-in whose OAuth app was replaced while Google answered is discarded', async () => {
    const r = await h.api('POST', '/api/v1/connections', { provider: 'google', name: 'Gmail', capabilities: { collect: 'on' }, agents: [] });
    const id = (r.body.connection as { id: string }).id;
    for (const [name, value] of [
      ['client_id', 'gclient-0001'],
      ['client_secret', 'gsecret-0001'],
    ] as const) {
      const link = await h.api('POST', `/api/v1/connections/${id}/secret-link`, { name });
      await h.api('POST', '/api/v1/secret-entry', { token: new URL(link.body.url as string).hash.slice(1), value });
    }
    const start = await h.api('POST', `/api/v1/connections/${id}/google/start`);
    const url = new URL(start.body.url as string);
    google.challenge = url.searchParams.get('code_challenge');
    google.onCode = () => {
      google.onCode = () => undefined;
      h.sq.vault.put(id, 'client_secret', 'gsecret-0002');
    };
    const done = await h.api('POST', '/api/v1/oauth/google/finish', { state: url.searchParams.get('state'), code: 'good-code' });
    expect(done.status).toBe(409);
    expect(h.sq.vault.has(id, 'refresh_token')).toBe(false);
  });
});

describe('QC66-7', () => {
  it('a body the Bank refuses is closed once refused, not kept for the listener’s two hours', async () => {
    const http = await import('node:http');
    const u = new URL(`${(h.sq.bank!.config.adminUrl as string).replace(/\/$/, '')}/api/uploads/chatgpt-export`);
    const took = await new Promise<number>((resolve) => {
      const started = Date.now();
      const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { 'content-type': 'application/zip', 'content-length': String(500 * 1024 * 1024) } }, (res) => res.resume());
      req.on('error', () => resolve(Date.now() - started));
      req.on('close', () => resolve(Date.now() - started));
      req.write('PK');
    });
    expect(took).toBeLessThan(5000);
  });
});
