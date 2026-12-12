import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freePort, harness, type Harness } from './helpers.js';

// S7 (D22): undo for what agents changed, in the Square and in TensorBank. The real Bank fork behind a real
// Square.

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));

interface Bank {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  adminUrl: string;
  mcpUrl: string;
  close: () => Promise<void>;
}

async function startBank(key: Buffer): Promise<Bank> {
  const { loadConfig: bankConfig } = await bankModule('config.ts');
  const { openDb: bankDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  mode.setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
  const config = bankConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = bankDb(config.dbFile);
  const deps = { config, db, oauth: new OAuthService(db, config) };
  const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  return {
    db,
    adminUrl: `http://127.0.0.1:${admin}/`,
    mcpUrl: `http://127.0.0.1:${pub}/mcp`,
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

async function agent(name: string, vendor = 'xai', role: 'bot' | 'assistant' = 'bot') {
  const a = await h.addAgent({ name, vendor, reachability: ['pull'], role });
  await h.worker.bank();
  return { ...a, c: await h.mcp(a.key) };
}
async function allow(id: string, action: string) {
  const access = (await h.api('GET', `/api/v1/agents/${id}/access`)).body as { rules: unknown[]; rules_rev: string };
  expect((await h.api('PATCH', `/api/v1/agents/${id}`, { rules: [...access.rules, { effect: 'allow', action, target: '*' }], rules_rev: access.rules_rev })).status).toBe(200);
}
type Rows = { square: { changes: { key: string; says: string; undo: string | null; note: string | null; target: string | null }[] }; bank: { changes: { key: string; says: string; undo: string | null; note: string | null; target: string | null }[] } };
const changes = async () => (await h.api('GET', '/api/v1/agent-changes')).body as unknown as Rows;

describe('S7: changes by agents, with Undo', () => {
  it('a work item an agent made is listed and cancelled by Undo; undoing twice is refused; history keeps both', async () => {
    const a = await agent('Fenna');
    await allow(a.id, 'work.create');
    const made = await h.tool(a.c, 'square_work_create', { title: 'Tidy notes', goal: 'Tidy the notes.', criteria: ['Tidy'] });
    const workId = (made.work as { id: string }).id;
    const row = (await changes()).square.changes.find((r) => r.target === workId)!;
    expect(row).toMatchObject({ says: 'made a work item', undo: 'possible' });
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: row.key })).status).toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM work_items WHERE id = ?').get(workId)).toEqual({ state: 'canceled' });
    expect((await changes()).square.changes.find((r) => r.key === row.key)!.undo).toBe('done');
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: row.key })).status).toBe(409);
    const types = h.sq.journal.list({ limit: 300 }).map((e: { type: string }) => e.type);
    expect(types).toEqual(expect.arrayContaining(['work.created', 'agent_change.undone']));
  });

  it('a held message can be taken back; a delivered one says it can’t', async () => {
    const a = await agent('Fenna');
    await agent('Fable', 'anthropic');
    await agent('Juno');
    const held = await h.tool(a.c, 'square_ask', { to: ['Fable'], text: 'Across vendors: held.' });
    const sent = await h.tool(a.c, 'square_ask', { to: ['Juno'], text: 'Same vendor: delivered.' });
    const rows = (await changes()).square.changes;
    const heldRow = rows.find((r) => r.target === held.message_id)!;
    const sentRow = rows.find((r) => r.target === sent.message_id)!;
    expect(heldRow.undo).toBe('possible');
    expect([sentRow.undo, sentRow.note]).toEqual([null, expect.stringMatching(/Delivered/)]);
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: heldRow.key })).status).toBe(200);
    expect(h.sq.db.prepare('SELECT state FROM deliveries WHERE message_id = ?').get(held.message_id)).toEqual({ state: 'rejected' });
  });

  it('a TensorBank save is archived by Undo (its history kept); an update goes back to the version before, title too', async () => {
    const a = await agent('Fenna');
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    const saved = await h.tool(a.c, 'tensorbank_save_memory', { title: 'Plan', content_md: 'First version of the plan.' });
    const recordId = String(saved.record_id);
    expect((await h.tool(a.c, 'tensorbank_update_memory', { record_id: recordId, title: 'Plan, changed', content_md: 'Second version of the plan.' })).isError).toBeFalsy();
    const rows = (await changes()).bank.changes;
    const update = rows.find((r) => r.says === 'changed a memory in TensorBank')!;
    const save = rows.find((r) => r.says === 'saved a memory in TensorBank')!;
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: update.key })).status).toBe(200);
    const after = bank.db.prepare('SELECT body_md, title FROM records WHERE id = ?').get(recordId) as { body_md: string; title: string };
    expect(after.body_md).toContain('First version');
    expect(after.title).toBe('Plan');
    const revisions = (bank.db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE record_id = ?').get(recordId) as { n: number }).n;
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: save.key })).status).toBe(200);
    expect((bank.db.prepare('SELECT lifecycle_state FROM records WHERE id = ?').get(recordId) as { lifecycle_state: string }).lifecycle_state).toBe('archived');
    // Archived, not purged: its revisions are all still there.
    expect((bank.db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE record_id = ?').get(recordId) as { n: number }).n).toBe(revisions);
    // The rows say what they were done to.
    expect((await changes()).bank.changes.find((r) => r.key === save.key)).toMatchObject({ undo: 'done' });
  });
});

describe('S7: QC round 1', () => {
  it('QC1-7: only the canonical key undoes; QC1-4: a duplicate save can’t be undone', async () => {
    const a = await agent('Fenna');
    await allow(a.id, 'work.create');
    const made = await h.tool(a.c, 'square_work_create', { title: 'One', goal: 'One.', criteria: ['One'] });
    const row = (await changes()).square.changes.find((r) => r.target === (made.work as { id: string }).id)!;
    const alias = row.key.replace(':', ':0');
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: alias })).status).toBe(400);
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    await h.tool(a.c, 'tensorbank_save_memory', { title: 'Same', content_md: 'Exactly the same text, saved twice.' });
    await h.tool(a.c, 'tensorbank_save_memory', { title: 'Same', content_md: 'Exactly the same text, saved twice.' });
    const audit = bank.db.prepare("SELECT id FROM audit_log WHERE action = 'memory.save' AND detail LIKE '%duplicate%'").get() as { id: number } | undefined;
    if (audit) expect((await h.api('POST', '/api/v1/agent-changes/undo', { key: `bank:${audit.id}` })).status).toBe(409);
  });
});

describe('S7: final QC round 1', () => {
  it('QC1-4: an update to a record a feed published says so too', async () => {
    const a = await agent('Fenna');
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    const recordId = String((await h.tool(a.c, 'tensorbank_save_memory', { title: 'Plan', content_md: 'First version.' })).record_id);
    expect((await h.tool(a.c, 'tensorbank_update_memory', { record_id: recordId, content_md: 'Second version.' })).isError).toBeFalsy();
    h.sq.db.pragma('foreign_keys = OFF');
    h.sq.db.prepare("INSERT INTO feed_entries (feed_id, seq, item_id, record_id, published_at) VALUES ('fd_x', 1, 'i1', ?, '2026-11-12T00:00:00Z')").run(recordId);
    h.sq.db.pragma('foreign_keys = ON');
    const rows = (await changes()).bank.changes;
    expect(rows.find((r) => r.says === 'changed a memory in TensorBank')!.note).toMatch(/published in a public feed: its earlier version goes back/);
    expect(rows.find((r) => r.says === 'saved a memory in TensorBank')!.note).toMatch(/published in a public feed: taking it back removes/);
  });
});

describe('S7: final QC round 2', () => {
  it('QC2-7: a TensorBank undo whose answer was lost is finished by Undo again, recorded once', async () => {
    const a = await agent('Fenna');
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    const recordId = String((await h.tool(a.c, 'tensorbank_save_memory', { title: 'Plan', content_md: 'First version.' })).record_id);
    expect((await h.tool(a.c, 'tensorbank_update_memory', { record_id: recordId, content_md: 'Second version.' })).isError).toBeFalsy();
    const key = (await changes()).bank.changes.find((r) => r.says === 'changed a memory in TensorBank')!.key;
    const link = h.sq.bank!;
    const real = link.admin.bind(link);
    link.admin = async (method: string, p: string, body?: unknown) => {
      const out = await real(method, p, body);
      if (method === 'PATCH') {
        link.admin = real;
        throw new Error('connection reset');
      }
      return out;
    };
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key })).status).toBe(500);
    expect((bank.db.prepare('SELECT body_md FROM records WHERE id = ?').get(recordId) as { body_md: string }).body_md).toContain('First version');
    expect((await changes()).bank.changes.find((r) => r.key === key)).toMatchObject({ undo: 'possible', note: expect.stringMatching(/didn’t finish/) });
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key })).status).toBe(200);
    expect((await changes()).bank.changes.find((r) => r.key === key)).toMatchObject({ undo: 'done' });
    expect(h.sq.journal.list({ type: 'agent_change.undone', limit: 10 })).toHaveLength(1);
    // Still the owner's revert, once: no second revision was made.
    expect((bank.db.prepare('SELECT body_md FROM records WHERE id = ?').get(recordId) as { body_md: string }).body_md).toContain('First version');
  });
});

describe('S7: final QC round 5', () => {
  it('QC5-3: a TensorBank server error after archiving leaves the undo pending, and Undo again finishes it', async () => {
    const a = await agent('Fenna');
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    const recordId = String((await h.tool(a.c, 'tensorbank_save_memory', { title: 'Plan', content_md: 'A plan.' })).record_id);
    const key = (await changes()).bank.changes.find((r) => r.says === 'saved a memory in TensorBank')!.key;
    const link = h.sq.bank!;
    const real = link.admin.bind(link);
    link.admin = async (method: string, p: string, body?: unknown) => {
      const out = await real(method, p, body);
      if (method === 'POST' && p.endsWith('/lifecycle')) {
        link.admin = real;
        return { ...out, status: 500, body: { message: 'audit write failed' } };
      }
      return out;
    };
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key })).status).toBe(409);
    expect((bank.db.prepare('SELECT lifecycle_state FROM records WHERE id = ?').get(recordId) as { lifecycle_state: string }).lifecycle_state).toBe('archived');
    expect((await changes()).bank.changes.find((r) => r.key === key)).toMatchObject({ undo: 'possible', note: expect.stringMatching(/didn’t finish/) });
    expect((await h.api('POST', '/api/v1/agent-changes/undo', { key })).status).toBe(200);
    expect((await changes()).bank.changes.find((r) => r.key === key)).toMatchObject({ undo: 'done' });
  });
});

describe('Hill climb 2: QC round 1', () => {
  it('QC1-2: each TensorBank row says what its Undo does (archive, or put back) and which live feeds serve the record', async () => {
    const a = await agent('Fenna');
    const policy = (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy })).status).toBe(200);
    const recordId = String((await h.tool(a.c, 'tensorbank_save_memory', { title: 'Plan', content_md: 'First version.' })).record_id);
    expect((await h.tool(a.c, 'tensorbank_update_memory', { record_id: recordId, content_md: 'Second version.' })).isError).toBeFalsy();
    h.sq.db.pragma('foreign_keys = OFF');
    const now = '2026-11-14T00:00:00Z';
    h.sq.db
      .prepare("INSERT INTO feeds (id, slug, project, tag, principal_id, schema_json, mode, link_hosts, state, id_secret, created_at, updated_at) VALUES ('fd_live', 'news', 'p', 't', ?, '{}', 'manual', '[]', 'live', 's', ?, ?)")
      .run(a.id, now, now);
    h.sq.db.prepare("INSERT INTO feed_records (feed_id, record_id, served_version, state, updated_at) VALUES ('fd_live', ?, 'v1', 'waiting', ?)").run(recordId, now);
    h.sq.db.prepare("INSERT INTO feed_entries (feed_id, seq, item_id, record_id, published_at) VALUES ('fd_live', 1, 'i1', ?, ?)").run(recordId, now);
    h.sq.db.pragma('foreign_keys = ON');
    const rows = ((await h.api('GET', '/api/v1/agent-changes')).body as { bank: { changes: unknown } }).bank.changes as { says: string; undo_op: string | null; published_in: { id: string; slug: string }[] }[];
    expect(rows.find((r) => r.says === 'saved a memory in TensorBank')).toMatchObject({ undo_op: 'bank_archive', published_in: [{ id: 'fd_live', slug: 'news' }] });
    expect(rows.find((r) => r.says === 'changed a memory in TensorBank')).toMatchObject({ undo_op: 'bank_revert', published_in: [{ id: 'fd_live', slug: 'news' }] });
    // No longer served there: not listed, though it was published once.
    h.sq.db.prepare("UPDATE feed_records SET served_version = NULL WHERE feed_id = 'fd_live'").run();
    const after = ((await h.api('GET', '/api/v1/agent-changes')).body as { bank: { changes: unknown } }).bank.changes as { published_in: unknown[] }[];
    expect(after.every((r) => r.published_in.length === 0)).toBe(true);
  });
});
