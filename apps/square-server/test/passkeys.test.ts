import fs from 'node:fs';
import http, { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createOwner, loginSource } from '../src/auth/owner.js';
import express from 'express';
import { checkRegistration, commitPasskey, registerOptions, rpFor } from '../src/auth/passkeys.js';
import { signedOutApis } from '../src/shell.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { createBackup, verifyBackup } from '../src/backup/backups.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { createSetupLink } from '../src/ops/setup.js';
import type { Square } from '../src/square.js';
import { harness, type Harness } from './helpers.js';
import { VirtualAuthenticator } from './webauthn.js';

// N1: passkey sign-in, with a software authenticator standing in for the browser. The Square's
// public address is https://ada.example.com; its tailnet name is an extra origin with its own passkey domain.

const PUBLIC = 'https://ada.example.com';
const TAILNET = 'https://ada.tail1234.ts.net';
const PASSWORD = 'correct horse battery';

interface Client {
  cookie: string;
  csrf: string;
}
interface Res {
  status: number;
  body: Record<string, any>;
  headers: Headers;
}

let sq: Square | undefined;
let server: http.Server | undefined;
let h: Harness | undefined;
let base = '';
let secret = '';
let recovery: string[] = [];

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  if (sq) closeSquare(sq);
  await h?.close();
  server = sq = h = undefined;
});

async function start(env: Record<string, string> = {}): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-passkeys-'));
  sq = openSquare(loadConfig({ TS_HANDLE: 'ada', TS_DATA_DIR: dir, TS_PORT: '7999', TS_PUBLIC_URL: PUBLIC, TS_EXTRA_ORIGINS: TAILNET, TS_CUSTODY: 'dev', ...env }));
  secret = newTotpSecret();
  recovery = await createOwner(sq.db, sq.sealer, { username: 'ada', password: PASSWORD, totpSecret: secret });
  server = createApp(sq).listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The authenticator's code now. A step signs in once, so most sign-ins here use recovery codes (ten). */
const codeNow = () => hotp(base32Decode(secret), currentStep());

async function call(method: string, p: string, body?: unknown, o: { c?: Client | null; origin?: string | null; ip?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': o.ip ?? '198.51.100.7' };
  if (o.origin !== null) headers.origin = o.origin ?? PUBLIC;
  if (o.c) {
    headers.cookie = o.c.cookie;
    headers['x-csrf-token'] = o.c.csrf;
  }
  const r = await fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: r.status, body: parsed, headers: r.headers };
}

const clientOf = (r: Res): Client => ({ cookie: (r.headers.get('set-cookie') ?? '').split(';')[0]!, csrf: r.body.csrf as string });

async function passwordSignIn(o: { ip?: string; code?: string; password?: string; origin?: string } = {}): Promise<Res> {
  return call('POST', '/api/v1/session', { password: o.password ?? PASSWORD, code: o.code ?? recovery.pop()! }, { ...(o.ip ? { ip: o.ip } : {}), ...(o.origin ? { origin: o.origin } : {}) });
}

async function signedIn(origin = PUBLIC): Promise<Client> {
  const r = await passwordSignIn({ origin });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return clientOf(r);
}

async function addPasskey(c: Client, auth: VirtualAuthenticator, origin = PUBLIC, name = 'Laptop') {
  const opts = await call('POST', '/api/v1/passkeys/register/options', {}, { c, origin });
  expect(opts.status, JSON.stringify(opts.body)).toBe(200);
  const response = auth.register(opts.body.options, origin);
  const done = await call('POST', '/api/v1/passkeys/register', { response, name }, { c, origin });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return done.body.passkey as { id: string; rp_id: string; name: string };
}

async function passkeySignIn(auth: VirtualAuthenticator, o: { origin?: string; ip?: string; tweak?: Parameters<VirtualAuthenticator['assert']>[2] } = {}): Promise<Res> {
  const origin = o.origin ?? PUBLIC;
  const opts = await call('POST', '/api/v1/passkeys/sign-in/options', {}, { origin, ...(o.ip ? { ip: o.ip } : {}) });
  expect(opts.status, JSON.stringify(opts.body)).toBe(200);
  const response = auth.assert(opts.body.options, origin, o.tweak);
  return call('POST', '/api/v1/passkeys/sign-in', { response }, { origin, ...(o.ip ? { ip: o.ip } : {}) });
}

const authenticated = async (c: Client) => (await call('GET', '/api/v1/session', undefined, { c })).body.authenticated === true;

describe('N1: passkeys', () => {
  it('creates a passkey while signed in, without signing anyone out, and signs in with it', async () => {
    await start();
    const c = await signedIn();
    const other = await signedIn();
    const listed = await call('GET', '/api/v1/passkeys', undefined, { c });
    expect(listed.body).toMatchObject({ passkeys: [], here: 'ada.example.com', here_has_passkey: false, fresh: true, this_session_passkey: null });
    const auth = new VirtualAuthenticator();
    const pk = await addPasskey(c, auth);
    expect(pk).toMatchObject({ rp_id: 'ada.example.com', name: 'Laptop' });
    expect(await authenticated(c)).toBe(true);
    expect(await authenticated(other)).toBe(true);

    const r = await passkeySignIn(auth);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const byPasskey = clientOf(r);
    expect(await authenticated(byPasskey)).toBe(true);
    const mine = await call('GET', '/api/v1/passkeys', undefined, { c: byPasskey });
    expect(mine.body.this_session_passkey).toBe(pk.id);
    expect(mine.body.passkeys[0].last_used_at).toBeTruthy();
    const events = sq!.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE passkey_id = ?").get(pk.id) as { n: number };
    expect(events.n).toBe(1);
  });

  it('refuses a replayed or expired challenge', async () => {
    await start();
    const auth = new VirtualAuthenticator();
    await addPasskey(await signedIn(), auth);
    const opts = await call('POST', '/api/v1/passkeys/sign-in/options', {});
    const response = auth.assert(opts.body.options, PUBLIC);
    expect((await call('POST', '/api/v1/passkeys/sign-in', { response })).status).toBe(200);
    // The same answer again: its challenge is gone.
    expect((await call('POST', '/api/v1/passkeys/sign-in', { response })).status).toBe(401);
    // A challenge past its five minutes.
    const late = await call('POST', '/api/v1/passkeys/sign-in/options', {});
    sq!.db.prepare('UPDATE webauthn_challenges SET expires_at = 0').run();
    expect((await call('POST', '/api/v1/passkeys/sign-in', { response: auth.assert(late.body.options, PUBLIC) })).status).toBe(401);
    // A challenge handed out for adding a passkey can't be used to sign in.
    const c = await signedIn();
    const reg = await call('POST', '/api/v1/passkeys/register/options', {}, { c });
    expect((await call('POST', '/api/v1/passkeys/sign-in', { response: auth.assert({ challenge: reg.body.options.challenge, rpId: 'ada.example.com' }, PUBLIC) })).status).toBe(401);
  });

  it('refuses a wrong origin or passkey domain, and a passkey from another Square', async () => {
    await start();
    const auth = new VirtualAuthenticator();
    await addPasskey(await signedIn(), auth);
    // From a page that isn't this Square's.
    expect((await call('POST', '/api/v1/passkeys/sign-in/options', {}, { origin: 'https://evil.example' })).status).toBe(403);
    // Asked at the public address, answered as if from another page.
    const opts = await call('POST', '/api/v1/passkeys/sign-in/options', {});
    expect((await call('POST', '/api/v1/passkeys/sign-in', { response: auth.assert(opts.body.options, 'https://evil.example') })).status).toBe(401);
    // The tailnet name is its own passkey domain: the public address's passkey doesn't sign in there.
    const t = await call('POST', '/api/v1/passkeys/sign-in/options', {}, { origin: TAILNET });
    expect(t.body.options.rpId).toBe('ada.tail1234.ts.net');
    const cross = auth.assert({ challenge: t.body.options.challenge, rpId: 'ada.example.com' }, TAILNET);
    expect((await call('POST', '/api/v1/passkeys/sign-in', { response: cross }, { origin: TAILNET })).status).toBe(401);
    // A passkey this Square never added (another Square's).
    const stranger = new VirtualAuthenticator();
    stranger.register({ challenge: 'x', rp: { id: 'ada.example.com' }, user: { id: 'b3RoZXI' } }, PUBLIC);
    expect((await passkeySignIn(stranger)).status).toBe(401);
    // Without user verification (a tap without Face ID, fingerprint or PIN).
    expect((await passkeySignIn(auth, { tweak: { uv: false } })).status).toBe(401);
    // A counter that went backwards (a cloned authenticator).
    expect((await passkeySignIn(auth, { tweak: { counter: 10 } })).status).toBe(200);
    expect((await passkeySignIn(auth, { tweak: { counter: 5 } })).status).toBe(401);
    // Another account's user handle.
    expect((await passkeySignIn(auth, { tweak: { userHandle: 'c29tZW9uZQ' } })).status).toBe(401);
  });

  it('a passkey made at the tailnet name works there; IP addresses have no passkeys', async () => {
    await start({ TS_EXTRA_ORIGINS: `${TAILNET},http://127.0.0.1:7420` });
    const auth = new VirtualAuthenticator();
    const pk = await addPasskey(await signedIn(TAILNET), auth, TAILNET);
    expect(pk.rp_id).toBe('ada.tail1234.ts.net');
    expect((await passkeySignIn(auth, { origin: TAILNET })).status).toBe(200);
    expect((await call('POST', '/api/v1/passkeys/sign-in/options', {}, { origin: 'http://127.0.0.1:7420' })).status).toBe(409);
    expect(rpFor({ publicUrl: 'https://sq.example.com', extraOrigins: ['https://ada.tail1234.ts.net'], passkeyRpId: 'example.com' }, 'https://sq.example.com')).toEqual({ rpID: 'example.com', origin: 'https://sq.example.com' });
    expect(rpFor({ publicUrl: 'https://sq.example.com', extraOrigins: ['https://ada.tail1234.ts.net'], passkeyRpId: 'example.com' }, 'https://ada.tail1234.ts.net')?.rpID).toBe('ada.tail1234.ts.net');
    expect(rpFor({ publicUrl: 'http://localhost:7420', extraOrigins: [], passkeyRpId: null }, 'http://localhost:7420')?.rpID).toBe('localhost');
  });

  it('removing a passkey ends the sessions it made, and only those', async () => {
    await start();
    const c = await signedIn();
    const auth = new VirtualAuthenticator();
    const pk = await addPasskey(c, auth);
    const a = clientOf(await passkeySignIn(auth));
    const b = clientOf(await passkeySignIn(auth));
    const removed = await call('DELETE', `/api/v1/passkeys/${pk.id}`, undefined, { c });
    expect(removed.body).toMatchObject({ ok: true, sessions_ended: 2, signed_out: false });
    expect(await authenticated(a)).toBe(false);
    expect(await authenticated(b)).toBe(false);
    expect(await authenticated(c)).toBe(true);
    expect((await passkeySignIn(auth)).status).toBe(401);
    // Removing the passkey this session was made with signs this session out.
    const pk2 = await addPasskey(c, auth, PUBLIC, 'Phone');
    const d = clientOf(await passkeySignIn(auth, { tweak: { cred: auth.credentials[1]! } }));
    const self = await call('DELETE', `/api/v1/passkeys/${pk2.id}`, undefined, { c: d });
    expect(self.status, JSON.stringify(self.body)).toBe(200);
    expect(self.body.signed_out).toBe(true);
    expect(self.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    expect(await authenticated(d)).toBe(false);
  });

  it('adding a passkey needs a recent proof; a passkey tap or password and code gives one', async () => {
    await start();
    const c = await signedIn();
    const auth = new VirtualAuthenticator();
    await addPasskey(c, auth);
    sq!.db.prepare('UPDATE sessions SET auth_at = 0').run();
    const stale = await call('POST', '/api/v1/passkeys/register/options', {}, { c });
    expect(stale.status).toBe(403);
    expect(stale.body.error).toBe('CONFIRM_REQUIRED');
    // A passkey tap.
    const opts = await call('POST', '/api/v1/passkeys/confirm/options', {}, { c });
    expect(opts.status, JSON.stringify(opts.body)).toBe(200);
    expect(opts.body.options.allowCredentials).toHaveLength(1);
    expect((await call('POST', '/api/v1/passkeys/confirm', { response: auth.assert(opts.body.options, PUBLIC) }, { c })).status).toBe(200);
    expect((await call('GET', '/api/v1/passkeys', undefined, { c })).body.fresh).toBe(true);
    // A confirm challenge belongs to the session that asked for it.
    const other = await signedIn();
    const theirs = await call('POST', '/api/v1/passkeys/confirm/options', {}, { c: other });
    // (A failed proof inside a live session is 403, not 401: the page keeps the session, QC1-5.)
    expect((await call('POST', '/api/v1/passkeys/confirm', { response: auth.assert(theirs.body.options, PUBLIC) }, { c })).status).toBe(403);
    expect(await authenticated(c)).toBe(true);
    // Password and a recovery code.
    sq!.db.prepare('UPDATE sessions SET auth_at = 0').run();
    expect((await call('POST', '/api/v1/session/confirm', { password: 'wrong password!!', code: '000000' }, { c })).status).toBe(403);
    expect(await authenticated(c)).toBe(true);
    expect((await call('POST', '/api/v1/session/confirm', { password: PASSWORD, code: recovery[0]!.replace(/-/g, '') }, { c })).status).toBe(200);
    await addPasskey(c, new VirtualAuthenticator(), PUBLIC, 'Second');
    // The challenge for adding a passkey belongs to its session too.
    const reg = await call('POST', '/api/v1/passkeys/register/options', {}, { c });
    const response = new VirtualAuthenticator().register(reg.body.options, PUBLIC);
    expect((await call('POST', '/api/v1/passkeys/register', { response }, { c: other })).status).toBe(403);
    // Registration without user verification is refused.
    const reg2 = await call('POST', '/api/v1/passkeys/register/options', {}, { c });
    expect((await call('POST', '/api/v1/passkeys/register', { response: new VirtualAuthenticator().register(reg2.body.options, PUBLIC, { uv: false }) }, { c })).status).toBe(400);
  });

  it('the lock is per address and never blocks a passkey or a recovery code (audit C3)', async () => {
    await start();
    const auth = new VirtualAuthenticator();
    await addPasskey(await signedIn(), auth);
    const attacker = '203.0.113.9';
    for (let i = 0; i < 5; i++) await passwordSignIn({ ip: attacker, password: 'not the password', code: '000000' });
    // Locked there: even the right password and authenticator code.
    expect((await passwordSignIn({ ip: attacker, code: codeNow() })).status).toBe(429);
    // Another address signs in as usual.
    expect((await passwordSignIn({ ip: '198.51.100.20', code: codeNow() })).status).toBe(200);
    // The locked address still signs in with a passkey.
    expect((await passkeySignIn(auth, { ip: attacker })).status).toBe(200);
    // A wrong recovery code there is refused (and counts); the right one signs in.
    expect((await passwordSignIn({ ip: attacker, code: 'abcd-efgh-jkmn' })).status).toBe(429);
    expect((await passwordSignIn({ ip: attacker, code: recovery[0]! })).status).toBe(200);
    // IPv6 addresses count per /64.
    expect(loginSource('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(loginSource('2001:db8:1:2::9')).toBe('2001:db8:1:2::/64');
    expect(loginSource('::ffff:192.0.2.1')).toBe('192.0.2.1');
  });

  it('export leaves passkeys out; a backup of a Square with passkeys verifies', async () => {
    await start();
    const c = await signedIn();
    const pk = await addPasskey(c, new VirtualAuthenticator());
    const made = await call('POST', '/api/v1/exports', {}, { c });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect((made.body.manifest as { excluded: string[] }).excluded).toContain('passkeys');
    const id = (made.body.manifest as { id: string }).id;
    const r = await fetch(`${base}/api/v1/exports/${id}/download`, { headers: { cookie: c.cookie } });
    const text = gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8');
    const row = sq!.db.prepare('SELECT credential_id FROM passkeys WHERE id = ?').get(pk.id) as { credential_id: string };
    expect(text).not.toContain(row.credential_id);
    expect(text).not.toContain('webauthn');
    const b = createBackup(sq!, 'test');
    expect((await verifyBackup(sq!, b.id)).ok).toBe(true);
  });
});

describe('N1 item 7: passkey sessions last 30 days', () => {
  it('a passkey session survives 12 idle hours and ends at 30 days; a password session keeps its 12 hours', async () => {
    await start();
    const c = await signedIn();
    const auth = new VirtualAuthenticator();
    await addPasskey(c, auth);
    const r = await passkeySignIn(auth);
    expect(r.headers.get('set-cookie')).toMatch(/Max-Age=2592000/);
    expect((await passwordSignIn({ code: recovery.pop()! })).headers.get('set-cookie')).toMatch(/Max-Age=604800/);
    const p = clientOf(r);
    const idle = Math.floor(Date.now() / 1000) - 13 * 3600;
    sq!.db.prepare('UPDATE sessions SET last_seen_at = ?').run(idle);
    expect(await authenticated(p)).toBe(true);
    expect(await authenticated(c)).toBe(false);
    sq!.db.prepare('UPDATE sessions SET last_seen_at = ?').run(Math.floor(Date.now() / 1000) - 31 * 86_400);
    expect(await authenticated(p)).toBe(false);
  });
});

describe('N1: QC1', () => {
  it('QC1-1: a passkey checked for a session that ended meanwhile is never added', async () => {
    await start();
    const c = await signedIn();
    const sid = (sq!.db.prepare('SELECT id FROM sessions').get() as { id: string }).id;
    const rp = { rpID: 'ada.example.com', origin: PUBLIC };
    const opts = await registerOptions(sq!.db, rp, sid, 'ada');
    const pending = await checkRegistration(sq!.db, rp, new VirtualAuthenticator().register(opts, PUBLIC), sid, 'Late');
    sq!.db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
    expect(() => commitPasskey(sq!.db, pending, sid)).toThrow(/Sign in again/);
    expect((sq!.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get() as { n: number }).n).toBe(0);
    expect(c.cookie).toBeTruthy();
  });

  it('QC1-2: adding a passkey is in history before it can be used', async () => {
    await start();
    const c = await signedIn();
    await addPasskey(c, new VirtualAuthenticator());
    const act = await call('GET', '/api/v1/activity', undefined, { c });
    const types = (act.body.events as { type: string }[]).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['owner.passkey_adding', 'owner.passkey_added']));
  });

  it('QC1-3: twenty failed passwords from an address don’t use up its recovery codes', async () => {
    await start();
    const ip = '203.0.113.50';
    for (let i = 0; i < 21; i++) await passwordSignIn({ ip, password: 'not the password', code: '000000' });
    expect((await passwordSignIn({ ip, code: '000000' })).status).toBe(429);
    expect((await passwordSignIn({ ip, code: recovery[3]! })).status).toBe(200);
  });

  it('QC1-4: an address that is no Square answers passkey sign-in as a Square does', async () => {
    await start();
    const app = express();
    app.use(signedOutApis());
    const other = app.listen(0, '127.0.0.1');
    await new Promise((r) => other.once('listening', r));
    try {
      const at = (url: string, host: string | null, p: string, body: unknown) =>
        new Promise<{ status: number; body: Record<string, any>; limit: string | undefined }>((resolve, reject) => {
          const u = new URL(url);
          const data = JSON.stringify(body);
          const headers: http.OutgoingHttpHeaders = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), origin: host ? `https://${host}` : PUBLIC };
          if (host) headers.host = host;
          const req = request({ host: u.hostname, port: u.port, path: p, method: 'POST', headers }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (d: string) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, any>, limit: res.headers['ratelimit-policy'] as string | undefined }));
          });
          req.on('error', reject);
          req.end(data);
        });
      const nobody = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      const a = await at(base, null, '/api/v1/passkeys/sign-in/options', {});
      const b = await at(nobody, 'nobody.example.net', '/api/v1/passkeys/sign-in/options', {});
      expect(b.status).toBe(a.status);
      expect(Object.keys(b.body.options).sort()).toEqual(Object.keys(a.body.options).sort());
      expect(b.body.options.rpId).toBe('nobody.example.net');
      expect(b.limit).toBe(a.limit);
      const answer = new VirtualAuthenticator();
      answer.register({ challenge: 'x', rp: { id: 'nobody.example.net' }, user: { id: 'eA' } }, 'https://nobody.example.net');
      const shaped = answer.assert(b.body.options, 'https://nobody.example.net');
      const sa = await at(base, null, '/api/v1/passkeys/sign-in', { response: shaped });
      const sb = await at(nobody, 'nobody.example.net', '/api/v1/passkeys/sign-in', { response: shaped });
      expect([sb.status, sb.body]).toEqual([sa.status, sa.body]);
      // Each host answered with its own challenge and a passkey it never saw (QC2-1): the same refusal.
      const own = await at(base, null, '/api/v1/passkeys/sign-in/options', {});
      const stranger = new VirtualAuthenticator();
      stranger.register({ challenge: 'x', rp: { id: 'ada.example.com' }, user: { id: 'eA' } }, PUBLIC);
      const oa = await at(base, null, '/api/v1/passkeys/sign-in', { response: stranger.assert(own.body.options, PUBLIC) });
      expect([oa.status, oa.body]).toEqual([sb.status, sb.body]);
      const ga = await at(base, null, '/api/v1/passkeys/sign-in', { response: { nonsense: true } });
      const gb = await at(nobody, 'nobody.example.net', '/api/v1/passkeys/sign-in', { response: { nonsense: true } });
      expect([gb.status, gb.body]).toEqual([ga.status, ga.body]);
    } finally {
      await new Promise((r) => other.close(r));
    }
  });
});

describe('N1: QC5', () => {
  it('QC5-1: a passkey name that looks like a credential is refused, never stored or logged', async () => {
    await start();
    const c = await signedIn();
    const opts = await call('POST', '/api/v1/passkeys/register/options', {}, { c });
    const response = new VirtualAuthenticator().register(opts.body.options, PUBLIC);
    const secretName = 'tsak_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0';
    const r = await call('POST', '/api/v1/passkeys/register', { response, name: secretName }, { c });
    expect(r.status).toBe(400);
    expect((sq!.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get() as { n: number }).n).toBe(0);
    const pk = await addPasskey(c, new VirtualAuthenticator());
    expect((await call('PATCH', `/api/v1/passkeys/${pk.id}`, { name: secretName }, { c })).status).toBe(400);
  });
});

describe('N1: QC4 stand-in', () => {
  it('QC4-4/5: limits per address asked, and a configured passkey domain, as Squares have', async () => {
    const app = express();
    app.use(signedOutApis({ passkeyDomains: () => ['example.org'] }));
    const other = app.listen(0, '127.0.0.1');
    await new Promise((r) => other.once('listening', r));
    try {
      const port = (other.address() as AddressInfo).port;
      const ask = (host: string) =>
        new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
          const req = request({ host: '127.0.0.1', port, path: '/api/v1/passkeys/sign-in/options', method: 'POST', headers: { host, origin: `https://${host}`, 'content-type': 'application/json', 'content-length': 2 } }, (res) => {
            let t = '';
            res.setEncoding('utf8');
            res.on('data', (d: string) => (t += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(t) as Record<string, any> }));
          });
          req.on('error', reject);
          req.end('{}');
        });
      expect((await ask('ada.example.org')).body.options.rpId).toBe('example.org');
      expect((await ask('nobody.example.net')).body.options.rpId).toBe('nobody.example.net');
      for (let i = 0; i < 60; i++) await ask('used-up.example.net');
      expect((await ask('used-up.example.net')).status).toBe(429);
      expect((await ask('fresh.example.net')).status).toBe(200);
    } finally {
      await new Promise((r) => other.close(r));
    }
  });
});

describe('N1: setup ends signed in', () => {
  it('the setup link’s last step leaves the new owner signed in', async () => {
    h = await harness({ noOwner: true });
    const token = decodeURIComponent(createSetupLink(h.sq).url.split('#')[1]!);
    const anon = { cookie: null, csrf: null };
    const begun = await h.api('POST', '/api/v1/setup/begin', { token }, anon);
    const code = hotp(base32Decode(begun.body.totp_secret as string), currentStep(h.clock.now()));
    const done = await h.api('POST', '/api/v1/setup/finish', { token, username: 'ada', password: 'a long enough password', code }, anon);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.csrf).toMatch(/^tscsrf_/);
    // The harness's address is an IP: no passkey offered there.
    expect(done.body.passkeys_here).toBe(false);
    const cookie = (done.headers.get('set-cookie') ?? '').split(';')[0]!;
    const s = await h.api('GET', '/api/v1/session', undefined, { cookie });
    expect(s.body.authenticated).toBe(true);
  });
});
