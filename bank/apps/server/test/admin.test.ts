import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminApp } from '../src/admin/app.js';
import { createSession } from '../src/admin/sessions.js';
import { createOwner, hasOwner, resetOwner, unusedRecoveryCodes } from '../src/auth/owner.js';
import { base32Decode, currentStep, hotp, newTotpSecret } from '../src/auth/totp.js';
import { seedFixtures } from '../src/fixtures.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal, getPrincipal, sourceLabel } from '../src/principals.js';
import { saveProfile } from '../src/botindex.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { getRoute } from '../src/routing.js';
import { addEdge, getRecord, ingestSourceItem, insertRecord } from '../src/records.js';
import { afterPeople } from '../src/people.js';
import { requestDeletion } from '../src/deletion.js';
import { createWorkItem, modelMatches, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR as PLAYBOOKS } from './helpers.js';

const PASSWORD = 'correct horse battery';
let server: http.Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

async function start(opts: { owner?: boolean; webDir?: string; tailnet?: string } = {}) {
  const deps = makeDeps();
  const secret = newTotpSecret();
  if (opts.owner !== false) await createOwner(deps.db, { username: 'tom', password: PASSWORD, totpSecret: secret });
  if (opts.webDir) deps.config.webDir = opts.webDir;
  if (opts.tailnet) deps.config.adminTailnetHost = opts.tailnet;
  server = createAdminApp(deps).listen(0, '127.0.0.1');
  await new Promise((r) => server!.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const code = (offset = 0) => hotp(base32Decode(secret), currentStep() + offset);
  const api = async (method: string, p: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, json, text, headers: res.headers };
  };
  const login = async () => (await api('POST', '/api/session', { password: PASSWORD, code: code() })).json.token as string;
  return { deps, port, api, code, login };
}

function rawGet(port: number, p: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on('error', reject);
  });
}

describe('owner reset', () => {
  it('rejects password-like usernames and a username equal to the password', async () => {
    const { db } = makeDeps();
    const totpSecret = newTotpSecret();
    await expect(createOwner(db, { username: 'Galaxy2000$', password: PASSWORD, totpSecret })).rejects.toThrow(/Username/);
    await expect(createOwner(db, { username: 'longpassword1', password: 'longpassword1', totpSecret })).rejects.toThrow(/differ/);
    expect(hasOwner(db)).toBe(false);
  });

  it('deletes the owner, recovery codes and sessions, then allows a fresh owner', async () => {
    const { deps, api, login } = await start();
    seedFixtures(deps.db);
    const token = await login();
    const out = resetOwner(deps.db);
    expect(out.revokedTokens).toBe(0);
    expect(hasOwner(deps.db)).toBe(false);
    expect(unusedRecoveryCodes(deps.db)).toBe(0);
    expect((await api('GET', '/api/overview', undefined, token)).status).toBe(401);
    expect((await api('GET', '/api/session')).json).toMatchObject({ owner_exists: false });
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(6);
    await createOwner(deps.db, { username: 'tom', password: PASSWORD, totpSecret: newTotpSecret() });
    expect(unusedRecoveryCodes(deps.db)).toBe(10);
  });
});

describe('admin API', () => {
  it('requires a session for everything but the session probe', async () => {
    const { api } = await start();
    expect((await api('GET', '/api/session')).json).toMatchObject({ authenticated: false, owner_exists: true });
    for (const p of ['/api/overview', '/api/records', '/api/connections', '/api/work', '/api/audit', '/api/playbooks', '/api/system']) {
      expect((await api('GET', p)).status).toBe(401);
    }
    expect((await api('GET', '/api/overview', undefined, 'tbs_forged')).status).toBe(401);
  });

  it('keeps the sidebar as the owner arranged it, and refuses a malformed arrangement', async () => {
    const { api, login } = await start();
    const token = await login();
    expect((await api('GET', '/api/ui/sidebar')).status).toBe(401);
    expect((await api('GET', '/api/ui/sidebar', undefined, token)).json).toEqual({ sidebar: null });
    const sidebar = { order: ['/', '/library', '/voice'], hidden: ['/graph'] };
    expect((await api('PUT', '/api/ui/sidebar', { sidebar }, token)).status).toBe(200);
    expect((await api('GET', '/api/ui/sidebar', undefined, token)).json).toEqual({ sidebar });
    expect((await api('PUT', '/api/ui/sidebar', { sidebar: { order: ['/x', '/x'], hidden: [] } }, token)).status).toBe(400);
    expect((await api('PUT', '/api/ui/sidebar', { sidebar: { order: ['javascript:alert(1)'], hidden: [] } }, token)).status).toBe(400);
    expect((await api('PUT', '/api/ui/sidebar', { sidebar: null }, token)).json).toEqual({ sidebar: null });
  });

  it('QC298-5: what a new note cites is the owner\'s to say; migration 149 repairs older notes', async () => {
    const { api, login, deps } = await start();
    const token = await login();
    const cited = insertRecord(deps.db, { kind: 'source', type: 'note', title: 'Budget', source: 'manual', bodyMd: 'Budget.', originKind: 'owner' });
    const created = await api('POST', '/api/records', { title: 'Plan', body_md: `See [${cited}].` }, token);
    const id = created.json.record.id as string;
    const origin = (s: string) => (deps.db.prepare("SELECT origin FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(s, cited) as { origin: string }).origin;
    expect(origin(id)).toBe('owner');
    deps.db.prepare("UPDATE edges SET origin = 'source' WHERE src_id = ?").run(id);
    deps.db.exec(MIGRATIONS.find((m) => m.version === 149)!.sql);
    expect(origin(id)).toBe('owner');
  });
  it('removes a connection from Access: its sign-ins revoked, its saves kept, gone from the lists', async () => {
    const { api, login, deps } = await start();
    const token = await login();
    const app = createPrincipal(deps.db, { kind: 'assistant', name: 'Old Codex' });
    deps.db.prepare("INSERT INTO oauth_clients (client_id, registration, client_name, redirect_uris, token_endpoint_auth_method, metadata, created_at) VALUES ('cl_1', 'dcr', 'Codex', '[]', 'none', '{}', 'x')").run();
    deps.db.prepare("INSERT INTO oauth_tokens (token_hash, kind, client_id, principal_id, scopes, resource, family_id, expires_at, created_at) VALUES ('h1', 'access', 'cl_1', ?, 'memory:read', 'r', 'f1', unixepoch() + 3600, unixepoch())").run(app.id);
    expect(deps.db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE principal_id = ? AND revoked_at IS NULL').get(app.id)).toEqual({ n: 1 });
    insertRecord(deps.db, { kind: 'source', type: 'memory', title: 'Kept', source: 'mcp', bodyMd: 'Kept.', originKind: 'ai', originPrincipalId: app.id });
    expect(((await api('GET', '/api/access', undefined, token)).json.connections as { id: string }[]).map((c) => c.id)).toContain(app.id);
    // Summaries routed to it alone, then to it first (QC304-1): it leaves both routes; the one left empty is anyone's.
    deps.db.prepare("INSERT INTO work_routing (task, workers, fallback_minutes, updated_at) VALUES ('summarize', ?, 60, 'x'), ('digest', ?, 60, 'x')").run(JSON.stringify([app.id]), JSON.stringify([app.id, 'prn_other']));
    const out = await api('DELETE', `/api/connections/${app.id}`, undefined, token);
    expect(getRoute(deps.db, 'summarize').workers).toEqual([]);
    expect(getRoute(deps.db, 'digest').workers).toEqual(['prn_other']);
    expect(out.json).toEqual({ removed: true, saves_kept: 1 });
    expect(((await api('GET', '/api/access', undefined, token)).json.connections as { id: string }[]).map((c) => c.id)).not.toContain(app.id);
    expect(deps.db.prepare('SELECT COUNT(*) AS n FROM oauth_tokens WHERE principal_id = ? AND revoked_at IS NULL').get(app.id)).toEqual({ n: 0 });
    expect(deps.db.prepare("SELECT outcome FROM audit_log WHERE action = 'connection.remove' AND target = ?").get(app.id)).toEqual({ outcome: 'ok' });
    expect((await api('DELETE', `/api/connections/${app.id}`, undefined, token)).status).toBe(404);
    expect((await api('DELETE', '/api/connections/prn_missing', undefined, token)).status).toBe(404);
  });
  it('QC307-3: a graph gets its own topics, however many newer topics other projects have', async () => {
    const { api, login, deps } = await start();
    const token = await login();
    const rec = (title: string, project: string) => insertRecord(deps.db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}.`, originKind: 'owner', project });
    const [a1, a2] = [rec('A1', 'Alpha'), rec('A2', 'Alpha')];
    const [b1, b2] = [rec('B1', 'Beta'), rec('B2', 'Beta')];
    const node = deps.db.prepare("INSERT INTO nodes (id, title, kind, created_at, updated_at) VALUES (?, ?, 'topic', ?, ?)");
    const member = deps.db.prepare("INSERT INTO node_members (node_id, record_id, added_by, created_at) VALUES (?, ?, 'owner', 'x')");
    node.run('nod_alpha', 'Alpha topic', '2026-01-01T00:00:00.000Z', 'x');
    member.run('nod_alpha', a1);
    member.run('nod_alpha', a2);
    for (let i = 0; i < 205; i++) {
      node.run(`nod_b${i}`, `Beta ${i}`, `2026-02-01T00:00:${String(i % 60).padStart(2, '0')}.${String(i).padStart(3, '0')}Z`, 'x');
      member.run(`nod_b${i}`, b1);
      member.run(`nod_b${i}`, b2);
    }
    const alpha = (await api('GET', '/api/graph?project=Alpha', undefined, token)).json;
    expect(alpha.clusters.map((c: { id: string }) => c.id)).toEqual(['nod_alpha']);
    expect(alpha.clusters_total).toBe(1);
    const all = (await api('GET', '/api/graph', undefined, token)).json;
    expect(all.clusters).toHaveLength(200);
    expect(all.clusters_total).toBe(206);
  });
  it('renames a connection from Access: only the name changes, its saves keep their source', async () => {
    const { api, login, deps } = await start();
    const token = await login();
    const app = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT WORK' });
    createPrincipal(deps.db, { kind: 'assistant', name: 'Codex' });
    expect(sourceLabel(getPrincipal(deps.db, app.id)!)).toBe('chatgpt-work');
    const out = await api('PUT', `/api/connections/${app.id}/name`, { name: '  Work ChatGPT  ' }, token);
    expect(out.json).toEqual({ id: app.id, name: 'Work ChatGPT' });
    // Its saves are still filed under the source they always were.
    expect(sourceLabel(getPrincipal(deps.db, app.id)!)).toBe('chatgpt-work');
    expect(((await api('GET', '/api/access', undefined, token)).json.connections as { id: string; name: string }[]).find((c) => c.id === app.id)!.name).toBe('Work ChatGPT');
    expect((await api('PUT', `/api/connections/${app.id}/name`, { name: 'codex' }, token)).status).toBe(400);
    expect((await api('PUT', `/api/connections/${app.id}/name`, { name: '' }, token)).status).toBe(400);
    expect((await api('PUT', `/api/connections/${app.id}/name`, { name: 'ghp_' + 'a'.repeat(36) }, token)).status).toBe(400);
    expect((await api('PUT', '/api/connections/prn_missing/name', { name: 'X' }, token)).status).toBe(404);
    expect(deps.db.prepare("SELECT json_extract(detail, '$.to') AS t FROM audit_log WHERE action = 'connection.rename'").get()).toEqual({ t: 'Work ChatGPT' });
  });
  it('adds a sub-bot under a bot (not under a ChatGPT dot), listed under it and removed with it', async () => {
    const { api, login, deps } = await start();
    const token = await login();
    const wren = createPrincipal(deps.db, { kind: 'agent', name: 'Wren', team: 'outreach' });
    saveProfile(deps.db, wren.id, { platform: 'grok-bot', purpose: null, index_brief: null });
    const nova = createPrincipal(deps.db, { kind: 'agent', name: 'Nova' });
    saveProfile(deps.db, nova.id, { platform: 'chatgpt-dot', purpose: null, index_brief: null });
    expect((await api('POST', `/api/agents/${nova.id}/sub-bots`, { name: 'Otto' }, token)).status).toBe(400);
    const made = await api('POST', `/api/agents/${wren.id}/sub-bots`, { name: 'Karl', purpose: 'Drafts replies.' }, token);
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ name: 'Karl', parent_id: wren.id, team: 'outreach', profile: { platform: 'grok-bot', purpose: 'Drafts replies.' } });
    expect((await api('POST', `/api/agents/${wren.id}/sub-bots`, { name: 'karl' }, token)).status).toBe(409);
    expect((await api('POST', `/api/agents/${made.json.id}/connect`, {}, token)).status).toBe(400);
    const access = (await api('GET', '/api/access', undefined, token)).json.connections as { id: string; parent_id: string | null }[];
    expect(access.find((c) => c.id === made.json.id)?.parent_id).toBe(wren.id);
    expect((await api('DELETE', `/api/agents/${wren.id}`, undefined, token)).status).toBe(200);
    expect(((await api('GET', '/api/agents', undefined, token)).json.agents as { id: string }[]).map((a) => a.id)).not.toContain(made.json.id);
  });
  it('keeps saved graph views one at a time, refusing malformed ones and credentials in a name', async () => {
    const { api, login } = await start();
    const token = await login();
    expect((await api('GET', '/api/ui/graph-views')).status).toBe(401);
    expect((await api('GET', '/api/ui/graph-views', undefined, token)).json).toEqual({ views: [] });
    const view = {
      id: 'v-1',
      name: 'Launch, near',
      project: 'Launch',
      fixtures: 'exclude',
      rels: 0b111110,
      inferred: false,
      hops: 1,
      selected: 'rec_01k8z3abcdefghjkmnpqrstvwx',
      camera: { yaw: 0.2, pitch: 0.8, zoom: 2.5, tx: 10, ty: -4, tz: 0 },
    };
    expect((await api('POST', '/api/ui/graph-views', { view }, token)).status).toBe(201);
    // Another browser, which never loaded the first, saves its own: both are kept (QC298-1).
    const other = { ...view, id: 'v-2', name: 'Other tab' };
    expect((await api('POST', '/api/ui/graph-views', { view: other }, token)).json).toEqual({ views: [view, other] });
    expect((await api('GET', '/api/ui/graph-views', undefined, token)).json).toEqual({ views: [view, other] });
    expect((await api('POST', '/api/ui/graph-views', { view: { ...view, hops: 3 } }, token)).status).toBe(400);
    expect((await api('POST', '/api/ui/graph-views', { view: { ...view, selected: 'javascript:alert(1)' } }, token)).status).toBe(400);
    expect((await api('POST', '/api/ui/graph-views', { view: { ...view, id: 'v-3', name: 'sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789' } }, token)).status).toBe(400);
    // A credential in the project (QC307-2) is refused like one in the name.
    expect((await api('POST', '/api/ui/graph-views', { view: { ...view, id: 'v-3', project: 'ghp_' + 'a'.repeat(36) } }, token)).status).toBe(400);
    for (let i = 3; i <= 24; i++) expect((await api('POST', '/api/ui/graph-views', { view: { ...view, id: `v-${i}` } }, token)).status).toBe(201);
    expect((await api('POST', '/api/ui/graph-views', { view: { ...view, id: 'v-25' } }, token)).status).toBe(409);
    expect((await api('DELETE', '/api/ui/graph-views/v-1', undefined, token)).json.views).toHaveLength(23);
    expect(((await api('GET', '/api/ui/graph-views', undefined, token)).json.views as { id: string }[]).map((v) => v.id)).not.toContain('v-1');
  });
  it('signs in with password + TOTP, refuses replays and wrong codes, and signs out', async () => {
    const { api, code } = await start();
    expect((await api('POST', '/api/session', { password: 'wrong password!', code: code() })).status).toBe(401);
    const c = code();
    const ok = await api('POST', '/api/session', { password: PASSWORD, code: c });
    expect(ok.status).toBe(200);
    expect(ok.json.token).toMatch(/^tbs_/);
    expect((await api('POST', '/api/session', { password: PASSWORD, code: c })).status).toBe(401); // replay
    const token = ok.json.token as string;
    expect((await api('GET', '/api/session', undefined, token)).json).toMatchObject({ authenticated: true, username: 'tom' });
    expect((await api('GET', '/api/overview', undefined, token)).status).toBe(200);
    expect((await api('DELETE', '/api/session', undefined, token)).status).toBe(200);
    expect((await api('GET', '/api/overview', undefined, token)).status).toBe(401);
  });

  it('explains when no owner exists', async () => {
    const { api } = await start({ owner: false });
    const out = await api('POST', '/api/session', { password: 'x', code: '123456' });
    expect(out.status).toBe(401);
    expect(out.json.message).toMatch(/owner:create/);
  });

  it('accepts the tailnet name as Host and its https origin only when configured', async () => {
    const tailnet = 'tensorbank.tail1234.ts.net';
    const off = await start();
    expect(await rawGet(off.port, '/api/session', tailnet)).toBe(403);
    const offToken = await off.login();
    expect((await off.api('POST', '/api/records', { title: 't', body_md: 'b' }, offToken, { origin: `https://${tailnet}` })).status).toBe(403);
    server?.close();
    const on = await start({ tailnet });
    expect(await rawGet(on.port, '/api/session', tailnet)).toBe(200);
    expect(await rawGet(on.port, '/api/session', 'other.tail1234.ts.net')).toBe(403);
    const token = await on.login();
    expect((await on.api('POST', '/api/records', { title: 't', body_md: 'b' }, token, { origin: `https://${tailnet}` })).status).toBe(201);
    expect((await on.api('POST', '/api/records', { title: 't', body_md: 'b' }, token, { origin: `http://${tailnet}` })).status).toBe(403);
    const system = (await on.api('GET', '/api/system', undefined, token)).json;
    expect(system.admin_tailnet_url).toBe(`https://${tailnet}`);
    // No fixed PC folder is reported as where backups are copied (QC-a1-33): only what a copy reported, its time.
    expect(system.backups).not.toHaveProperty('pc_folder');
    expect(JSON.stringify(system)).not.toMatch(/[A-Z]:\\\\Users/);
  });

  it("limits sign-in per tailnet device, and trusts X-Forwarded-For only from tailscale serve's path", async () => {
    const tailnet = 'tensorbank.tail1234.ts.net';
    const { port } = await start({ tailnet });
    const post = (host: string, fwd?: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/session', method: 'POST', headers: { host, 'content-type': 'application/json', ...(fwd ? { 'x-forwarded-for': fwd } : {}) } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end('{}');
      });
    for (let i = 0; i < 10; i++) expect(await post(tailnet, '100.100.1.1')).toBe(400);
    expect(await post(tailnet, '100.100.1.1')).toBe(429);
    expect(await post(tailnet, '203.0.113.9, 100.100.1.2')).toBe(400); // another device: its own bucket
    // IPv6 tailnet devices in one /56 still get a bucket each.
    for (let i = 0; i < 10; i++) expect(await post(tailnet, 'fd7a:115c:a1e0::1')).toBe(400);
    expect(await post(tailnet, 'fd7a:115c:a1e0::1')).toBe(429);
    expect(await post(tailnet, 'fd7a:115c:a1e0::2')).toBe(400);
    // Not a Tailscale address, or not the tailnet Host: the loopback peer's bucket (shared, not the header's).
    for (let i = 0; i < 10; i++) expect(await post(tailnet, '198.51.100.23')).toBe(400);
    expect(await post(`127.0.0.1:${port}`, '100.100.1.3')).toBe(429);
  });

  it('rejects foreign Host headers, foreign origins and non-JSON writes', async () => {
    const { api, port, login } = await start();
    expect(await rawGet(port, '/api/session', 'bank.example.com')).toBe(403);
    expect(await rawGet(port, '/api/session', `evil.example:${port}`)).toBe(403);
    expect(await rawGet(port, '/api/session', `localhost:${port}`)).toBe(200);
    const token = await login();
    const foreign = await api('POST', '/api/records', { title: 't', body_md: 'b' }, token, { origin: 'https://evil.example' });
    expect(foreign.status).toBe(403);
    const form = await fetch(`http://127.0.0.1:${port}/api/records`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'title=t&body_md=b',
    });
    expect(form.status).toBe(415);
  });

  it('creates, searches, edits, reviews and archives records', async () => {
    const { api, login, deps } = await start();
    seedFixtures(deps.db);
    const token = await login();

    const created = await api('POST', '/api/records', { title: 'Router decision', body_md: '# Decision\nUse the **private** network.', project: 'infra', tags: ['Networking'] }, token);
    expect(created.status).toBe(201);
    const id = created.json.record.id as string;
    expect(created.json.record).toMatchObject({ source: 'manual', origin_kind: 'owner', review_state: 'confirmed' });
    expect(created.json.tags).toEqual([{ tag: 'networking', origin: 'owner' }]);

    const found = await api('GET', '/api/records?q=privat&prefix=1', undefined, token);
    expect(found.json.items.map((i: { id: string }) => i.id)).toContain(id);

    const edited = await api('PATCH', `/api/records/${id}`, { body_md: 'Use the private network only.', note: 'tightened' }, token);
    expect(edited.json.record).toMatchObject({ revision_count: 2, owner_override: 1 });
    expect(edited.json.revisions[0]).toMatchObject({ seq: 2, origin_kind: 'owner', current: true, note: 'tightened' });
    const rev1 = edited.json.revisions[1].id as string;
    expect((await api('GET', `/api/records/${id}/revisions/${rev1}`, undefined, token)).json.body_md).toMatch(/\*\*private\*\*/);

    expect((await api('POST', `/api/records/${id}/review`, { state: 'disputed' }, token)).json.record.review_state).toBe('disputed');
    expect((await api('POST', `/api/records/${id}/review`, { state: 'bogus' }, token)).status).toBe(400);
    expect((await api('POST', `/api/records/${id}/lifecycle`, { state: 'archived' }, token)).json.record.lifecycle_state).toBe('archived');
    expect((await api('GET', '/api/records?project=infra', undefined, token)).json.total).toBe(0);
    expect((await api('GET', '/api/records?project=infra&lifecycle=archived', undefined, token)).json.total).toBe(1);
    expect((await api('GET', '/api/records/rec_missing', undefined, token)).status).toBe(404);
    expect((await api('GET', `/api/records/${id}/original`, undefined, token)).status).toBe(404);

    const overview = await api('GET', '/api/overview', undefined, token);
    expect(overview.json.records.fixtures).toBe(6);
    expect(overview.json.work.pending).toBe(2);
    expect(overview.json.attention.map((a: { title: string }) => a.title)).toContain('Test fixtures are loaded');

    const audit = await api('GET', '/api/audit', undefined, token);
    const actions = audit.json.events.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['admin.login', 'record.create', 'record.edit', 'record.review', 'record.lifecycle']));
    expect(JSON.stringify(audit.json)).not.toContain(PASSWORD);
  });

  it('serves the GUI with a strict CSP, or explains that it is not built', async () => {
    const missing = await start({ webDir: path.join(os.tmpdir(), 'tb-no-such-dir') });
    const res = await missing.api('GET', '/library');
    expect(res.status).toBe(503);
    server!.close();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-web-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>TB</title>');
    const built = await start({ webDir: dir });
    const page = await built.api('GET', '/records/rec_x');
    expect(page.status).toBe(200);
    expect(page.text).toContain('<title>TB</title>');
    expect(page.headers.get('content-security-policy')).toMatch(/script-src 'self'/);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    // A missing asset is a plain 404, and nothing about the request path is logged.
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((s: unknown) => void logged.push(String(s)));
    try {
      const asset = await built.api('GET', `/assets/sk-proj-${'Kl12'.repeat(8)}.js`);
      expect(asset.status).toBe(404);
      expect(asset.text).not.toContain('Kl12');
    } finally {
      spy.mockRestore();
    }
    expect(logged.join('\n')).not.toContain('Kl12');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('Ask, Agents and Graph API', () => {
  it('Ask finds evidence, queues it for ChatGPT, and shows the answer once submitted', async () => {
    const { deps, api, login } = await start();
    seedFixtures(deps.db);
    const token = await login();
    const none = await api('POST', '/api/ask', { question: 'zeppelin quasar' }, token);
    expect(none.json).toMatchObject({ queued: false, evidence: [] });
    // Login metadata never keeps a credential from the User-Agent, even percent-encoded.
    createSession(deps.db, { userAgent: `tool sk%2Dproj%2D${'Ij90'.repeat(8)}` });
    expect(JSON.stringify(deps.db.prepare('SELECT user_agent FROM admin_sessions').all())).not.toContain('Ij90');

    const asked = await api('POST', '/api/ask', { question: 'Why did the Lantern launch slip?' }, token);
    expect(asked.status).toBe(201);
    expect(asked.json.evidence.length).toBeGreaterThan(0);
    const id = asked.json.ask.id as string;
    expect(asked.json.ask).toMatchObject({ status: 'pending', question: 'Why did the Lantern launch slip?', fixture: true });
    expect(asked.json.ask.chatgpt_prompt).toContain('Why did the Lantern launch slip?');
    // The copied prompt completes this queued item rather than answering in chat only.
    expect(asked.json.ask.chatgpt_prompt).toContain(`work_id "${id}"`);
    expect(asked.json.ask.chatgpt_prompt).toContain('tensorbank_submit_result');

    const pb = loadPlaybook(deps.config.playbooksDir, 'answer');
    const other = (await api('POST', '/api/ask', { question: 'What did the Lantern design review decide?' }, token)).json.ask.id as string;
    expect(nextWork(deps.db, pb, 3, { workId: other }).items.map((i) => i.work_id)).toEqual([other]);
    deps.db.prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(other);
    const batch = nextWork(deps.db, pb, 3);
    expect(batch.items[0]).toMatchObject({ work_id: id, params: { question: 'Why did the Lantern launch slip?' } });
    expect(batch.items[0]!.records[0]).toHaveProperty('review_state');
    const chatgpt = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
    const ev = batch.items[0]!.records[0]!.record_id;
    const sub = submitResult(deps.db, pb, chatgpt, { work_id: id, playbook_version: pb.version, model: 'GPT-6.1 Sol', title: 'Why Lantern slipped', summary_md: `## Answer\nDNS propagation. [${ev}]` });
    expect(sub).toMatchObject({ status: 'accepted' });
    expect(sub).not.toHaveProperty('note');

    const done = await api('GET', `/api/ask/${id}`, undefined, token);
    expect(done.json).toMatchObject({ status: 'done', answer: { title: 'Why Lantern slipped', model_reported: 'GPT-6.1 Sol' } });
    expect((await api('GET', '/api/ask', undefined, token)).json.asks).toHaveLength(2);
    expect((await api('DELETE', `/api/ask/${id}`, undefined, token)).status).toBe(409);
  });

  it('lets only one of two simultaneous sign-ins use the same authenticator code', async () => {
    const { api, code } = await start();
    const c = code();
    const both = await Promise.all([api('POST', '/api/session', { password: PASSWORD, code: c }), api('POST', '/api/session', { password: PASSWORD, code: c })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it('refuses an owner edit based on an outdated revision', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const created = await api('POST', '/api/records', { title: 'Note', body_md: 'v1' }, token);
    const id = created.json.record.id as string;
    const rev1 = created.json.record.current_revision_id as string;
    expect((await api('PATCH', `/api/records/${id}`, { body_md: 'v2', expected_revision_id: rev1 }, token)).status).toBe(200);
    const stale = await api('PATCH', `/api/records/${id}`, { body_md: 'v3 from an old tab', expected_revision_id: rev1 }, token);
    expect(stale.status).toBe(409);
    expect(getRecord(deps.db, id)!.body_md).toBe('v2');
  });

  it('never queues Gmail as Ask evidence, and cancels work whose inputs became unreadable', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    ingestSourceItem(deps.db, { source: 'gmail', sourceRef: 'm1', type: 'email', title: 'Zeppelin invoice', bodyMd: 'zeppelin invoice from the hangar' });
    expect((await api('POST', '/api/ask', { question: 'zeppelin invoice' }, token)).json).toMatchObject({ queued: false });

    const doc = ingestSourceItem(deps.db, { source: 'files', sourceRef: 'f1', type: 'note', title: 'Hangar notes', bodyMd: 'The hangar is in Ohio.' }).recordId;
    const asked = await api('POST', '/api/ask', { question: 'Where is the hangar?' }, token);
    expect(asked.json.evidence.map((e: { source: string }) => e.source)).toEqual(['files']);
    deps.db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(doc);
    const pb = loadPlaybook(deps.config.playbooksDir, 'answer');
    expect(nextWork(deps.db, pb, 3).items).toEqual([]);
    expect((deps.db.prepare('SELECT status FROM work_items WHERE id = ?').get(asked.json.ask.id) as { status: string }).status).toBe('cancelled');
  });

  it('marks a result stale when its inputs changed after queuing, and staleness flows down chains', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const src = ingestSourceItem(db, { source: 'files', sourceRef: 's', type: 'note', title: 'Source', bodyMd: 'Original fact.' }).recordId;
    const pb = loadPlaybook(PLAYBOOKS, 'summarize');
    const w1 = createWorkItem(db, 'summarize', [src]);
    ingestSourceItem(db, { source: 'files', sourceRef: 's', type: 'note', title: 'Source', bodyMd: 'Changed fact.' });
    // Written from the text as it was: refused (not stored stale); fetched again, it is given the new text.
    const s0 = { work_id: w1, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Summary', summary_md: `- Fact. [${src}]` };
    expect(submitResult(db, pb, chatgpt, s0).status).toBe('rejected');
    const fetched = nextWork(db, pb, 1, { workId: w1 }).items[0]!; // followed to the item that replaced it
    expect(fetched.records[0]!.body).toBe('Changed fact.');
    const s1 = submitResult(db, pb, chatgpt, { ...s0, work_id: fetched.work_id }) as { record_id: string };
    expect(getRecord(db, s1.record_id)!.stale).toBe(0);

    // A fresh summary, then an answer built on it: changing the source makes both stale.
    const w2 = createWorkItem(db, 'summarize', [src]);
    const s2 = submitResult(db, pb, chatgpt, { work_id: w2, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Summary 2', summary_md: `- Fact. [${src}]` }) as { record_id: string };
    const ans = createWorkItem(db, 'answer', [s2.record_id], false, { question: 'q?' });
    const apb = loadPlaybook(PLAYBOOKS, 'answer');
    const a = submitResult(db, apb, chatgpt, { work_id: ans, playbook_version: apb.version, model: 'gpt-6.1-sol', title: 'q?', summary_md: `## Answer\nFact. [${s2.record_id}]` }) as { record_id: string };
    expect([getRecord(db, s2.record_id)!.stale, getRecord(db, a.record_id)!.stale]).toEqual([0, 0]);
    ingestSourceItem(db, { source: 'files', sourceRef: 's', type: 'note', title: 'Source', bodyMd: 'Changed again.' });
    expect([getRecord(db, s2.record_id)!.stale, getRecord(db, a.record_id)!.stale]).toEqual([1, 1]);
  });

  it('refuses credentials in a submitted result, and a title change makes results stale', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const src = ingestSourceItem(db, { source: 'files', sourceRef: 's', type: 'note', title: 'Launch Monday', bodyMd: 'Plan.' }).recordId;
    const pb = loadPlaybook(PLAYBOOKS, 'summarize');
    const w = createWorkItem(db, 'summarize', [src]);
    const key = `sk-proj-${'Qq7'.repeat(10)}`;
    const bad = submitResult(db, pb, chatgpt, { work_id: w, playbook_version: pb.version, model: key, title: 'S', summary_md: `- x [${src}]` });
    expect(bad.status).toBe('rejected');
    expect(JSON.stringify(bad) + JSON.stringify(db.prepare('SELECT * FROM audit_log').all())).not.toContain(key);
    const ok = submitResult(db, pb, chatgpt, { work_id: w, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'S', summary_md: `- x [${src}]` }) as { record_id: string };
    expect(getRecord(db, ok.record_id)!.stale).toBe(0);
    ingestSourceItem(db, { source: 'files', sourceRef: 's', type: 'note', title: 'Launch Tuesday', bodyMd: 'Plan.' });
    expect(getRecord(db, ok.record_id)!.stale).toBe(1);
  });

  it('refuses a stale edit even when only metadata changed in between', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const created = (await api('POST', '/api/records', { title: 'Note', body_md: 'v1' }, token)).json.record;
    const loaded = { expected_revision_id: created.current_revision_id, expected_updated_at: created.updated_at };
    await new Promise((r) => setTimeout(r, 5));
    expect((await api('PATCH', `/api/records/${created.id}`, { project: 'Alpha', ...loaded }, token)).status).toBe(200);
    expect((await api('PATCH', `/api/records/${created.id}`, { project: 'Beta', ...loaded }, token)).status).toBe(409);
    expect(getRecord(deps.db, created.id)!.project).toBe('Alpha');
  });

  it('creates nothing when a topic synthesis is impossible', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const ids = [1, 2].map((i) => ingestSourceItem(deps.db, { source: 'gmail', sourceRef: `m${i}`, type: 'email', title: `Mail ${i}`, bodyMd: 'x' }).recordId);
    expect((await api('POST', '/api/graph/clusters', { title: 'Mail', record_ids: ids, synthesize: true }, token)).status).toBe(400);
    expect((deps.db.prepare('SELECT COUNT(*) AS n FROM nodes').get() as { n: number }).n).toBe(0);
  });

  it('flags results from a model other than the playbook recommends', () => {
    expect(modelMatches({ models: ['gpt-6.1-sol'] }, 'GPT-6.1 Sol (high)')).toBe(true);
    expect(modelMatches({ models: ['gpt-6.1-sol'] }, 'gpt-5')).toBe(false);
    expect(modelMatches({ models: [] }, 'anything')).toBe(true);
  });

  it('creates bots, edits and previews their policy', async () => {
    const { api, login } = await start();
    const token = await login();
    const bot = await api('POST', '/api/agents', { name: 'Scout', team: 'research' }, token);
    expect(bot.status).toBe(201);
    expect(bot.json).toMatchObject({ name: 'Scout', team: 'research', custom_policy: false, preview: { readable: 0 } });
    expect((await api('POST', '/api/agents', { name: 'scout' }, token)).status).toBe(409);
    const policy = { read: { team: true, allow: [{ field: 'project', value: 'Public' }], deny: [] }, write: { project: 'Research inbox', perHour: 30 } };
    const preview = await api('POST', `/api/agents/${bot.json.id}/preview`, { policy }, token);
    expect(preview.json).toMatchObject({ readable: 0 });
    const saved = await api('PUT', `/api/agents/${bot.json.id}/policy`, { team: 'research', policy }, token);
    expect(saved.json).toMatchObject({ custom_policy: true, policy });
    expect((await api('PUT', `/api/agents/${bot.json.id}/policy`, { policy: { ...policy, write: { project: '', perHour: 1 } } }, token)).status).toBe(400);
    expect((await api('GET', '/api/agents', undefined, token)).json).toMatchObject({ teams: ['research'], agents: [{ name: 'Scout' }] });
  });

  it('serves graph nodes and edges, saves positions, and turns a selection into a topic', async () => {
    const { deps, api, login } = await start();
    seedFixtures(deps.db);
    const token = await login();
    const g = await api('GET', '/api/graph', undefined, token);
    expect(g.json.nodes).toHaveLength(6);
    expect(g.json.nodes[0]).toHaveProperty('created');
    const [a, b] = g.json.nodes as { id: string }[];
    addEdge(deps.db, a!.id, b!.id, 'cites', { origin: 'source' });
    expect((await api('GET', '/api/graph', undefined, token)).json.edges).toEqual([{ s: a!.id, t: b!.id, rel: 'cites', w: 1, o: 'source' }]);

    expect((await api('PUT', '/api/graph/positions', { positions: [{ id: a!.id, x: 1.5, y: -2, pinned: true }, { id: 'rec_gone', x: 0, y: 0 }] }, token)).json.saved).toBe(1);
    const node = (await api('GET', '/api/graph', undefined, token)).json.nodes.find((n: { id: string }) => n.id === a!.id);
    expect(node).toMatchObject({ x: 1.5, y: -2, fixed: 1 });

    const topic = await api('POST', '/api/graph/clusters', { title: 'Launch topic', record_ids: [a!.id, b!.id], synthesize: true }, token);
    expect(topic.status).toBe(201);
    const pb = loadPlaybook(deps.config.playbooksDir, 'summarize');
    const item = nextWork(deps.db, pb, 10).items.find((i) => i.work_id === topic.json.work_id)!;
    expect(item.params).toMatchObject({ node_id: topic.json.id });
    const chatgpt = createPrincipal(deps.db, { kind: 'chatgpt', name: 'ChatGPT' });
    const sub = submitResult(deps.db, pb, chatgpt, { work_id: item.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Topic', summary_md: `- Point. [${a!.id}]` });
    expect(sub.status).toBe('accepted');
    const clusters = (await api('GET', '/api/graph', undefined, token)).json.clusters;
    expect(clusters[0]).toMatchObject({ title: 'Launch topic', synthesis_record_id: (sub as { record_id: string }).record_id });
    expect(clusters[0].members.sort()).toEqual([a!.id, b!.id].sort());
  });
});

describe('QC187 project hub', () => {
  it("leaves out people that only a rejected reading named", async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const db = deps.db;
    const src = ingestSourceItem(db, { source: 'manual', sourceRef: 'hub1', type: 'note', title: 'Kickoff', bodyMd: 'Ana Ruiz joined.', project: 'Orbit' }).recordId;
    ingestSourceItem(db, { source: 'manual', sourceRef: 'hub2', type: 'note', title: 'Plan', bodyMd: 'Plan.', project: 'Orbit' });
    const reading = ingestSourceItem(db, { source: 'manual', sourceRef: 'hub3', type: 'note', title: 'Reading', bodyMd: 'x' }).recordId;
    afterPeople(db, src, reading, [{ kind: 'person', name: 'Ana Ruiz', quote: 'Ana Ruiz' }]);
    expect((await api('GET', '/api/projects/hub?name=Orbit', undefined, token)).json.people).toHaveLength(1);
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(reading);
    expect((await api('GET', '/api/projects/hub?name=Orbit', undefined, token)).json.people).toHaveLength(0);
  });

  it('QC341-3: a rejected brief is no longer shown as where the project stands', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const db = deps.db;
    ingestSourceItem(db, { source: 'manual', sourceRef: 'hub4', type: 'note', title: 'Kickoff', bodyMd: 'Started.', project: 'Orbit' });
    const brief = ingestSourceItem(db, { source: 'manual', sourceRef: 'hub5', type: 'brief', title: 'Orbit: where it stands', bodyMd: 'All on track.', project: 'Orbit' }).recordId;
    db.prepare("INSERT INTO briefs (project_folded, project, brief_record_id, basis, updated_at) VALUES (tb_fold('Orbit'), 'Orbit', ?, '[]', ?)").run(brief, new Date().toISOString());
    expect((await api('GET', '/api/projects/hub?name=Orbit', undefined, token)).json.brief).toMatchObject({ id: brief });
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(brief);
    expect((await api('GET', '/api/projects/hub?name=Orbit', undefined, token)).json.brief ?? null).toBeNull();
  });
});

describe('QC217 validation errors and held items', () => {
  it("a validation error never says back a map key the caller sent (a credential, say)", async () => {
    const { api, login } = await start();
    const token = await login();
    const key = `sk-proj-${'Zz9'.repeat(12)}`;
    const r = await api('POST', '/api/records/bulk', { ids: [`rec_${'0'.repeat(26)}`], action: 'archive', revisions: { [key]: 0 } }, token);
    expect(r.status).toBe(400);
    expect(r.text).not.toContain(key);
  });

  it('the owner releases a held note after review; a stale view is refused', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    deps.db.prepare("INSERT INTO entities (id, kind, name, note, note_held, owner_set, created_at, updated_at) VALUES ('ent_h', 'person', 'Ana', 'Excerpt.', 1, 1, 'x', '2026-01-01T00:00:00.000Z')").run();
    const view = (await api('GET', '/api/people/ent_h', undefined, token)).json;
    expect(view.note_held).toBe(1);
    expect((await api('POST', '/api/people/ent_h/release-note', { expected_updated_at: 'stale' }, token)).status).toBe(409);
    expect((await api('POST', '/api/people/ent_h/release-note', { expected_updated_at: view.updated_at }, token)).status).toBe(200);
    expect(deps.db.prepare("SELECT note_held FROM entities WHERE id = 'ent_h'").get()).toEqual({ note_held: 0 });
  });
});

describe('QC218 people editor versions', () => {
  it("a draft opened before a merge can't overwrite the merged note", async () => {
    const { deps, api, login } = await start();
    const token = await login();
    deps.db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'person', 'Ana', 'From A.', 1, 'x', '2026-01-01T00:00:00.000Z'), ('ent_bbbbbbbbbbbbbbbbbbbbbbbbbb', 'person', 'Ana R', 'From B.', 1, 'x', '2026-01-01T00:00:00.000Z')").run();
    const opened = (await api('GET', '/api/people/ent_bbbbbbbbbbbbbbbbbbbbbbbbbb', undefined, token)).json.updated_at;
    expect((await api('POST', '/api/people/ent_aaaaaaaaaaaaaaaaaaaaaaaaaa/merge', { into: 'ent_bbbbbbbbbbbbbbbbbbbbbbbbbb' }, token)).status).toBe(200);
    const stale = await api('PATCH', '/api/people/ent_bbbbbbbbbbbbbbbbbbbbbbbbbb', { expected_updated_at: opened, name: 'Ana Ruiz', note: 'From B.' }, token);
    expect(stale.status).toBe(409);
    expect((deps.db.prepare("SELECT note FROM entities WHERE id = 'ent_bbbbbbbbbbbbbbbbbbbbbbbbbb'").get() as { note: string }).note).toContain('From A.');
  });
});

describe('QC219 commitments versions and validation keys', () => {
  it('an action on a commitment shown before a reread refreshed it is refused', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const src = deps.db.prepare("INSERT INTO records (id, kind, type, title, source, body_md, body_sha256, origin_kind, review_state, lifecycle_state, created_at, updated_at) VALUES ('rec_" + '1'.repeat(26) + "', 'source', 'note', 'Call', 'manual', 'x', 'x', 'owner', 'confirmed', 'active', 'x', 'x')").run();
    expect(src.changes).toBe(1);
    deps.db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_v', 'commitment', 'Send it', 'Send it', ?, 'open', 0, 'f', 'x', '2026-01-01T00:00:00.000Z')").run('rec_' + '1'.repeat(26));
    const shown = '2026-01-01T00:00:00.000Z';
    deps.db.prepare("UPDATE commitments SET due_date = '2026-11-02', updated_at = '2026-01-02T00:00:00.000Z' WHERE id = 'cmt_v'").run(); // a reread
    expect((await api('PATCH', '/api/commitments/cmt_v', { status: 'done', expected_updated_at: shown }, token)).status).toBe(409);
    expect(deps.db.prepare("SELECT status FROM commitments WHERE id = 'cmt_v'").get()).toEqual({ status: 'open' });
    expect((await api('PATCH', '/api/commitments/cmt_v', { status: 'done', expected_updated_at: '2026-01-02T00:00:00.000Z' }, token)).status).toBe(200);
  });

  it("an unlabelled lowercase map key isn't said back either", async () => {
    const { api, login } = await start();
    const token = await login();
    const r = await api('POST', '/api/records/bulk', { ids: [`rec_${'0'.repeat(26)}`], action: 'archive', revisions: { correcthorsebatterystaple: 0 } }, token);
    expect(r.status).toBe(400);
    expect(r.text).not.toContain('correcthorsebatterystaple');
  });
});

describe('QC220 OpenRouter task keys', () => {
  it("a task the server doesn't have is refused without saying the key back", async () => {
    const { api, login } = await start();
    const token = await login();
    const r = await api('PUT', '/api/openrouter', { task_models: { correcthorsebatterystaple: 'openai/gpt-4o' } }, token);
    expect(r.status).toBe(400);
    expect(r.text).not.toContain('correcthorsebatterystaple');
  });
});

describe('QC228 records being deleted', () => {
  it('are gone from the admin record routes and from Ask as soon as deletion is asked for', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const src = ingestSourceItem(deps.db, { source: 'manual-test', sourceRef: 'n1', type: 'note', title: 'Going', bodyMd: 'Soon deleted.' }).recordId;
    const answer = ingestSourceItem(deps.db, { source: 'manual-test', sourceRef: 'n2', type: 'answer', title: 'Answer', bodyMd: 'The answer, soon deleted.' }).recordId;
    deps.db
      .prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, result_record_id, created_at, updated_at) VALUES ('wrk_ask228', 'answer', 'done', ?, 0, ?, ?, 'x', 'x')")
      .run(JSON.stringify([src]), JSON.stringify({ question: 'What goes?' }), answer);
    expect((await api('GET', `/api/records/${src}`, undefined, token)).status).toBe(200);
    requestDeletion(deps.db, [src, answer]); // not purged yet (a purge may also fail and be retried)
    for (const p of [`/api/records/${src}`, `/api/records/${src}/original`, `/api/records/${answer}`]) expect((await api('GET', p, undefined, token)).status, p).toBe(404);
    const ask = await api('GET', '/api/ask/wrk_ask228', undefined, token);
    expect(ask.status).toBe(200);
    expect(ask.text).not.toContain('soon deleted');
    expect(ask.text).not.toContain('Going');
  });

  it('QC229-2: nor in search, nor as a surviving record’s link', async () => {
    const { deps, api, login } = await start();
    const token = await login();
    const src = ingestSourceItem(deps.db, { source: 'manual-test', sourceRef: 'g1', type: 'note', title: 'Goingaway', bodyMd: 'Zebracrossing soon deleted.' }).recordId;
    const kept = ingestSourceItem(deps.db, { source: 'manual-test', sourceRef: 'g2', type: 'note', title: 'Kept', bodyMd: 'Stays.' }).recordId;
    addEdge(deps.db, kept, src, 'cites', { origin: 'system' });
    expect((await api('GET', '/api/records?q=Zebracrossing&lifecycle=all', undefined, token)).text).toContain('Goingaway');
    requestDeletion(deps.db, [src]);
    expect((await api('GET', '/api/records?lifecycle=deletion_pending', undefined, token)).status).toBe(400);
    for (const p of ['/api/records?q=Zebracrossing&lifecycle=all', '/api/records?q=Zebracrossing', '/api/records?lifecycle=all&limit=200', `/api/records/${kept}`]) {
      const r = await api('GET', p, undefined, token);
      expect(r.status, p).toBe(200);
      expect(r.text, p).not.toContain('Goingaway');
    }
    expect(deps.db.prepare('SELECT COUNT(*) AS n FROM search_docs WHERE record_id = ?').get(src)).toEqual({ n: 0 });
  });
});
