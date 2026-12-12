import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { backupsDir, createBackup, verifyBackup } from '../src/backup/backups.js';
import { bankKeys } from '../src/bank/tokens.js';
import { freePort, harness, type Harness } from './helpers.js';

// B2: the Square with its Bank. The Bank here is the real fork (bank/apps/server/src), in this process, in Square mode
// with the same key as the Square; its modules are loaded by path so the Square's typecheck doesn't compile the Bank's
// code under the Square's settings.

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));

interface Bank {
  db: { prepare: (sql: string) => { get: (...a: unknown[]) => any; all: (...a: unknown[]) => any[]; run: (...a: unknown[]) => unknown } };
  adminUrl: string;
  mcpUrl: string;
  mode: any;
  close: () => Promise<void>;
}

async function startBank(key: Buffer): Promise<Bank> {
  // One at a time, in the order the Bank's main.ts loads them: its modules import each other in cycles, and loaded all at
  // once (Promise.all) their evaluation order depended on timing (admin/agents.ts once ran before botindex.ts had
  // defined INDEX_LIMITS, under a busy full run).
  const { loadConfig } = await bankModule('config.ts');
  const { openDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  mode.setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
  const config = loadConfig({
    TB_PUBLIC_URL: `http://127.0.0.1:${pub}`,
    TB_PUBLIC_PORT: String(pub),
    TB_ADMIN_PORT: String(admin),
    TB_DATA_DIR: dir,
    TB_VECTORS: 'off',
    TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks'),
  });
  config.dbFile = ':memory:';
  const db = openDb(config.dbFile);
  const deps = { config, db, oauth: new OAuthService(db, config) };
  const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  return {
    db,
    adminUrl: `http://127.0.0.1:${admin}/`,
    mcpUrl: `http://127.0.0.1:${pub}/mcp`,
    mode,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let key: Buffer;
let bank: Bank;
let h: Harness;

beforeEach(async () => {
  key = randomBytes(32);
  bank = await startBank(key);
  h = await harness({
    env: { TS_BANK_ADMIN_URL: bank.adminUrl, TS_BANK_MCP_URL: bank.mcpUrl },
    beforeOpen: (dir) => {
      fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
    },
  });
});

afterEach(async () => {
  await h.close();
  await bank.close();
});

const bankPrincipal = (id: string) => bank.db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as { id: string; name: string; status: string; kind: string; removed_at: string | null } | undefined;

describe('B2: the Square and its Bank', () => {
  it('the two derive the same tokens from the shared key', () => {
    const sq = bankKeys(key);
    const b = bank.mode.squareModeFromKey(key);
    expect(sq.ownerToken).toBe(b.ownerToken);
    expect(sq.ownerToken).toMatch(/^tssvc_/);
  });

  it("projects the Square's agents into the Bank: added, disabled, removed", async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect(bankPrincipal(a.id)).toMatchObject({ id: a.id, name: 'Fable', kind: 'agent', status: 'active' });
    await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' });
    await h.worker.bank();
    expect(bankPrincipal(a.id)!.status).toBe('disabled');
    await h.api('DELETE', `/api/v1/agents/${a.id}`);
    await h.worker.bank();
    expect(bankPrincipal(a.id)!.removed_at).not.toBeNull();
    // A removed agent is never revived, even if a stale list names it again.
    const r = await fetch(`${bank.adminUrl}api/square/principals`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${bankKeys(key).ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 0, principals: [{ id: a.id, name: 'Fable', status: 'active' }] }),
    });
    expect(r.status).toBe(409);
    expect(bankPrincipal(a.id)!.status).toBe('disabled');
  });

  it("gives an agent its Bank tools on its one Square connection, as itself, under its memory policy", async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['square_inbox', 'search', 'fetch', 'tensorbank_save_memory']));
    // Bots never get the owner's AI work tools.
    expect(names).not.toContain('tensorbank_next_work');
    const saved = (await c.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Quarterly plan', content_md: 'The Q4 plan is to ship the Square beta in December.' } })) as { isError?: boolean };
    expect(saved.isError).toBeFalsy();
    const rec = bank.db.prepare("SELECT origin_principal_id FROM records WHERE title = 'Quarterly plan'").get() as { origin_principal_id: string };
    expect(rec.origin_principal_id).toBe(a.id);
    const found = (await c.callTool({ name: 'search', arguments: { query: 'Q4 plan' } })) as { content: { text?: string }[] };
    expect(JSON.stringify(found.content)).toContain('Quarterly plan');
  });

  it('QC65-2: a Square whose Bank key is a credential (none in its secrets) still backs up, with that key', async () => {
    const creds = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-creds-'));
    const keyFile = path.join(h.sq.config.secretsDir, 'bank.key');
    const keyText = fs.readFileSync(keyFile, 'utf8');
    fs.writeFileSync(path.join(creds, 'bank-key'), keyText);
    fs.rmSync(keyFile);
    const before = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = creds;
    try {
      const b = createBackup(h.sq, 'test');
      expect(fs.readFileSync(path.join(backupsDir(h.sq), b.id, 'secrets', 'bank.key'), 'utf8')).toBe(keyText);
      expect((await verifyBackup(h.sq, b.id)).ok).toBe(true);
    } finally {
      if (before === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = before;
      fs.writeFileSync(keyFile, keyText);
    }
  });

  it('QC63-4: an explicit deny of saving to TensorBank holds for the Bank’s own save tool', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const rules = (await h.api('GET', `/api/v1/agents/${a.id}/access`)).body.rules as unknown[];
    const set = await h.api('PATCH', `/api/v1/agents/${a.id}`, { rules_rev: await h.rulesRev(a.id), rules: [...rules, { effect: 'deny', action: 'tag:bank', target: '*' }] });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const c = await h.mcp(a.key);
    const saved = (await c.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Denied note', content_md: 'This must not be saved.' } })) as { isError?: boolean };
    expect(saved.isError).toBe(true);
    expect(bank.db.prepare("SELECT 1 FROM records WHERE title = 'Denied note'").get()).toBeUndefined();
  });

  it('QC63-5: a name of long characters is projected (fitted), and never blocks the roster', async () => {
    const long = '𠀀'.repeat(31);
    const a = await h.addAgent({ name: long, vendor: 'anthropic', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'Plain', vendor: 'openai', reachability: ['pull'] });
    await h.worker.bank();
    expect(bankPrincipal(a.id)).toBeDefined();
    expect(bankPrincipal(b.id)).toBeDefined();
  });

  it('QC59-5: an agent whose name gives no slug (or is TensorSquare) still reads what it saved', async () => {
    for (const name of ['助手', 'TensorSquare']) {
      const a = await h.addAgent({ name, vendor: 'anthropic', reachability: ['pull'] });
      await h.worker.bank();
      expect(bankPrincipal(a.id)!).toBeDefined();
      const label = (bank.db.prepare('SELECT source_label FROM principals WHERE id = ?').get(a.id) as { source_label: string }).source_label;
      expect(label).not.toBe('tensorsquare');
      const c = await h.mcp(a.key);
      const title = `Plan of ${name}`;
      const saved = (await c.callTool({ name: 'tensorbank_save_memory', arguments: { title, content_md: `What ${name} decided: ship in December.` } })) as { isError?: boolean };
      expect(saved.isError).toBeFalsy();
      const found = (await c.callTool({ name: 'search', arguments: { query: 'ship December' } })) as { content: { text?: string }[] };
      expect(JSON.stringify(found.content)).toContain(title);
    }
  });

  it("another agent doesn't see what the first saved (the Bank's default policy)", async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const ca = await h.mcp(a.key);
    await ca.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Fable private note', content_md: 'Only for Fable: the launch codename is Bluebird.' } });
    const cb = await h.mcp(b.key);
    const found = (await cb.callTool({ name: 'search', arguments: { query: 'Bluebird' } })) as { content: { text?: string }[] };
    expect(JSON.stringify(found.content)).not.toContain('Fable private note');
  });

  it('stops Bank calls while the Square is paused', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    await h.api('POST', '/api/v1/pause', { paused: true });
    const r = (await c.callTool({ name: 'search', arguments: { query: 'anything' } })) as { isError?: boolean; structuredContent?: { error?: string } };
    expect(r.isError).toBe(true);
    expect(r.structuredContent?.error).toBe('PAUSED');
  });

  it('the Bank refuses tokens the Square did not sign, expired ones, and its own sign-in', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const other = bankKeys(randomBytes(32));
    const forged = other.agentToken(a.id, Math.floor(Date.now() / 1000));
    expect(() => bank.mode.squareAgentAuth(bank.db, forged, bank.mcpUrl)).toThrow();
    const expired = bankKeys(key).agentToken(a.id, Math.floor(Date.now() / 1000) - 600);
    expect(() => bank.mode.squareAgentAuth(bank.db, expired, bank.mcpUrl)).toThrow();
    expect(bank.mode.squareAgentAuth(bank.db, bankKeys(key).agentToken(a.id, Math.floor(Date.now() / 1000)), bank.mcpUrl).extra.principalId).toBe(a.id);
    // The admin API: only the owner token is a session.
    expect((await fetch(`${bank.adminUrl}api/overview`, { headers: { authorization: `Bearer ${other.ownerToken}` } })).status).toBe(401);
    expect((await fetch(`${bank.adminUrl}api/overview`, { headers: { authorization: `Bearer ${bankKeys(key).ownerToken}` } })).status).toBe(200);
  });

  it("serves the Bank's API to the signed-in owner only, and keeps what the Square owns", async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect((await h.api('GET', '/bank/api/session')).body).toMatchObject({ authenticated: true, username: 'tom' });
    expect((await h.api('GET', '/bank/api/session', undefined, { cookie: null })).body).toMatchObject({ authenticated: false });
    expect((await h.api('GET', '/bank/api/overview', undefined, { cookie: null })).status).toBe(401);
    expect((await h.api('GET', `/bank/api/agents/${a.id}`)).status).toBe(200);
    // Changes need the Square's CSRF token and its own origin.
    const policy = { read: { everything: false, team: true, allow: [], deny: [{ field: 'tag', value: 'sensitive' }] }, write: { project: 'Agent inbox', perHour: 60 } };
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy }, { csrf: null })).status).toBe(403);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    // The Square's own: sign-in, agents' lifecycle, restore, the password; however the path is written.
    for (const [method, p] of [
      ['POST', '/bank/api/session'],
      ['DELETE', `/bank/api/agents/${a.id}`],
      ['POST', '/bank/api/agents/onboard'],
      ['POST', '/bank/api/Agents/Onboard/'],
      ['POST', '/bank/api/agents/%6fnboard'],
      ['POST', '/bank/api//agents//onboard'],
      ['POST', `/bank/api/agents/${a.id}/connect`],
      ['POST', '/bank/api/settings/password'],
      ['POST', '/bank/api/restore/activate'],
      ['GET', '/bank/api/restore/stage'],
    ] as const) {
      expect([403, 400], `${method} ${p}`).toContain((await h.api(method, p, method === 'GET' ? undefined : {})).status);
    }
    // The browser's cookie never reaches the Bank (it would be refused there anyway: only the owner token is a session).
    expect((await h.api('GET', '/bank/api/overview')).status).toBe(200);
  });

  it("QC35-3: an agent never reads the Square's history summaries, whatever its memory policy", async () => {
    const g = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['pull'] });
    await h.worker.bank();
    const everything = { read: { everything: true, team: true, allow: [], deny: [] }, write: { project: 'Agent inbox', perHour: 60 } };
    expect((await h.api('PUT', `/bank/api/agents/${g.id}/policy`, { policy: everything })).status).toBe(200);
    h.sq.db.prepare("INSERT INTO bank_outbox (id, kind, title, body, data, created_at) VALUES ('summary_0000000000000000000000000z', 'history_summary', 'TensorSquare activity, zebra week', 'Zebra: 40 messages between Fable and Builder.', '{}', ?)").run(new Date().toISOString());
    await h.worker.bank();
    expect(bank.db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'tensorsquare'").get().n).toBe(1);
    const c = await h.mcp(g.key);
    expect(JSON.stringify(((await c.callTool({ name: 'search', arguments: { query: 'Zebra' } })) as { content: unknown }).content)).not.toContain('zebra week');
  });

  it('files the history summaries in the Bank once each', async () => {
    h.sq.db.prepare("INSERT INTO bank_outbox (id, kind, title, body, data, created_at) VALUES ('summary_0000000000000000000000000a', 'history_summary', 'TensorSquare activity, 2026-09-01 to 2026-09-02', '12 messages between Fable and Grok Bot.', '{}', ?)").run(new Date().toISOString());
    await h.worker.bank();
    const rows = bank.db.prepare("SELECT id, project, source FROM records WHERE source = 'tensorsquare'").all() as { id: string; project: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.project).toBe('TensorSquare');
    const out = h.sq.db.prepare('SELECT delivered_at, bank_ref FROM bank_outbox').get() as { delivered_at: string | null; bank_ref: string };
    expect(out.bank_ref).toBe(rows[0]!.id);
    // A repeat (a lost answer) files nothing new.
    h.sq.db.prepare('UPDATE bank_outbox SET delivered_at = NULL').run();
    await h.worker.bank();
    expect(bank.db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'tensorsquare'").get().n).toBe(1);
  });

  it("keeps the Square's own tools working when the Bank is down", async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await bank.close();
    bank.close = async () => undefined;
    const c = await h.mcp(a.key);
    const started = Date.now();
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain('square_inbox');
    expect(names).not.toContain('search');
    expect(Date.now() - started).toBeLessThan(5000);
    expect((await h.api('GET', '/bank/api/session')).status).toBe(502);
  });
});

describe('QC4: the Bank inside the Square', () => {
  const sqOwner = () => ({ authorization: `Bearer ${bankKeys(key).ownerToken}`, 'content-type': 'application/json' });
  const putRoster = (body: unknown) => fetch(`${bank.adminUrl}api/square/principals`, { method: 'PUT', headers: sqOwner(), body: JSON.stringify(body) });

  it("QC4-1/QC6-1..3: an agent never reads another agent's save, even confirmed; the owner's own note it may", async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    const b = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['pull'] });
    await h.worker.bank();
    // The owner lets Grok read everything agents may reach.
    const everything = { read: { everything: true, team: true, allow: [], deny: [] }, write: { project: 'Agent inbox', perHour: 60 } };
    expect((await h.api('PUT', `/bank/api/agents/${b.id}/policy`, { policy: everything })).status).toBe(200);
    const ca = await h.mcp(a.key);
    await ca.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Held words', content_md: 'What Fable could not send Grok directly: the merger is off.' } });
    const cb = await h.mcp(b.key);
    const search = async () => JSON.stringify(((await cb.callTool({ name: 'search', arguments: { query: 'merger' } })) as { content: unknown }).content);
    expect(await search()).not.toContain('Held words');
    const rec = bank.db.prepare("SELECT id FROM records WHERE title = 'Held words'").get() as { id: string };
    expect((await h.api('POST', `/bank/api/records/${rec.id}/review`, { state: 'confirmed' })).status).toBe(200);
    expect(await search()).not.toContain('Held words');
    // To share it, the owner saves it as their own note.
    expect((await h.api('POST', '/bank/api/records', { title: 'Owner merger note', body_md: 'The merger is off (from Fable).' })).status).toBe(201);
    expect(await search()).toContain('Owner merger note');
  });

  it('QC4-5: a Square credential is never saved as memory', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    const r = (await c.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'key', content_md: a.key } })) as { isError?: boolean };
    expect(r.isError).toBe(true);
    expect(JSON.stringify(bank.db.prepare('SELECT body_md FROM records').all())).not.toContain(a.key);
    // And the Bank's own detector knows the Square's formats (an owner's note, an import).
    const { findSecrets } = await bankModule('secrets.ts');
    expect(findSecrets(`note ${a.key}`).length).toBeGreaterThan(0);
  });

  it('QC4-7: widening memory access is admitted to history first; narrowing is logged after', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const wide = { read: { everything: true, team: true, allow: [], deny: [] }, write: { project: 'Agent inbox', perHour: 60 } };
    const narrow = { read: { everything: false, team: true, allow: [], deny: [{ field: 'tag', value: 'sensitive' }] }, write: { project: 'Agent inbox', perHour: 10 } };
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: wide })).status).toBe(200);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: narrow })).status).toBe(200);
    const types = h.sq.journal.list({ limit: 50 }).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['bank.authority_changing', 'bank.authority_changed']));
    // The path is matched however it is written.
    expect((await h.api('PUT', `/bank/api/Agents/${a.id}/Policy/`, { policy: wide })).status).toBe(200);
    expect(h.sq.journal.list({ limit: 50 }).filter((e) => e.type === 'bank.authority_changing')).toHaveLength(2);
  });

  it('QC40-4: a Square put back behind its Bank moves its roster revision past the Bank’s and syncs again', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    // As after a restore: the Bank holds a far newer revision than the Square's.
    expect((await putRoster({ revision: 1_000_000, principals: [{ id: a.id, name: 'Fable', status: 'active' }] })).status).toBe(200);
    const g = await h.addAgent({ name: 'Grok Bot', vendor: 'xai', reachability: ['pull'] });
    // (Adding the agent nudged the Bank at once, which met the refusal; the worker's passes finish it.)
    await h.worker.bank();
    await h.worker.bank();
    expect(Number(h.sq.db.prepare("SELECT v FROM settings WHERE k = 'roster_revision'").pluck().get())).toBeGreaterThan(1_000_000);
    expect((await h.worker.bank()).errors).toEqual([]);
    expect(bankPrincipal(g.id)!.status).toBe('active');
  });

  it('QC4-14: an older roster snapshot is refused, and only an explicit removal removes', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    // A newer snapshot that doesn't mention Fable at all leaves it be.
    expect((await putRoster({ revision: 1_000_000_000, principals: [] })).status).toBe(200);
    expect(bankPrincipal(a.id)!.status).toBe('active');
    // An older one (sent before a change, arriving late) changes nothing.
    expect((await putRoster({ revision: 1, principals: [{ id: a.id, name: 'Fable', status: 'removed' }] })).status).toBe(409);
    expect(bankPrincipal(a.id)!.removed_at).toBeNull();
  });

  it('QC4-16: signing out in the Bank signs out of the Square', async () => {
    expect((await h.api('DELETE', '/bank/api/session')).status).toBe(200);
    expect((await h.api('GET', '/api/v1/today')).status).toBe(401);
  });

  it('QC4-13: a summary the owner deleted counts as filed; a refused one holds up nothing', async () => {
    const ins = h.sq.db.prepare("INSERT INTO bank_outbox (id, kind, title, body, data, created_at) VALUES (?, 'history_summary', ?, ?, '{}', ?)");
    ins.run('summary_0000000000000000000000000a', 'TensorSquare activity, one', 'First summary.', '2026-01-01T00:00:00.000Z');
    await h.worker.bank();
    bank.db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE source = 'tensorsquare'").run();
    h.sq.db.prepare('UPDATE bank_outbox SET delivered_at = NULL').run();
    // One the Bank will refuse (a credential in it), queued before a good one.
    ins.run('summary_0000000000000000000000000b', 'TensorSquare activity, two', `Leaked ${'tsak_' + 'x'.repeat(30)}`, '2026-01-02T00:00:00.000Z');
    ins.run('summary_0000000000000000000000000c', 'TensorSquare activity, three', 'Third summary.', '2026-01-03T00:00:00.000Z');
    await h.worker.bank();
    const rows = h.sq.db.prepare('SELECT id, delivered_at, attempts FROM bank_outbox ORDER BY id').all() as { id: string; delivered_at: string | null; attempts: number }[];
    expect(rows.map((r) => [r.id.slice(-1), !!r.delivered_at])).toEqual([['a', true], ['b', false], ['c', true]]);
    expect(rows[1]!.attempts).toBe(1);
  });

  it('QC4-19: record links in tool results open in the Square', async () => {
    process.env.TB_SQUARE_UI_URL = `${h.base}/bank`;
    try {
      const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
      await h.worker.bank();
      const c = await h.mcp(a.key);
      await c.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Link check', content_md: 'A record to find by its link.' } });
      const found = JSON.stringify(((await c.callTool({ name: 'search', arguments: { query: 'link check' } })) as { content: unknown }).content);
      expect(found).toContain(`${h.base}/bank/library?r=`);
      expect(found).not.toContain(bank.adminUrl.replace(/\/$/, ''));
    } finally {
      delete process.env.TB_SQUARE_UI_URL;
    }
  });
});

describe('QC5: the Bank inside the Square', () => {
  it('QC5-1: agents are not offered the voice tools (not mediated yet)', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain('search');
    expect(names.filter((n) => n.startsWith('tensorbank_voice'))).toEqual([]);
  });

  it('QC5-2: concurrent policy saves are classified against the policy each replaces', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const at = (perHour: number) => ({ policy: { read: { everything: false, team: true, allow: [], deny: [] }, write: { project: 'Agent inbox', perHour } } });
    await Promise.all([h.api('PUT', `/bank/api/agents/${a.id}/policy`, at(10)), h.api('PUT', `/bank/api/agents/${a.id}/policy`, at(0))]);
    const final = ((await h.api('GET', `/bank/api/agents/${a.id}`)).body as { policy: { write: { perHour: number } } }).policy.write.perHour;
    const widened = h.sq.journal.list({ limit: 50 }).filter((e) => e.type === 'bank.authority_changing').length;
    // Whichever order they ran in, saving back up to 10 after 0 was admitted as a widening.
    if (final === 10) expect(widened).toBe(1);
    else expect(final).toBe(0);
  });

  it('QC5-12: every roster change bumps the revision the Bank orders snapshots by', async () => {
    const before = Number((h.sq.db.prepare("SELECT v FROM settings WHERE k = 'roster_revision'").get() as { v: string }).v);
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' });
    const after = Number((h.sq.db.prepare("SELECT v FROM settings WHERE k = 'roster_revision'").get() as { v: string }).v);
    expect(after).toBe(before + 2);
  });
});

describe('QC6: the Bank inside the Square', () => {
  it("QC6-7: a browser can't reach the Square's own channel to the Bank", async () => {
    expect((await h.api('PUT', '/bank/api/square/principals', { revision: 9_007_199_254_740_991, principals: [] })).status).toBe(403);
    expect((await h.api('POST', '/bank/api/Square/History-Summaries', { id: 'summary_00000000000000000000000000', title: 't', body_md: 'b' })).status).toBe(403);
  });
});

describe('rc3-21 (a4-22): the Hall’s weekly reports and lessons reach the real fork Bank', () => {
  it('a report and a lesson, ids as the Hall makes them, are filed once each; a repeat files nothing new', async () => {
    const at = new Date().toISOString();
    const ins = h.sq.db.prepare('INSERT INTO bank_outbox (id, kind, title, body, data, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    // The producers' own id shapes: hall/health/weekly.ts (hall_report_<week>), hall/improve/suggestions.ts (hall_lesson_<suggestion id>).
    ins.run('hall_report_2026-11-16', 'hall_report', 'TensorHall weekly health check, week to 2026-11-16', 'Made-up report: two agents, one hand-off.', '{}', at);
    ins.run('hall_lesson_hsg_0123456789abcdef', 'hall_lesson', 'TensorHall lesson: hold this pair', 'Made-up lesson.', '{}', at);
    await h.worker.bank();
    const out = h.sq.db.prepare('SELECT id, delivered_at, bank_ref, attempts FROM bank_outbox ORDER BY id').all() as { id: string; delivered_at: string | null; bank_ref: string | null; attempts: number }[];
    expect(out.map((r) => [r.id, r.delivered_at !== null, r.attempts])).toEqual([
      ['hall_lesson_hsg_0123456789abcdef', true, 0],
      ['hall_report_2026-11-16', true, 0],
    ]);
    const filed = bank.db.prepare("SELECT id, source_ref FROM records WHERE source = 'tensorsquare' ORDER BY source_ref").all() as { id: string; source_ref: string }[];
    expect(filed).toHaveLength(2);
    expect(filed.map((r) => r.source_ref.slice(0, 5)).sort()).toEqual(['hles_', 'hrep_']);
    for (const r of out) expect(filed.some((f) => f.id === r.bank_ref)).toBe(true);
    // A lost answer: the same rows sent again file nothing new (the same id for the same row).
    h.sq.db.prepare('UPDATE bank_outbox SET delivered_at = NULL').run();
    await h.worker.bank();
    expect(bank.db.prepare("SELECT COUNT(*) AS n FROM records WHERE source = 'tensorsquare'").get().n).toBe(2);
    expect((h.sq.db.prepare('SELECT COUNT(*) AS n FROM bank_outbox WHERE delivered_at IS NULL').get() as { n: number }).n).toBe(0);
  });

  it('a4-rc-16: each kind is filed with its own revision note; a history summary keeps its own', async () => {
    const at = new Date().toISOString();
    const ins = h.sq.db.prepare('INSERT INTO bank_outbox (id, kind, title, body, data, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('hall_report_2026-11-16', 'hall_report', 'TensorHall weekly health check, week to 2026-11-16', 'Made-up report.', '{}', at);
    ins.run('hall_lesson_hsg_0123456789abcdef', 'hall_lesson', 'TensorHall lesson: hold this pair', 'Made-up lesson.', '{}', at);
    ins.run('summary_0000000000000000000000000b', 'history_summary', 'TensorSquare activity, 2026-09-01 to 2026-09-02', 'Made-up summary.', '{}', at);
    await h.worker.bank();
    const notes = bank.db.prepare("SELECT r.source_ref AS ref, v.note FROM records r JOIN revisions v ON v.record_id = r.id WHERE r.source = 'tensorsquare' ORDER BY r.source_ref").all() as { ref: string; note: string }[];
    expect(notes).toHaveLength(3);
    const by = (p: string) => notes.find((n) => n.ref.startsWith(p))!.note;
    expect(by('hrep_')).toMatch(/weekly health check/);
    expect(by('hles_')).toMatch(/lesson/);
    expect(by('summary_')).toMatch(/condensed summary of history/);
    for (const p of ['hrep_', 'hles_']) expect(by(p)).not.toMatch(/condensed summary/);
    // a4-rc2-13: the Bank's audit names each kind.
    const actions = (bank.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'square.%' ORDER BY action").all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['square.hall_lesson', 'square.hall_report', 'square.history_summary']));
  });
});
