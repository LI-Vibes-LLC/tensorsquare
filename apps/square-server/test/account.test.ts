import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createOwner } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { createResetLink, createSetupLink } from '../src/ops/setup.js';
import type { Square } from '../src/square.js';
import { findSecrets } from '@tensorsquare/policy';
import { VirtualAuthenticator } from './webauthn.js';

// Account recovery (S1; audit C4): a new password, a new authenticator and new recovery codes from
// Settings, and the operator's reset link. As passkeys.test.ts: a Square at https://ada.example.com, signed in over HTTP.

const PUBLIC = 'https://ada.example.com';
const PASSWORD = 'correct horse battery';
const NEW_PASSWORD = 'a much longer new password';

interface Client {
  cookie: string;
  csrf: string;
}
interface Res {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: Record<string, any>;
  headers: Headers;
}

let sq: Square | undefined;
let server: http.Server | undefined;
let base = '';
let secret = '';
let recovery: string[] = [];
let now = Date.now();

afterEach(async () => {
  if (server) await new Promise((r) => server!.close(r));
  if (sq) closeSquare(sq);
  server = sq = undefined;
});

async function start(): Promise<Square> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-account-'));
  now = Date.now();
  sq = openSquare(loadConfig({ TS_HANDLE: 'ada', TS_DATA_DIR: dir, TS_PORT: '7999', TS_PUBLIC_URL: PUBLIC, TS_CUSTODY: 'dev' }), { clock: () => now });
  secret = newTotpSecret();
  recovery = await createOwner(sq.db, sq.sealer, { username: 'ada', password: PASSWORD, totpSecret: secret });
  server = createApp(sq).listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return sq;
}

async function call(method: string, p: string, body?: unknown, c?: Client): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: PUBLIC, 'x-forwarded-for': '198.51.100.7' };
  if (c) {
    headers.cookie = c.cookie;
    headers['x-csrf-token'] = c.csrf;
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
const signIn = (password = PASSWORD, code = recovery.pop()!) => call('POST', '/api/v1/session', { password, code });
async function signedIn(): Promise<Client> {
  const r = await signIn();
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return clientOf(r);
}
const stale = () => sq!.db.prepare('UPDATE sessions SET auth_at = 0').run();
const events = (type: string) => sq!.journal.list({ limit: 500 }).filter((e: { type: string }) => e.type === type);
const codeFor = (s: string, offset = 0) => hotp(base32Decode(s), currentStep(now) + offset);

describe('S1: the owner’s own account changes', () => {
  it('a new password needs a fresh proof, signs out other sessions, keeps this one, and the old password stops', async () => {
    await start();
    const a = await signedIn();
    const b = await signedIn();
    stale();
    expect((await call('POST', '/api/v1/account/password', { password: NEW_PASSWORD }, a)).body.error).toBe('CONFIRM_REQUIRED');
    sq!.db.prepare("UPDATE sessions SET auth_at = CAST(strftime('%s','now') AS INTEGER)").run();
    expect((await call('POST', '/api/v1/account/password', { password: 'short' }, a)).status).toBe(400);
    expect((await call('POST', '/api/v1/account/password', { password: PASSWORD }, a)).status).toBe(400);
    const r = await call('POST', '/api/v1/account/password', { password: NEW_PASSWORD }, a);
    expect([r.status, r.body.other_sessions_ended]).toEqual([200, 1]);
    expect((await call('GET', '/api/v1/account', undefined, a)).status).toBe(200);
    expect((await call('GET', '/api/v1/account', undefined, b)).status).toBe(401);
    expect((await signIn(PASSWORD)).status).toBe(401);
    expect((await signIn(NEW_PASSWORD)).status).toBe(200);
    expect(events('owner.password_changed')).toHaveLength(1);
  });

  it('a new authenticator takes a code from it first; a wrong code changes nothing; it is this session’s and expires', async () => {
    await start();
    const a = await signedIn();
    const b = await signedIn();
    const begun = await call('POST', '/api/v1/account/totp/begin', {}, a);
    expect(begun.status).toBe(200);
    const fresh = begun.body.totp_secret as string;
    // A wrong code isn't a signed-out session (QC1-4 of S1): 403, and the form stays.
    expect((await call('POST', '/api/v1/account/totp/finish', { code: '000000' }, a)).status).toBe(403);
    // Another session has nothing waiting.
    expect((await call('POST', '/api/v1/account/totp/finish', { code: codeFor(fresh) }, b)).status).toBe(409);
    // The old authenticator still works meanwhile.
    expect((await signIn(PASSWORD, codeFor(secret, 1))).status).toBe(200);
    const done = await call('POST', '/api/v1/account/totp/finish', { code: codeFor(fresh) }, a);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.other_sessions_ended).toBeGreaterThanOrEqual(2);
    expect((await call('GET', '/api/v1/account', undefined, a)).status).toBe(200);
    expect((await call('GET', '/api/v1/account', undefined, b)).status).toBe(401);
    now += 30_000;
    expect((await signIn(PASSWORD, codeFor(secret))).status).toBe(401);
    expect((await signIn(PASSWORD, codeFor(fresh))).status).toBe(200);
    // A pending one lapses after ten minutes.
    expect((await call('POST', '/api/v1/account/totp/begin', {}, a)).status).toBe(200);
    now += 11 * 60_000;
    expect((await call('POST', '/api/v1/account/totp/finish', { code: '123456' }, a)).status).toBe(409);
    expect(events('owner.totp_changed')).toHaveLength(1);
  });

  it('new recovery codes replace every old one', async () => {
    await start();
    const a = await signedIn();
    const b = await signedIn();
    const old = recovery.pop()!;
    const r = await call('POST', '/api/v1/account/recovery-codes', {}, a);
    expect([r.status, r.body.other_sessions_ended]).toEqual([200, 1]);
    // Another session (one signed in with a code that leaked, say) ends with the old codes (QC1-3 of S1).
    expect((await call('GET', '/api/v1/account', undefined, b)).status).toBe(401);
    const codes = r.body.recovery_codes as string[];
    expect(codes).toHaveLength(10);
    expect((await call('GET', '/api/v1/account', undefined, a)).body.recovery_codes_left).toBe(10);
    expect((await signIn(PASSWORD, old)).status).toBe(401);
    expect((await signIn(PASSWORD, codes[0]!)).status).toBe(200);
    expect(events('owner.recovery_codes_renewed')).toHaveLength(1);
  });
});

describe('S1: the operator’s reset', () => {
  const tokenOf = (url: string) => url.slice(url.indexOf('#') + 1);

  it('needs the owner’s username, is seen by the owner, and replaces everything that could sign in, once', async () => {
    await start();
    const a = await signedIn();
    const auth = new VirtualAuthenticator();
    const opts = await call('POST', '/api/v1/passkeys/register/options', {}, a);
    expect((await call('POST', '/api/v1/passkeys/register', { response: auth.register(opts.body.options, PUBLIC), name: 'Laptop' }, a)).status).toBe(200);
    await expect(createResetLink(sq!, 'someone')).rejects.toThrow();
    expect(() => createSetupLink(sq!)).toThrow();
    const link = await createResetLink(sq!, 'ada');
    // A reset token or link pasted anywhere is found as the credential it is (QC1-1 of S1).
    expect(findSecrets(tokenOf(link.url))).not.toEqual([]);
    expect(findSecrets(`see ${link.url}`)).not.toEqual([]);
    expect(link.url).toMatch(/\/setup#tssr_/);
    // The owner sees it on Today and in Settings.
    expect((await call('GET', '/api/v1/today', undefined, a)).body.account.reset_link).not.toBeNull();
    const begun = await call('POST', '/api/v1/setup/begin', { token: tokenOf(link.url) });
    expect(begun.body).toMatchObject({ mode: 'reset', username: 'ada' });
    const s = begun.body.totp_secret as string;
    expect((await call('POST', '/api/v1/setup/finish', { token: tokenOf(link.url), username: 'ada', password: NEW_PASSWORD, code: '000000' })).status).toBe(401);
    const done = await call('POST', '/api/v1/setup/finish', { token: tokenOf(link.url), username: 'someone-else', password: NEW_PASSWORD, code: codeFor(s) });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.username).toBe('ada');
    expect(done.body.recovery_codes).toHaveLength(10);
    const holder = clientOf(done);
    // Everything of before is gone: the old session, the passkey, the old password and codes.
    expect((await call('GET', '/api/v1/account', undefined, a)).status).toBe(401);
    expect(sq!.db.prepare('SELECT COUNT(*) AS n FROM passkeys').get()).toEqual({ n: 0 });
    expect(sq!.db.prepare('SELECT webauthn_user FROM owner').get()).toEqual({ webauthn_user: null });
    expect((await signIn(PASSWORD)).status).toBe(401);
    expect((await signIn(NEW_PASSWORD, recovery.pop()!)).status).toBe(401);
    expect((await signIn(NEW_PASSWORD, (done.body.recovery_codes as string[])[0]!)).status).toBe(200);
    // Once only.
    expect((await call('POST', '/api/v1/setup/begin', { token: tokenOf(link.url) })).status).toBe(401);
    // The notice stays until dismissed.
    const view = await call('GET', '/api/v1/account', undefined, holder);
    expect([view.body.reset_link, typeof view.body.reset_at]).toEqual([null, 'string']);
    expect((await call('GET', '/api/v1/today', undefined, holder)).body.account.reset_at).toBe(view.body.reset_at);
    expect((await call('POST', '/api/v1/account/reset-notice/dismiss', {}, holder)).body.reset_at).toBeNull();
    expect(events('owner.reset_link')).toHaveLength(1);
    expect(events('owner.reset')).toHaveLength(1);
    expect((await call('POST', '/api/v1/activity/verify', {}, holder)).body.ok).toBe(true);
  });

  it('no reset link is made while history can’t reach custody (QC1-2 of S1)', async () => {
    await start();
    sq!.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
    await expect(createResetLink(sq!, 'ada')).rejects.toThrow();
    expect(sq!.db.prepare("SELECT COUNT(*) AS n FROM setup_tokens WHERE kind = 'reset'").get()).toEqual({ n: 0 });
  });

  it('the owner can cancel a reset link', async () => {
    await start();
    const a = await signedIn();
    const link = await createResetLink(sq!, 'ada');
    expect((await call('POST', '/api/v1/account/reset-link/revoke', {}, a)).body.revoked).toBe(1);
    expect((await call('POST', '/api/v1/setup/begin', { token: tokenOf(link.url) })).status).toBe(401);
    expect(events('owner.reset_link_revoked')).toHaveLength(1);
    expect((await call('GET', '/api/v1/account', undefined, a)).body.reset_link).toBeNull();
  });

  it('ten wrong codes revoke a reset link; a setup link never resets an owner', async () => {
    await start();
    const link = await createResetLink(sq!, 'ada');
    const token = tokenOf(link.url);
    expect((await call('POST', '/api/v1/setup/begin', { token })).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await call('POST', '/api/v1/setup/finish', { token, username: 'ada', password: NEW_PASSWORD, code: '000000' })).status).toBe(401);
    expect((await call('POST', '/api/v1/setup/begin', { token })).status).toBe(401);
    expect((await signIn(PASSWORD)).status).toBe(200);
  });
});
