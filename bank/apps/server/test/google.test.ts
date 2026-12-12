import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { clearToken, clientCreds, connection, GoogleApi, GoogleError, parseClientJson, refreshToken, saveClient, saveToken } from '../src/google/client.js';
import { callbackParams, finishConnect, resetPendingConnects, startConnect } from '../src/google/connect.js';
import { DRIVE_LIMITS, removeFolder, safeDriveName, saveFolder, syncDrive } from '../src/google/drive.js';
import { GMAIL_LIMITS, labelTag, refreshLabels, setLabel, syncGmail, trimQuoted } from '../src/google/gmail.js';
import { googleStatus, googleSync } from '../src/google/index.js';
import { loadSealKey, seal, unseal } from '../src/google/seal.js';
import { appSearch, readable, saveMemory } from '../src/memory.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { importMemories, startImport } from '../src/imports.js';
import { ingestUpload } from '../src/uploads/index.js';
import { createPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { getRecord, getTags, ingestSourceItem, ownerEditRecord } from '../src/records.js';
import { setSetting, SETTING_KEYS } from '../src/settings.js';
import { makeDeps } from './helpers.js';

const CLIENT_JSON = JSON.stringify({ installed: { client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-test-secret-value', redirect_uris: ['http://localhost'] } });
const REFRESH = '1//refresh-token-from-google-abcdefghijklmnop';

function setup() {
  const deps = makeDeps();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-google-'));
  fs.writeFileSync(path.join(dir, 'connectors.key'), 'c2VjcmV0LWtleS1mb3ItdGVzdHMtb25seS0xMjM0NTY3OA==\n');
  deps.config.connectorsKeyFile = path.join(dir, 'connectors.key');
  deps.config.artifactsDir = path.join(dir, 'artifacts');
  const key = loadSealKey(deps.config.connectorsKeyFile);
  const chatgpt = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
  const bot = createPrincipal(deps.db, { kind: 'agent', name: 'Scout' });
  setPrincipalPolicy(deps.db, bot.id, null, JSON.stringify(presetPolicy('personal', 'Scout inbox', true)));
  return { ...deps, key, chatgpt, bot };
}

type Route = (url: URL, init?: RequestInit) => Response | undefined;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

/** A stand-in for Google: routes by URL, counts calls. */
function fakeGoogle(routes: Route[]) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`);
    if (url.href.startsWith('https://oauth2.googleapis.com/token')) {
      const body = new URLSearchParams(String(init?.body ?? ''));
      if (body.get('grant_type') === 'refresh_token') return body.get('refresh_token') === REFRESH ? json({ access_token: 'ya29.access', expires_in: 3600 }) : json({ error: 'invalid_grant' }, 400);
    }
    for (const r of routes) {
      const out = r(url, init);
      if (out) return out;
    }
    // Gmail's history checkpoint: nothing changed unless a test says otherwise.
    if (url.pathname.endsWith('/profile') || url.pathname.endsWith('/history')) return json({ historyId: '100' });
    return json({ error: { message: `no route for ${url.pathname}` } }, 404);
  }) as typeof fetch;
  return { fetch: f, calls };
}

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('sealing', () => {
  it('round-trips, and a value sealed as one thing does not open as another', () => {
    const key = Buffer.alloc(32, 7);
    const s = seal('hello', key, 'a');
    expect(s.startsWith('v1:')).toBe(true);
    expect(unseal(s, key, 'a')).toBe('hello');
    expect(() => unseal(s, key, 'b')).toThrow(/could not be opened/);
    expect(() => unseal(s, Buffer.alloc(32, 8), 'a')).toThrow(/could not be opened/);
    expect(() => loadSealKey('/nonexistent/connectors.key')).toThrow(/install\.sh/);
  });
});

describe('Google sign-in', () => {
  it('accepts a Desktop app client file and refuses others', () => {
    expect(parseClientJson(CLIENT_JSON)).toEqual({ client_id: '1234-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-test-secret-value' });
    expect(() => parseClientJson('{"installed":{"client_id":"x","client_secret":"y"}}')).toThrow(/does not look like/);
    expect(() => parseClientJson('nope')).toThrow(/JSON file/);
  });

  it('signs in with PKCE and a one-time state, keeping the refresh token sealed', async () => {
    const { db, config, key } = setup();
    resetPendingConnects();
    saveClient(db, key, parseClientJson(CLIENT_JSON));
    expect(JSON.stringify(connection(db))).not.toContain('GOCSPX-test-secret-value');
    const url = new URL(startConnect(db, key, config.googleRedirectUri));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')).toContain('gmail.readonly');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('access_type')).toBe('offline');
    const state = url.searchParams.get('state')!;
    let sentVerifier = '';
    const g = fakeGoogle([
      (u, init) => {
        if (u.pathname !== '/token') return;
        const body = new URLSearchParams(String(init?.body));
        sentVerifier = body.get('code_verifier') ?? '';
        return body.get('code') === 'the-code' ? json({ access_token: 'ya29.x', refresh_token: REFRESH, scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly' }) : json({ error: 'invalid_grant' }, 400);
      },
      (u) => (u.pathname === '/v1/userinfo' ? json({ sub: 'sub-owner', email: 'owner@example.test', email_verified: true }) : undefined),
    ]);
    const out = await finishConnect(db, key, config.googleRedirectUri, { code: 'the-code', state }, g.fetch);
    expect(out).toMatchObject({ ok: true, email: 'owner@example.test' });
    expect(sentVerifier.length).toBeGreaterThan(40);
    expect(JSON.stringify(connection(db))).not.toContain(REFRESH);
    expect(refreshToken(db, key)).toBe(REFRESH);
    expect(googleStatus(db, config).account).toMatchObject({ email: 'owner@example.test', gmail: true, drive: true });
    // The state works once.
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'the-code', state }, g.fetch)).toMatchObject({ ok: false });
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'x', state: 'forged' }, g.fetch)).toMatchObject({ ok: false, message: expect.stringContaining('old or was already used') });
    // A token exchange that runs out its deadline ends the sign-in with a fixed message (QC413-5).
    const late = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
    const hung = (async (_u: unknown, init?: RequestInit) => {
      expect(init?.signal).toBeTruthy();
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'the-code', state: late }, hung)).toMatchObject({ ok: false, message: expect.stringContaining('took too long') });
    expect(clientCreds(db, key)?.client_id).toBe('1234-abc.apps.googleusercontent.com');
  });

  it("finishes from the return address pasted back (Google's page didn't load over the tailnet)", async () => {
    const { db, config, key } = setup();
    resetPendingConnects();
    saveClient(db, key, parseClientJson(CLIENT_JSON));
    const state = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
    const pasted = `${config.googleRedirectUri}?state=${encodeURIComponent(state)}&code=the-code&scope=x`;
    expect(callbackParams(` ${pasted} `, config.googleRedirectUri)).toEqual({ code: 'the-code', state, error: undefined });
    expect(callbackParams(pasted.replace('127.0.0.1', 'localhost'), config.googleRedirectUri)).toMatchObject({ code: 'the-code' });
    for (const bad of ['not a url', 'https://evil.example/google/callback?state=s&code=c', `${config.googleRedirectUri.replace('/google/callback', '/other')}?state=s&code=c`, config.googleRedirectUri, `${config.googleRedirectUri}?code=c`]) {
      expect(() => callbackParams(bad, config.googleRedirectUri), bad).toThrow(GoogleError);
    }
    const g = fakeGoogle([
      (u, init) => (u.pathname === '/token' && new URLSearchParams(String(init?.body)).get('code') === 'the-code' ? json({ access_token: 'ya29.x', refresh_token: REFRESH, scope: 'openid email' }) : undefined),
      (u) => (u.pathname === '/v1/userinfo' ? json({ sub: 's', email: 'owner@example.test', email_verified: true }) : undefined),
    ]);
    expect(await finishConnect(db, key, config.googleRedirectUri, callbackParams(pasted, config.googleRedirectUri), g.fetch)).toMatchObject({ ok: true });
    // Pasting it again: the state was used.
    expect(await finishConnect(db, key, config.googleRedirectUri, callbackParams(pasted, config.googleRedirectUri), g.fetch)).toMatchObject({ ok: false });
  });

  it('a revoked sign-in is cleared with a message', async () => {
    const { db, key } = setup();
    saveClient(db, key, parseClientJson(CLIENT_JSON));
    db.prepare("UPDATE google_connection SET token_sealed = ?, account_email = 'o@x', scopes = 'x' WHERE id = 1").run(seal('revoked-token', key, 'google-refresh-token'));
    const api = new GoogleApi(db, key, fakeGoogle([]).fetch, 1);
    await expect(api.json('https://gmail.googleapis.com/gmail/v1/users/me/labels')).rejects.toThrow(/revoked or expired/);
    expect(connection(db)).toMatchObject({ token_sealed: null, last_error: expect.stringContaining('Connect again') });
  });
});

function connected(db: import('../src/db/db.js').DB, key: Buffer) {
  saveClient(db, key, parseClientJson(CLIENT_JSON));
  db.prepare("UPDATE google_connection SET token_sealed = ?, account_email = 'owner@example.test', scopes = ? WHERE id = 1").run(
    seal(REFRESH, key, 'google-refresh-token'),
    'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly',
  );
}

const thread = (id: string, historyId: string, labelIds: string[], text: string) => ({
  id,
  historyId,
  messages: [
    {
      id: `${id}-1`,
      labelIds,
      internalDate: '1790000000000',
      payload: {
        mimeType: 'multipart/mixed',
        headers: [
          { name: 'Subject', value: 'Acme renewal' },
          { name: 'From', value: 'Ana <ana@acme.test>' },
          { name: 'To', value: 'owner@example.test' },
        ],
        parts: [
          { mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', body: { data: b64url(text) } }, { mimeType: 'text/html', body: { data: b64url('<p>html version</p>') } }] },
          { mimeType: 'application/pdf', filename: 'quote.pdf', body: { attachmentId: 'att1', size: 1000 } },
        ],
      },
    },
  ],
});

describe('Gmail', () => {
  it('collects only labels turned on; mail stays private unless its label is shared; bots never', async () => {
    const { db, config, key, chatgpt, bot } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, { id: 'SPAM', name: 'SPAM', type: 'system' }, { id: 'Label_1', name: 'Clients/Acme', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: u.searchParams.get('labelIds') === 'Label_1' ? [{ id: 't1', historyId: '10' }] : [{ id: 't2', historyId: '5' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/t1') ? json(thread('t1', '10', ['Label_1', 'INBOX'], 'Renewal at 12k.\nThe portal password = Hunter2Secret99\n\nOn Tue, 3 Mar 2026, Bob <b@x> wrote:\n> old text')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    const labels = await refreshLabels(db, api);
    expect(labels.map((l) => l.name)).toEqual(['Inbox', 'Clients/Acme']); // spam isn't offered
    expect(labels.find((l) => l.label_id === 'Label_1')!.tag).toBe('gmail/clients/acme');
    expect((await syncGmail(db, api)).fetched).toBe(0); // nothing turned on
    setLabel(db, 'Label_1', { collect: true });
    const out = await syncGmail(db, api);
    expect(out).toMatchObject({ created: 1, fetched: 1 });
    const rec = db.prepare("SELECT * FROM records WHERE source = 'gmail' AND source_ref = 't1'").get() as { id: string; body_md: string; type: string };
    expect(rec.type).toBe('email-thread');
    expect(rec.body_md).toContain('Renewal at 12k.');
    expect(rec.body_md).toContain('**From:** Ana <ana@acme.test>');
    expect(rec.body_md).toContain('Attachments: quote.pdf');
    expect(rec.body_md).not.toContain('Hunter2Secret99');
    expect(rec.body_md).not.toContain('old text'); // the quoted earlier message
    expect(rec.body_md).not.toContain('html version'); // plain text preferred
    expect(getTags(db, rec.id).map((t) => t.tag).sort()).toEqual(['gmail', 'gmail/clients/acme', 'gmail/inbox']);
    // Private: apps and bots can't read it.
    expect(readable(db, chatgpt, rec.id)).toBe(false);
    expect(readable(db, bot, rec.id)).toBe(false);
    expect((await appSearch(db, chatgpt, 'renewal', 'http://127.0.0.1:7411')).results).toEqual([]);
    // Shared with apps: ChatGPT can read and find it; bots still can't.
    setLabel(db, 'Label_1', { share_apps: true });
    expect(readable(db, chatgpt, rec.id)).toBe(true);
    expect((await appSearch(db, chatgpt, 'renewal', 'http://127.0.0.1:7411')).results.map((r) => r.id)).toEqual([rec.id]);
    expect(readable(db, bot, rec.id)).toBe(false);
    setLabel(db, 'Label_1', { share_apps: false });
    expect(readable(db, chatgpt, rec.id)).toBe(false);
    // An unchanged thread isn't fetched again.
    const full = () => g.calls.filter((c) => c.includes('/threads/t1?format=full')).length;
    const before = full();
    await syncGmail(db, api);
    expect(full()).toBe(before);
    expect(getRecord(db, rec.id)).toBeTruthy();
  });

  it('a thread that changed is no longer shared while its new content fails to arrive (QC359-1)', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    let version = '10';
    let fullFails = false;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1', historyId: version }] }) : undefined),
      // The minimal look answers; only the full fetch fails.
      (u) =>
        u.pathname.endsWith('/threads/t1')
          ? fullFails && u.searchParams.get('format') === 'full'
            ? json({ error: { message: 'backend error' } }, 500)
            : json(thread('t1', version, ['Label_1'], 'Renewal at 12k.'))
          : undefined,
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const mail = (db.prepare("SELECT id FROM records WHERE source = 'gmail'").get() as { id: string }).id;
    expect(readable(db, chatgpt, mail)).toBe(true);
    // Gmail has a newer version (a message removed, say), and fetching it fails.
    version = '11';
    fullFails = true;
    await syncGmail(db, api);
    expect(readable(db, chatgpt, mail)).toBe(false);
    // Once it arrives, it is shared again.
    fullFails = false;
    await syncGmail(db, api);
    expect(readable(db, chatgpt, mail)).toBe(true);
  });

  it('a thread seen changed just as collection is paused is not shared meanwhile (QC360-1)', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    let version = '10';
    let pauseOnLook = false;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1', historyId: version }] }) : undefined),
      (u) => {
        if (!u.pathname.endsWith('/threads/t1')) return undefined;
        // The owner pauses collection while the minimal look is on its way.
        if (pauseOnLook && u.searchParams.get('format') === 'minimal') setSetting(db, SETTING_KEYS.pauseCollection, '1');
        return json(thread('t1', version, ['Label_1'], 'Renewal at 12k.'));
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const mail = (db.prepare("SELECT id FROM records WHERE source = 'gmail'").get() as { id: string }).id;
    expect(readable(db, chatgpt, mail)).toBe(true);
    version = '11';
    pauseOnLook = true;
    await syncGmail(db, api);
    expect(readable(db, chatgpt, mail)).toBe(false);
  });

  it('a memory citing shared mail is as private as the mail: bots never, apps only while shared', async () => {
    const { db, config, key, chatgpt, bot } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1', historyId: '10' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/t1') ? json(thread('t1', '10', ['Label_1'], 'Renewal at 12k.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const mail = (db.prepare("SELECT id FROM records WHERE source = 'gmail'").get() as { id: string }).id;
    const saved = saveMemory(db, chatgpt, { title: 'Acme renewal', content_md: `Acme renews at 12k [${mail}].`, project: 'Scout inbox' });
    expect(saved.status).toBe('saved');
    const memo = (saved as { record_id: string }).record_id;
    expect(readable(db, chatgpt, memo)).toBe(true);
    expect(readable(db, bot, memo)).toBe(false); // bots never read Gmail, nor what quotes it
    // Imported memories too.
    const work = startImport(db, { project: 'Scout inbox', guidance: null });
    const imported = importMemories(db, chatgpt, { work_id: work, entries: [{ title: 'Renewal', content_md: `Renews at 12k [${mail}].` }] });
    const imp = (imported as { saved: { record_id: string }[] }).saved[0]!.record_id;
    expect(db.prepare("SELECT dst_id FROM edges WHERE src_id = ? AND rel = 'cites'").all(imp)).toEqual([{ dst_id: mail }]);
    expect(readable(db, chatgpt, imp)).toBe(true);
    expect(readable(db, bot, imp)).toBe(false);
    // A conversation imported from a ChatGPT export, quoting the mail.
    const conv = ingestSourceItem(db, { source: 'chatgpt-export', sourceRef: 'conv-1', type: 'conversation', title: 'Chat', bodyMd: `Renewal at 12k [${mail}].` }).recordId;
    expect(readable(db, chatgpt, conv)).toBe(true);
    expect(readable(db, bot, conv)).toBe(false);
    // A file uploaded that quotes it.
    const up = await ingestUpload(db, config, Buffer.from(`# Notes\n\nRenewal at 12k [${mail}].\n`), { name: 'notes.md' });
    const upId = (up as { record_id: string }).record_id;
    expect(readable(db, chatgpt, upId)).toBe(true);
    expect(readable(db, bot, upId)).toBe(false);
    setLabel(db, 'Label_1', { share_apps: false });
    expect(readable(db, chatgpt, memo)).toBe(false);
    expect(readable(db, chatgpt, imp)).toBe(false);
    expect(readable(db, chatgpt, conv)).toBe(false);
    expect(readable(db, chatgpt, upId)).toBe(false);
    // A connection can't cite what it can't read (reported by position, not by id).
    const refused = saveMemory(db, chatgpt, { title: 'Again', content_md: `See [${mail}].` });
    expect(refused).toMatchObject({ status: 'rejected' });
    expect(JSON.stringify(refused)).not.toContain(mail);
    // Memories saved before this existed get their citations from the migration.
    setLabel(db, 'Label_1', { share_apps: true });
    db.prepare("DELETE FROM edges WHERE rel = 'cites'").run();
    MIGRATIONS.find((m) => m.version === 30)!.run!(db);
    expect(db.prepare("SELECT dst_id FROM edges WHERE src_id = ? AND rel = 'cites'").all(memo)).toEqual([{ dst_id: mail }]);
    expect(readable(db, bot, memo)).toBe(false);
  });
  it('a label gained is granted only with the content stored for it, never with older content', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    let labels = ['Label_P'];
    let history = '10';
    let text = 'Sensitive draft. Please keep private.';
    let failFull = false;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_P', name: 'Private', type: 'user' }, { id: 'Label_S', name: 'Shared', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: labels.includes(u.searchParams.get('labelIds')!) ? [{ id: 't1', historyId: history }] : [] }) : undefined),
      (u) => {
        if (!u.pathname.endsWith('/threads/t1')) return;
        if (u.searchParams.get('format') === 'full' && failFull) return json({ error: { message: 'backend' } }, 500);
        return json(thread('t1', history, labels, text));
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_P', { collect: true });
    setLabel(db, 'Label_S', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = 't1'").get() as { id: string }).id;
    expect(readable(db, chatgpt, id)).toBe(false);
    // The sensitive message is removed and the thread is shared, but its new content can't be fetched.
    labels = ['Label_P', 'Label_S'];
    history = '11';
    text = 'Renewal at 12k.';
    failFull = true;
    db.prepare("UPDATE gmail_threads SET history_id = '' WHERE thread_id = 't1'").run();
    await syncGmail(db, api);
    expect(readable(db, chatgpt, id)).toBe(false); // the stored (old) content is not shared
    expect(getRecord(db, id)!.body_md).toContain('Sensitive draft');
    failFull = false;
    await syncGmail(db, api);
    expect(readable(db, chatgpt, id)).toBe(true);
    expect(getRecord(db, id)!.body_md).not.toContain('Sensitive draft');
  });
  it('a held or uncollected update never gains sharing, on that sync or later ones', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    const state = { t1: { labels: ['Label_P'], history: '10', text: 'Sensitive draft one.' }, t2: { labels: ['Label_P'], history: '10', text: 'Sensitive draft two.' } };
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_P', name: 'Private', type: 'user' }, { id: 'Label_S', name: 'Shared', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: (['t1', 't2'] as const).filter((t) => state[t].labels.includes(u.searchParams.get('labelIds')!)).map((id) => ({ id, historyId: state[id].history })) }) : undefined),
      (u) => {
        const t = (['t1', 't2'] as const).find((x) => u.pathname.endsWith(`/threads/${x}`));
        return t ? json(thread(t, state[t].history, state[t].labels, state[t].text)) : undefined;
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_P', { collect: true });
    setLabel(db, 'Label_S', { share_apps: true }); // shared, not collected
    await syncGmail(db, api);
    const rec = (t: string) => (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = ?").get(t) as { id: string }).id;
    // t1: the owner has edited it; its update is held. t2: it leaves the collected label.
    ownerEditRecord(db, rec('t1'), { bodyMd: 'Owner notes with a private detail.' });
    state.t1 = { labels: ['Label_P', 'Label_S'], history: '11', text: 'Renewal at 12k.' };
    state.t2 = { labels: ['Label_S'], history: '11', text: 'Renewal at 14k.' };
    db.prepare("UPDATE gmail_threads SET history_id = '' WHERE thread_id IN ('t1', 't2')").run();
    for (let i = 0; i < 3; i++) {
      await syncGmail(db, api);
      expect(readable(db, chatgpt, rec('t1')), `t1 sync ${i}`).toBe(false);
      expect(readable(db, chatgpt, rec('t2')), `t2 sync ${i}`).toBe(false);
    }
    // Collecting the shared label brings t2's current content, and then sharing.
    setLabel(db, 'Label_S', { collect: true });
    await syncGmail(db, api);
    expect(getRecord(db, rec('t2'))!.body_md).toContain('14k');
    expect(readable(db, chatgpt, rec('t2'))).toBe(true);
    expect(readable(db, chatgpt, rec('t1'))).toBe(false); // still the owner's edit
  });
  it('sharing a label later never exposes a held, edited or unverified record', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    let history = '10';
    let text = 'Sensitive draft.';
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_P', name: 'Private', type: 'user' }, { id: 'Label_S', name: 'Later', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1', historyId: history }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/t1') ? json(thread('t1', history, ['Label_P', 'Label_S'], text)) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_P', { collect: true });
    await syncGmail(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = 't1'").get() as { id: string }).id;
    ownerEditRecord(db, id, { bodyMd: 'Owner notes with a private detail.' });
    history = '11';
    text = 'Replacement.';
    db.prepare("UPDATE gmail_threads SET history_id = '' WHERE thread_id = 't1'").run();
    await syncGmail(db, api); // held
    expect(db.prepare("SELECT COUNT(*) AS n FROM gmail_thread_labels WHERE thread_id = 't1'").get()).toEqual({ n: 2 }); // memberships kept
    setLabel(db, 'Label_S', { share_apps: true });
    expect(readable(db, chatgpt, id)).toBe(false);
    // An unverified thread (as migration 36 leaves one from before content tracking) isn't shared either.
    db.prepare('UPDATE records SET owner_override = 0 WHERE id = ?').run(id);
    db.prepare("UPDATE gmail_threads SET content_current = 0 WHERE thread_id = 't1'").run();
    expect(readable(db, chatgpt, id)).toBe(false);
    db.prepare("UPDATE gmail_threads SET content_current = 1 WHERE thread_id = 't1'").run();
    expect(readable(db, chatgpt, id)).toBe(true);
    MIGRATIONS.find((m) => m.version === 36)!.run?.(db);
    db.exec(MIGRATIONS.find((m) => m.version === 36)!.sql);
    expect(readable(db, chatgpt, id)).toBe(false);
    expect(db.prepare("SELECT content_current, history_id FROM gmail_threads WHERE thread_id = 't1'").get()).toEqual({ content_current: 0, history_id: '' });
  });
  it('sharing one label never exposes a label whose name normalises the same way', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_A', name: 'Customer Updates', type: 'user' }, { id: 'Label_B', name: 'Customer-Updates', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: u.searchParams.get('labelIds') === 'Label_B' ? [{ id: 'tb', historyId: '1' }] : [] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/tb') ? json(thread('tb', '1', ['Label_B'], 'Private customer note.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    const labels = await refreshLabels(db, api);
    expect(new Set(labels.map((l) => l.tag)).size).toBe(2); // distinct tags
    setLabel(db, 'Label_B', { collect: true });
    await syncGmail(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = 'tb'").get() as { id: string }).id;
    setLabel(db, 'Label_A', { collect: true, share_apps: true }); // the other label
    expect(readable(db, chatgpt, id)).toBe(false);
    // Even a tag added by hand that matches the shared label's grants nothing: sharing goes by label ID.
    const tagA = labels.find((l) => l.label_id === 'Label_A')!.tag;
    db.prepare("INSERT INTO record_tags (record_id, tag, origin, created_at) VALUES (?, ?, 'owner', 'x')").run(id, tagA);
    expect(readable(db, chatgpt, id)).toBe(false);
    setLabel(db, 'Label_B', { share_apps: true });
    expect(readable(db, chatgpt, id)).toBe(true);
  });

  it('a label removed in Gmail stops sharing the thread; a failed fetch is retried', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    let labelsOnThread = ['Label_1'];
    let failFull = true;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }, { id: 'Label_2', name: 'Other', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: u.searchParams.get('labelIds') === 'Label_1' && labelsOnThread.includes('Label_1') ? [{ id: 't1', historyId: '10' }] : [] }) : undefined),
      (u) => {
        if (!u.pathname.endsWith('/threads/t1')) return;
        if (u.searchParams.get('format') === 'full' && failFull) return json({ error: { message: 'backend' } }, 500);
        return json(thread('t1', '10', labelsOnThread, 'Renewal at 12k.'));
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true, share_apps: true });
    expect((await syncGmail(db, api)).failed).toBe(1); // Google failed: queued for a retry
    expect(db.prepare("SELECT history_id FROM gmail_threads WHERE thread_id = 't1'").get()).toEqual({ history_id: '' });
    failFull = false;
    await syncGmail(db, api); // retried first
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = 't1'").get() as { id: string }).id;
    expect(readable(db, chatgpt, id)).toBe(true);
    // The owner removes the shared label in Gmail: the thread no longer appears in it, but the
    // re-check of known threads updates its labels, and it is private again.
    labelsOnThread = ['Label_2'];
    await syncGmail(db, api);
    expect(readable(db, chatgpt, id)).toBe(false);
  });

  it('signing in as another Google account starts the label choices afresh', async () => {
    const { db, config, key, chatgpt } = setup();
    resetPendingConnects();
    saveClient(db, key, parseClientJson(CLIENT_JSON));
    let who = 'sub-a';
    const g = fakeGoogle([
      (u) => (u.pathname === '/token' ? json({ access_token: 'ya29.x', refresh_token: REFRESH, scope: 'openid email https://www.googleapis.com/auth/gmail.readonly' }) : undefined),
      (u) => (u.pathname === '/v1/userinfo' ? json({ sub: who, email: `${who}@example.test` }) : undefined),
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 'ta', historyId: '1' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/ta') ? json(thread('ta', '1', ['INBOX'], 'Account A mail.')) : undefined),
    ]);
    const signIn = async () => {
      const state = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
      expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'c', state }, g.fetch)).toMatchObject({ ok: true });
    };
    await signIn();
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'INBOX', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source_ref = 'ta'").get() as { id: string }).id;
    expect(readable(db, chatgpt, id)).toBe(true);
    // The same account again keeps the choices.
    await signIn();
    expect(googleStatus(db, config).labels.map((l) => l.collect)).toEqual([1]);
    // Another account: nothing collected or shared, and A's mail is private.
    who = 'sub-b';
    await signIn();
    expect(googleStatus(db, config).labels).toEqual([]);
    expect(readable(db, chatgpt, id)).toBe(false);
    // A sync started for one account stops when another signs in.
    const stale = new GoogleApi(db, key, g.fetch, 1);
    who = 'sub-c';
    await signIn();
    await expect(stale.json('https://gmail.googleapis.com/gmail/v1/users/me/labels')).rejects.toThrow(/sign-in changed/);
  });

  it('a response that arrives after another sign-in is never stored', async () => {
    const { db, key } = setup();
    connected(db, key);
    db.prepare("UPDATE google_connection SET account_sub = 'sub-a', connected_at = '2026-10-23T00:00:00.000Z' WHERE id = 1").run();
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 'tx', historyId: '1' }] }) : undefined),
      (u) => {
        if (!u.pathname.endsWith('/threads/tx')) return;
        // Another account signs in while this request is in flight.
        saveToken(db, key, REFRESH, 'b@example.test', 'sub-b', ['https://www.googleapis.com/auth/gmail.readonly']);
        return json(thread('tx', '1', ['INBOX'], 'Account A mail.'));
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'INBOX', { collect: true, share_apps: true });
    await expect(syncGmail(db, api)).rejects.toThrow(/sign-in changed/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source_ref = 'tx'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM gmail_thread_labels WHERE thread_id = 'tx'").get()).toEqual({ n: 0 });
    expect(connection(db)?.account_sub).toBe('sub-b');
  });

  it('labels are applied even when the content cannot be stored; long label lists fit; history overflow re-checks all', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `Label_${i}`, name: `Label ${i}`, type: 'user' }));
    let labelsOnThread = ['Label_0', ...many.slice(1).map((l) => l.id)];
    let history = '10';
    let failFull = false;
    let overflow = false;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: many }) : undefined),
      (u) => (u.pathname.endsWith('/history') && overflow ? json({ history: [], historyId: '500', nextPageToken: 'more' }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: u.searchParams.get('labelIds') === 'Label_0' && labelsOnThread.includes('Label_0') ? [{ id: 't1', historyId: history }] : [] }) : undefined),
      (u) => {
        if (!u.pathname.endsWith('/threads/t1')) return;
        if (u.searchParams.get('format') === 'full' && failFull) return json({ error: { message: 'backend' } }, 500);
        return json(thread('t1', history, labelsOnThread, 'Renewal at 12k.'));
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_0', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = 't1'").get() as { id: string }).id;
    expect(readable(db, chatgpt, id)).toBe(true); // 30 labels didn't break the record (tags are capped)
    expect(getTags(db, id).length).toBeLessThanOrEqual(21);
    // The shared label is removed and the thread changes, but its content can't be fetched now.
    labelsOnThread = ['Label_1'];
    history = '11';
    failFull = true;
    await syncGmail(db, api);
    expect(readable(db, chatgpt, id)).toBe(false); // the labels from the cheap re-check applied anyway
    // More history than a sync reads: every known thread is marked for a re-check, the checkpoint restarts.
    overflow = true;
    db.prepare("UPDATE gmail_threads SET history_id = '11'").run();
    await syncGmail(db, api);
    expect(connection(db)?.gmail_history_id).toBe('500');
  });

  it('a shared label removed from many threads stops sharing all of them at once; history overflow fails closed', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    db.prepare("UPDATE google_connection SET gmail_history_id = '50' WHERE id = 1").run();
    const ids = ['t1', 't2', 't3', 't4'];
    const labelsOf = new Map(ids.map((t) => [t, ['Label_1']]));
    let history: unknown = { historyId: '50' };
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }, { id: 'Label_2', name: 'Other', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/history') ? json(history) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: u.searchParams.get('labelIds') === 'Label_1' ? ids.filter((t) => labelsOf.get(t)!.includes('Label_1')).map((id) => ({ id, historyId: '10' })) : [] }) : undefined),
      (u) => {
        const t = ids.find((x) => u.pathname.endsWith(`/threads/${x}`));
        return t ? json(thread(t, '10', labelsOf.get(t)!, `Note ${t}.`)) : undefined;
      },
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const rec = (t: string) => (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = ?").get(t) as { id: string }).id;
    const shared = () => ids.filter((t) => readable(db, chatgpt, rec(t)));
    expect(shared()).toEqual(ids);
    const limits = { marked: GMAIL_LIMITS.recheckMarked, all: GMAIL_LIMITS.recheckPerRun };
    GMAIL_LIMITS.recheckMarked = 1; // far fewer re-checks per sync than threads changed
    GMAIL_LIMITS.recheckPerRun = 1;
    try {
      // The label is removed from three threads, and the fourth's (labelled) message is deleted.
      for (const t of ['t1', 't2', 't3']) labelsOf.set(t, ['Label_2']);
      history = {
        history: [
          { labelsRemoved: ['t1', 't2', 't3'].map((t) => ({ labelIds: ['Label_1'], message: { threadId: t } })) },
          { messagesDeleted: [{ message: { threadId: 't4' } }] },
        ],
        historyId: '60',
      };
      await syncGmail(db, api);
      expect(shared()).toEqual([]); // all at once, not one re-check at a time
      // The re-checks restore what still holds (t4 still has the label on its other messages).
      history = { historyId: '60' };
      for (let i = 0; i < 4; i++) await syncGmail(db, api);
      expect(shared()).toEqual(['t4']);
      // More history than a sync reads: nothing is shared until each thread is checked again.
      for (const t of ids) labelsOf.set(t, ['Label_1']);
      GMAIL_LIMITS.recheckMarked = limits.marked;
      GMAIL_LIMITS.recheckPerRun = limits.all;
      await syncGmail(db, api);
      expect(shared()).toEqual(ids);
      GMAIL_LIMITS.recheckMarked = 1;
      GMAIL_LIMITS.recheckPerRun = 1;
      history = { history: [], historyId: '900', nextPageToken: 'more' };
      await syncGmail(db, api);
      expect(shared().length).toBeLessThanOrEqual(1); // at most the one re-checked
    } finally {
      GMAIL_LIMITS.recheckMarked = limits.marked;
      GMAIL_LIMITS.recheckPerRun = limits.all;
    }
  });

  it('history failing part-way still withdraws what it reported; a private label shared after a history gap grants nothing stale', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    db.prepare("UPDATE google_connection SET gmail_history_id = '50' WHERE id = 1").run();
    let mode: 'quiet' | 'page2fails' | 'expired' | 'overflow' = 'quiet';
    let onT2 = ['Label_1', 'Label_2'];
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }, { id: 'Label_2', name: 'Private', type: 'user' }] }) : undefined),
      (u) => {
        if (u.pathname.endsWith('/profile')) return mode === 'expired' ? json({ error: { message: 'backend' } }, 500) : json({ historyId: '50' });
        if (!u.pathname.endsWith('/history')) return;
        if (mode === 'page2fails') return u.searchParams.get('pageToken') ? json({ error: { message: 'backend' } }, 500) : json({ history: [{ labelsRemoved: [{ labelIds: ['Label_1'], message: { threadId: 't1' } }] }], historyId: '60', nextPageToken: 'p2' });
        if (mode === 'expired') return json({ error: { message: 'gone' } }, 404);
        if (mode === 'overflow') return json({ history: [], historyId: '70', nextPageToken: 'more' });
        return json({ historyId: '50' });
      },
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: u.searchParams.get('labelIds') === 'Label_1' ? [{ id: 't1', historyId: '10' }, { id: 't2', historyId: '10' }] : [] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/t1') ? json(thread('t1', '10', ['Label_1'], 'Note one.')) : undefined),
      (u) => (u.pathname.endsWith('/threads/t2') ? json(thread('t2', '10', onT2, 'Note two.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true, share_apps: true });
    setLabel(db, 'Label_2', { collect: true }); // collected, private
    await syncGmail(db, api);
    const rec = (t: string) => (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = ?").get(t) as { id: string }).id;
    expect(readable(db, chatgpt, rec('t1'))).toBe(true);
    // Page one reports the removal, page two fails: the sync fails, the removal still applies.
    mode = 'page2fails';
    await expect(syncGmail(db, api)).rejects.toThrow();
    expect(readable(db, chatgpt, rec('t1'))).toBe(false);
    expect(connection(db)?.gmail_history_id).toBe('50'); // read again next time
    // An expired checkpoint whose replacement can't be fetched: sharing is withdrawn anyway.
    mode = 'quiet';
    await syncGmail(db, api);
    expect(readable(db, chatgpt, rec('t2'))).toBe(true);
    mode = 'expired';
    await expect(syncGmail(db, api)).rejects.toThrow();
    expect(readable(db, chatgpt, rec('t2'))).toBe(false);
    // t2 leaves the private label during a gap in history; sharing that label afterwards, while t2
    // still waits for its re-check, must not use its old membership.
    mode = 'quiet';
    db.prepare("UPDATE google_connection SET gmail_history_id = '50' WHERE id = 1").run();
    await syncGmail(db, api);
    expect(db.prepare("SELECT COUNT(*) AS n FROM gmail_thread_labels WHERE thread_id = 't2' AND label_id = 'Label_2'").get()).toEqual({ n: 1 });
    onT2 = ['Label_1'];
    mode = 'overflow';
    const limits = { marked: GMAIL_LIMITS.recheckMarked, all: GMAIL_LIMITS.recheckPerRun };
    GMAIL_LIMITS.recheckMarked = 0;
    GMAIL_LIMITS.recheckPerRun = 0;
    try {
      await syncGmail(db, api);
    } finally {
      GMAIL_LIMITS.recheckMarked = limits.marked;
      GMAIL_LIMITS.recheckPerRun = limits.all;
    }
    setLabel(db, 'Label_2', { share_apps: true });
    setLabel(db, 'Label_1', { share_apps: false });
    expect(readable(db, chatgpt, rec('t2'))).toBe(false);
  });

  it('new mail seen in history is collected even when it is not on the newest page', async () => {
    const { db, key } = setup();
    connected(db, key);
    db.prepare("UPDATE google_connection SET gmail_history_id = '50' WHERE id = 1").run();
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/history') ? json({ history: [{ messagesAdded: [{ message: { threadId: 'tn', labelIds: ['Label_1'] } }] }], historyId: '60' }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [] }) : undefined), // not on the page read
      (u) => (u.pathname.endsWith('/threads/tn') ? json(thread('tn', '60', ['Label_1'], 'A new message.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true });
    await syncGmail(db, api);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'gmail' AND source_ref = 'tn'").get()).toEqual({ n: 1 });
    expect(connection(db)?.gmail_history_id).toBe('60');
  });

  it('after history is lost, a completed (even capped) label is swept again to its end', async () => {
    const { db, key } = setup();
    connected(db, key);
    db.prepare("UPDATE google_connection SET gmail_history_id = 'expired' WHERE id = 1").run();
    let historyCalls = 0; // the first history request finds the checkpoint expired
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/history') && historyCalls++ === 0 ? json({ error: { message: 'gone' } }, 404) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json(u.searchParams.get('pageToken') === 'p2' ? { threads: [{ id: 't2', historyId: '2' }] } : { threads: [{ id: 't1', historyId: '1' }], nextPageToken: 'p2' }) : undefined),
      (u) => (u.pathname.endsWith('/threads/t1') ? json(thread('t1', '1', ['Label_1'], 'One.')) : undefined),
      (u) => (u.pathname.endsWith('/threads/t2') ? json(thread('t2', '2', ['Label_1'], 'Two.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true });
    db.prepare("UPDATE gmail_labels SET backfill_done = 1 WHERE label_id = 'Label_1'").run();
    const cap = GMAIL_LIMITS.threadsPerLabel;
    GMAIL_LIMITS.threadsPerLabel = 1; // already at its cap
    try {
      await syncGmail(db, api); // history lost: the sweep restarts from the newest page
      await syncGmail(db, api); // and continues past the cap
    } finally {
      GMAIL_LIMITS.threadsPerLabel = cap;
    }
    expect((db.prepare("SELECT source_ref FROM records WHERE source = 'gmail' ORDER BY source_ref").all() as { source_ref: string }[]).map((r) => r.source_ref)).toEqual(['t1', 't2']);
    expect(db.prepare("SELECT sweep, backfill_done FROM gmail_labels WHERE label_id = 'Label_1'").get()).toEqual({ sweep: 0, backfill_done: 1 });
  });

  it('a sign-in started before a disconnect is not used after it', async () => {
    const { db, config, key } = setup();
    resetPendingConnects();
    saveClient(db, key, parseClientJson(CLIENT_JSON));
    const g = fakeGoogle([
      (u) => (u.pathname === '/token' ? json({ access_token: 'ya29.x', refresh_token: REFRESH, scope: 'openid email' }) : undefined),
      (u) => (u.pathname === '/v1/userinfo' ? json({ sub: 'sub-a', email: 'a@example.test' }) : undefined),
    ]);
    const older = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
    const newer = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'c', state: newer }, g.fetch)).toMatchObject({ ok: true });
    clearToken(db); // the owner disconnects
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'c', state: older }, g.fetch)).toMatchObject({ ok: false });
    expect(connection(db)?.token_sealed).toBeNull();
  });

  it('deleting a shared label in Gmail stops sharing its threads at once; a removed newest message updates the thread', async () => {
    const { db, key, chatgpt } = setup();
    connected(db, key);
    let labels = [{ id: 'Label_S', name: 'Shared', type: 'user' }];
    let messages = 2;
    const twoMessages = () => {
      const t = thread('t1', String(10 + messages), ['Label_S'], 'First message.');
      const second = { ...t.messages[0]!, id: 't1-2', internalDate: '1790000100000', payload: { ...t.messages[0]!.payload, parts: [{ mimeType: 'text/plain', body: { data: b64url('Second message.') } }] } };
      return { ...t, messages: messages === 2 ? [t.messages[0]!, second] : [t.messages[0]!] };
    };
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1', historyId: String(10 + messages) }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/t1') ? json(twoMessages()) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_S', { collect: true, share_apps: true });
    await syncGmail(db, api);
    const id = (db.prepare("SELECT id FROM records WHERE source = 'gmail' AND source_ref = 't1'").get() as { id: string }).id;
    expect(getRecord(db, id)!.body_md).toContain('Second message.');
    // The newest message is deleted: the thread's latest date goes back, but the record follows.
    messages = 1;
    await syncGmail(db, api);
    expect(getRecord(db, id)!.body_md).not.toContain('Second message.');
    expect(readable(db, chatgpt, id)).toBe(true);
    labels = [];
    await refreshLabels(db, api);
    expect(readable(db, chatgpt, id)).toBe(false);
    expect(db.prepare("SELECT collect, share_apps FROM gmail_labels WHERE label_id = 'Label_S'").get()).toEqual({ collect: 0, share_apps: 0 });
  });

  it('a label deleted in Gmail stops being collected, and Drive still syncs', async () => {
    const { db, config, key } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_X', name: 'Gone soon', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/gmail/v1/users/me/threads') ? json({ error: { message: 'Requested entity was not found.' } }, 404) : undefined),
      (u) => (u.pathname === '/drive/v3/files' ? json({ files: [{ id: 'n1', name: 'note.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T00:00:00.000Z' }] }) : undefined),
      (u) => (u.pathname === '/drive/v3/files/n1' ? new Response('A note.') : undefined),
    ]);
    await refreshLabels(db, new GoogleApi(db, key, g.fetch, 1));
    setLabel(db, 'Label_X', { collect: true });
    saveFolder(db, { folder_id: 'r', name: 'R', project: null, collect: true });
    await googleSync(db, config, g.fetch);
    expect(db.prepare("SELECT collect FROM gmail_labels WHERE label_id = 'Label_X'").get()).toEqual({ collect: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'gdrive'").get()).toEqual({ n: 1 });
  });

  it('known threads are not fetched again just because a listing omits their historyId', async () => {
    const { db, key } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1' }] }) : undefined), // no historyId
      (u) => (u.pathname.endsWith('/threads/t1') ? json(thread('t1', '10', ['Label_1'], 'One.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true });
    await syncGmail(db, api);
    const full = () => g.calls.filter((c) => c.includes('/threads/t1?format=full')).length;
    const before = full();
    await syncGmail(db, api);
    await syncGmail(db, api);
    expect(full()).toBe(before);
  });

  it('an older sign-in finishing after a newer one is not used', async () => {
    const { db, config, key } = setup();
    resetPendingConnects();
    saveClient(db, key, parseClientJson(CLIENT_JSON));
    let who = 'sub-a';
    const g = fakeGoogle([
      (u) => (u.pathname === '/token' ? json({ access_token: 'ya29.x', refresh_token: REFRESH, scope: 'openid email' }) : undefined),
      (u) => (u.pathname === '/v1/userinfo' ? json({ sub: who, email: `${who}@example.test` }) : undefined),
    ]);
    const stateA = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
    const stateB = new URL(startConnect(db, key, config.googleRedirectUri)).searchParams.get('state')!;
    who = 'sub-b';
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'c', state: stateB }, g.fetch)).toMatchObject({ ok: true });
    who = 'sub-a';
    expect(await finishConnect(db, key, config.googleRedirectUri, { code: 'c', state: stateA }, g.fetch)).toMatchObject({ ok: false, message: expect.stringContaining('meanwhile') });
    expect(connection(db)?.account_sub).toBe('sub-b');
  });

  it('redacts credentials in label and Drive names; a missing connector key is a sync error, not a crash', async () => {
    const { db, config, key } = setup();
    connected(db, key);
    const secretName = 'key sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd';
    const g = fakeGoogle([(u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_S', name: secretName, type: 'user' }] }) : undefined)]);
    const labels = await refreshLabels(db, new GoogleApi(db, key, g.fetch, 1));
    expect(JSON.stringify(labels)).not.toContain('sk-proj-AbCd');
    expect(safeDriveName(`${secretName}.pdf`)).not.toContain('sk-proj-AbCd');
    config.connectorsKeyFile = '/nonexistent/connectors.key';
    await googleSync(db, config, g.fetch);
    expect(connection(db)?.last_error).toMatch(/connector key/);
  });

  it('a label whose normalized tag would be a credential gets a tag from its ID', async () => {
    const { db, key } = setup();
    connected(db, key);
    const g = fakeGoogle([(u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_9', name: `rk\\\\_live\\\\_${'a1'.repeat(12)}`, type: 'user' }] }) : undefined)]);
    const labels = await refreshLabels(db, new GoogleApi(db, key, g.fetch, 1));
    expect(labels[0]!.tag).not.toMatch(/a1a1a1a1/);
    expect(labels[0]!.tag).toMatch(/^gmail\/(label-[0-9a-f]{12}|redacted)/);
  });

  it('fits long label names into tags without collisions, and trims quoted replies', () => {
    const a = labelTag('Projects/Very long client name number one');
    const b = labelTag('Projects/Very long client name number two');
    expect(a.length).toBeLessThanOrEqual(40);
    expect(a).not.toBe(b);
    expect(trimQuoted('Thanks!\n\nOn Mon, 2 Mar 2026 at 09:00, Ana <a@x>\nwrote:\n> earlier\n> more')).toBe('Thanks!');
    expect(trimQuoted('Line one\n> a quote\nLine two')).toBe('Line one\nLine two');
  });
});

describe('Drive', () => {
  it('collects the chosen folders: Docs as Markdown, text files read, other Google formats skipped', async () => {
    const { db, config, key, chatgpt } = setup();
    connected(db, key);
    const files: Record<string, { id: string; name: string; mimeType: string; modifiedTime: string }[]> = {
      root1: [
        { id: 'doc1', name: 'Pricing plan', mimeType: 'application/vnd.google-apps.document', modifiedTime: '2026-10-01T10:00:00.000Z' },
        { id: 'sub1', name: 'Notes', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-10-01T10:00:00.000Z' },
        { id: 'form1', name: 'Survey', mimeType: 'application/vnd.google-apps.form', modifiedTime: '2026-10-01T10:00:00.000Z' },
      ],
      sub1: [{ id: 'txt1', name: 'ideas.txt', mimeType: 'text/plain', modifiedTime: '2026-10-02T10:00:00.000Z' }],
    };
    const g = fakeGoogle([
      (u) => {
        if (u.pathname !== '/drive/v3/files') return;
        const parent = /'([^']+)' in parents/.exec(u.searchParams.get('q') ?? '')?.[1] ?? '';
        return json({ files: files[parent] ?? [] });
      },
      (u) => (u.pathname === '/drive/v3/files/doc1/export' && u.searchParams.get('mimeType') === 'text/markdown' ? new Response('# Pricing plan\n\nOne-time pricing.') : undefined),
      (u) => (u.pathname === '/drive/v3/files/txt1' && u.searchParams.get('alt') === 'media' ? new Response('A new idea.') : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    saveFolder(db, { folder_id: 'root1', name: 'Work', project: 'Orbit', collect: true });
    const out = await syncDrive(db, config, api);
    expect(out).toMatchObject({ created: 2, skipped: 1, failed: 0 });
    const doc = db.prepare("SELECT * FROM records WHERE source = 'gdrive' AND source_ref = 'doc1'").get() as { id: string; body_md: string; project: string; title: string };
    expect(doc).toMatchObject({ project: 'Orbit', title: 'Pricing plan' });
    expect(doc.body_md).toContain('One-time pricing.');
    expect(readable(db, chatgpt, doc.id)).toBe(true); // Drive isn't restricted (DEC-10)
    expect(db.prepare("SELECT skipped FROM drive_files WHERE file_id = 'form1'").get()).toEqual({ skipped: 'a Google format TensorBank does not read' });
    // Unchanged files aren't downloaded again.
    const downloads = g.calls.filter((c) => c.includes('/export') || c.includes('/txt1?alt=media')).length;
    expect((await syncDrive(db, config, api)).fetched).toBe(0);
    expect(g.calls.filter((c) => c.includes('/export') || c.includes('/txt1?alt=media')).length).toBe(downloads);
    // The folder is given another project: unchanged files follow it.
    saveFolder(db, { folder_id: 'root1', name: 'Work', project: 'Atlas', collect: true });
    await syncDrive(db, config, api);
    expect(getRecord(db, doc.id)!.project).toBe('Atlas');
  });

  it('a folder that uses the whole budget every time does not starve the next one', async () => {
    const { db, config, key } = setup();
    connected(db, key);
    let pass = 0;
    const g = fakeGoogle([
      (u) => {
        if (u.pathname !== '/drive/v3/files') return;
        const parent = /'([^']+)' in parents/.exec(u.searchParams.get('q') ?? '')?.[1];
        // Folder A's file changes on every pass; folder B has one file waiting.
        if (parent === 'A') return json({ files: [{ id: 'a1', name: 'a.txt', mimeType: 'text/plain', modifiedTime: `2026-10-0${1 + pass}T00:00:00.000Z` }] });
        if (parent === 'B') return json({ files: [{ id: 'b1', name: 'b.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T00:00:00.000Z' }] });
        return json({ files: [] });
      },
      (u) => (u.pathname.startsWith('/drive/v3/files/') ? new Response('Some text.') : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    saveFolder(db, { folder_id: 'A', name: 'A', project: null, collect: true });
    saveFolder(db, { folder_id: 'B', name: 'B', project: null, collect: true });
    const per = DRIVE_LIMITS.filesPerRun;
    DRIVE_LIMITS.filesPerRun = 1;
    try {
      for (pass = 0; pass < 3; pass++) await syncDrive(db, config, api);
    } finally {
      DRIVE_LIMITS.filesPerRun = per;
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'gdrive' AND source_ref = 'b1'").get()).toEqual({ n: 1 });
  });

  it('a file that fails to download waits before it is tried again', async () => {
    const { db, config, key } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname === '/drive/v3/files' ? json({ files: [{ id: 'bad1', name: 'locked.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T00:00:00.000Z' }] }) : undefined),
      (u) => (u.pathname === '/drive/v3/files/bad1' ? json({ error: { message: 'forbidden' } }, 403) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    saveFolder(db, { folder_id: 'r', name: 'R', project: null, collect: true });
    expect((await syncDrive(db, config, api)).failed).toBe(1);
    expect((await syncDrive(db, config, api)).fetched).toBe(0); // waiting out its retry delay
    expect((db.prepare("SELECT skipped FROM drive_files WHERE file_id = 'bad1'").get() as { skipped: string }).skipped).toMatch(/^retry after /);
  });
});

describe('Drive: settings during a sync', () => {
  it('stops collecting a folder removed while a file was being read', async () => {
    const { db, config, key } = setup();
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname === '/drive/v3/files' ? json({ files: [{ id: 'a1', name: 'a.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T10:00:00.000Z' }, { id: 'a2', name: 'b.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T10:00:00.000Z' }] }) : undefined),
      (u) => {
        if (u.pathname !== '/drive/v3/files/a1') return;
        removeFolder(db, 'root9'); // the owner clicks Stop collecting while this downloads
        return new Response('First file.');
      },
      (u) => (u.pathname === '/drive/v3/files/a2' ? new Response('Second file.') : undefined),
    ]);
    saveFolder(db, { folder_id: 'root9', name: 'Gone', project: null, collect: true });
    await syncDrive(db, config, new GoogleApi(db, key, g.fetch, 1));
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'gdrive'").get()).toEqual({ n: 0 });
    expect(g.calls.some((c) => c.includes('/files/a2'))).toBe(false);
  });
});

describe('Gmail: settings during a sync', () => {
  it('a label turned off while a thread is fetched: the thread is not stored and the label walk stops', async () => {
    const { db, key } = setup();
    let offOnce = false;
    connected(db, key);
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 't1', historyId: '10' }, { id: 't2', historyId: '11' }] }) : undefined),
      (u) => {
        if (!u.pathname.endsWith('/threads/t1')) return;
        if (!offOnce) (offOnce = true), setLabel(db, 'Label_1', { collect: false }); // the owner turns Collect off meanwhile
        return json(thread('t1', '10', ['Label_1'], 'Private mail.'));
      },
      (u) => (u.pathname.endsWith('/threads/t2') ? json(thread('t2', '11', ['Label_1'], 'More mail.')) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true });
    await syncGmail(db, api);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'gmail'").get()).toEqual({ n: 0 });
    expect(g.calls.some((x) => x.includes('/threads/t2?format=full'))).toBe(false);
    // Turned on again, with nothing changed in Gmail: the skipped thread is collected now.
    setLabel(db, 'Label_1', { collect: true });
    for (let i = 0; i < 3; i++) await syncGmail(db, api);
    expect(db.prepare("SELECT source_ref FROM records WHERE source = 'gmail' ORDER BY source_ref").all()).toEqual([{ source_ref: 't1' }, { source_ref: 't2' }]);
  });
});

describe('Gmail: oversized threads', () => {
  it('an oversized thread listed without a history ID is left to the re-check', async () => {
    const { db, key } = setup();
    connected(db, key);
    let full = 0;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 'big' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/big') && u.searchParams.get('format') === 'minimal' ? json({ id: 'big', historyId: '7', messages: [{ labelIds: ['Label_1'] }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/big') ? (full++, new Response('x'.repeat(33 << 20))) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true });
    for (let i = 0; i < 4; i++) await syncGmail(db, api);
    expect(full).toBeLessThanOrEqual(2);
    expect(db.prepare("SELECT history_id FROM gmail_threads WHERE thread_id = 'big'").get()).toEqual({ history_id: 'oversize:7' });
  });

  it('a thread too large to read is refused before parsing and not fetched again until it changes', async () => {
    const { db, key } = setup();
    connected(db, key);
    const big = 'x'.repeat(33 << 20);
    let full = 0;
    const g = fakeGoogle([
      (u) => (u.pathname.endsWith('/labels') ? json({ labels: [{ id: 'Label_1', name: 'Clients', type: 'user' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads') ? json({ threads: [{ id: 'big', historyId: '7' }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/big') && u.searchParams.get('format') === 'minimal' ? json({ id: 'big', historyId: '7', messages: [{ labelIds: ['Label_1'] }] }) : undefined),
      (u) => (u.pathname.endsWith('/threads/big') ? (full++, new Response(big)) : undefined),
    ]);
    const api = new GoogleApi(db, key, g.fetch, 1);
    await refreshLabels(db, api);
    setLabel(db, 'Label_1', { collect: true });
    await syncGmail(db, api);
    await syncGmail(db, api);
    expect(full).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'gmail'").get()).toEqual({ n: 0 });
  });
});

describe('Drive: subfolders', () => {
  it('collects only the chosen subfolders, or all but them', async () => {
    const tree: Record<string, { id: string; name: string; mimeType: string; modifiedTime: string }[]> = {
      root: [
        { id: 'rootfile', name: 'top.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T10:00:00.000Z' },
        { id: 'subAAA', name: 'A', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-10-01T10:00:00.000Z' },
        { id: 'subBBB', name: 'B', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2026-10-01T10:00:00.000Z' },
      ],
      subAAA: [{ id: 'afile', name: 'a.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T10:00:00.000Z' }],
      subBBB: [{ id: 'bfile', name: 'b.txt', mimeType: 'text/plain', modifiedTime: '2026-10-01T10:00:00.000Z' }],
    };
    const run = async (mode: 'only' | 'except') => {
      const { db, config, key } = setup();
      connected(db, key);
      const g = fakeGoogle([
        (u) => {
          if (u.pathname !== '/drive/v3/files') return;
          const parent = /'([^']+)' in parents/.exec(u.searchParams.get('q') ?? '')?.[1] ?? '';
          return json({ files: tree[parent] ?? [] });
        },
        (u) => (/\/drive\/v3\/files\/\w+file$/.test(u.pathname) ? new Response(`text of ${u.pathname}`) : undefined),
      ]);
      saveFolder(db, { folder_id: 'root', name: 'Root', project: null, collect: true, subfolder_mode: mode, subfolders: [{ id: 'subAAA', name: 'A' }] });
      await syncDrive(db, config, new GoogleApi(db, key, g.fetch, 1));
      return (db.prepare("SELECT source_ref FROM records WHERE source = 'gdrive' ORDER BY source_ref").all() as { source_ref: string }[]).map((r) => r.source_ref);
    };
    expect(await run('only')).toEqual(['afile']);
    expect(await run('except')).toEqual(['bfile', 'rootfile']);
  });
});