import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { restoreBundle } from '../src/backup/restore.js';
import { ASSISTANT_SCOPES, bankKeys } from '../src/bank/tokens.js';
import { closeSquare, openSquare } from '../src/boot.js';
import { loadConfig } from '../src/config.js';
import { DEFAULT_WORKSPACE, openDb } from '../src/db.js';
import { freePort, harness, type Harness } from './helpers.js';

// Assistants and bots, end to end: the real Bank fork in Square mode
// behind a real Square (as cutover.test.ts), agents calling through the Square's gateway. An assistant is one of the
// owner's own AI apps (a Bank `assistant`, or an adopted `chatgpt`): it reads broadly and does AI work. A bot is a Bank
// `agent` under its policy, exactly as before.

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

const WORK_TOOLS = ['tensorbank_next_work', 'tensorbank_submit_result', 'tensorbank_hold_work', 'tensorbank_report_run', 'tensorbank_import_memories'];
const bankPrincipal = (id: string) => bank.db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as { kind: string; status: string; removed_at: string | null } | undefined;
const projected = (id: string) => bank.db.prepare('SELECT 1 FROM square_principals WHERE id = ?').get(id) !== undefined;
const text = (r: unknown) => JSON.stringify((r as { content?: unknown }).content ?? r);
/** A fetch that really read the record: no error, its body there (a denial names the id too). */
const readOk = (r: unknown, body: string) => {
  const x = r as { isError?: boolean; structuredContent?: { error?: unknown } };
  return !x.isError && !x.structuredContent?.error && text(r).includes(body);
};
const personal = async () => (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);
const events = (type: string) => h.sq.journal.list({ limit: 500 }).filter((e: { type: string }) => e.type === type);

async function assistant(name = 'Codex', vendor = 'openai') {
  const a = await h.addAgent({ name, vendor, reachability: ['pull'], role: 'assistant' });
  await h.worker.bank();
  return a;
}
async function bot(name = 'Fable', vendor = 'anthropic', policy = true) {
  const a = await h.addAgent({ name, vendor, reachability: ['pull'] });
  await h.worker.bank();
  if (policy) expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: await personal() })).status).toBe(200);
  return a;
}

/** A historical Bank principal as the migration leaves it: its saved memory kept, itself never projected. */
async function historical(kind: 'agent' | 'assistant' | 'chatgpt', name: string): Promise<{ id: string; save: string }> {
  const { createPrincipal } = await bankModule('principals.ts');
  const { saveMemory } = await bankModule('memory.ts');
  const p = createPrincipal(bank.db, { kind, name });
  const out = saveMemory(bank.db, p, { title: `${name} remembers the Lantern pricing`, content_md: `${name} remembers that Lantern raised its pricing.` }) as { record_id: string };
  if (kind === 'agent') bank.db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(p.id);
  return { id: p.id, save: out.record_id };
}

/** The records an assistant may read and a bot may not: a bot's save, a digest of it, an assistant's saved memory, a history summary. */
async function memorySet(botId: string, assistantId: string) {
  const { insertRecord, addEdge } = await bankModule('records.ts');
  const { saveMemory } = await bankModule('memory.ts');
  const { getPrincipal } = await bankModule('principals.ts');
  const ownerNote = insertRecord(bank.db, { kind: 'source', type: 'note', title: 'Owner note', source: 'manual', bodyMd: 'The owner plans the beta for December.', originKind: 'owner', reviewState: 'confirmed' });
  const botSave = (saveMemory(bank.db, getPrincipal(bank.db, botId), { title: 'Bot finding', content_md: 'The bot found the Lantern changelog.' }) as { record_id: string }).record_id;
  const fromBot = insertRecord(bank.db, { kind: 'derived', type: 'digest', title: 'Digest of the bot finding', source: 'tensorbank', bodyMd: 'A digest of what the bot found.', originKind: 'ai', originPrincipalId: assistantId, reviewState: 'confirmed' });
  expect(addEdge(bank.db, fromBot, botSave, 'derived_from', { origin: 'ai' })).toBe(true);
  const cleanDigest = insertRecord(bank.db, { kind: 'derived', type: 'digest', title: 'Clean digest', source: 'tensorbank', bodyMd: 'A digest of the owner note only.', originKind: 'ai', originPrincipalId: assistantId, reviewState: 'confirmed' });
  expect(addEdge(bank.db, cleanDigest, ownerNote, 'derived_from', { origin: 'ai' })).toBe(true);
  const summary = insertRecord(bank.db, { kind: 'source', type: 'activity', title: 'Square history summary', project: 'TensorSquare', source: 'tensorsquare', sourceRef: 'sum_0000000001', bodyMd: 'Everything every agent did last month.', originKind: 'system', reviewState: 'confirmed' });
  return { ownerNote, botSave, fromBot, cleanDigest, summary };
}

/** The Bank's MCP endpoint, a Square-signed token straight to it (bypassing the gateway), opened as a client. */
async function direct(principalId: string, scopes?: readonly string[]): Promise<Client> {
  const token = bankKeys(key).agentToken(principalId, Math.floor(Date.now() / 1000), scopes);
  const c = new Client({ name: 'direct', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(bank.mcpUrl), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}
async function directStatus(principalId: string): Promise<number> {
  const r = await fetch(bank.mcpUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${bankKeys(key).agentToken(principalId, Math.floor(Date.now() / 1000), ASSISTANT_SCOPES)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  await r.text();
  return r.status;
}
const roster = (revision: number, principals: { id: string; name: string; status: string; role?: string }[]) =>
  fetch(`${bank.adminUrl}api/square/principals`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${bankKeys(key).ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ revision, principals }),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as { skipped: string[]; roles?: boolean } }));

describe('assistants and bots: projection, tools and scopes', () => {
  it('1: a new assistant is a projected Bank assistant; a new bot an agent; the Bank says it knows roles', async () => {
    const a = await assistant();
    const b = await bot('Fable', 'anthropic', false);
    expect(bankPrincipal(a.id)?.kind).toBe('assistant');
    expect(bankPrincipal(b.id)?.kind).toBe('agent');
    expect(projected(a.id) && projected(b.id)).toBe(true);
    expect((await h.api('GET', '/api/v1/agents')).body.principals).toEqual(expect.arrayContaining([expect.objectContaining({ id: a.id, role: 'assistant' }), expect.objectContaining({ id: b.id, role: 'bot' })]));
    expect((await roster(1_000_000, [])).body.roles).toBe(true);
  });

  it('2: an assistant has the five work tools, a bot none; neither has voice tools or tensorbank_handoff', async () => {
    const a = await assistant();
    const b = await bot();
    const names = async (k: string) => (await (await h.mcp(k)).listTools()).tools.map((t) => t.name);
    const an = await names(a.key);
    const bn = await names(b.key);
    expect(an).toEqual(expect.arrayContaining([...WORK_TOOLS, 'search', 'fetch', 'square_whoami']));
    for (const t of WORK_TOOLS) expect(bn).not.toContain(t);
    for (const list of [an, bn]) {
      expect(list.filter((t) => t.startsWith('tensorbank_voice'))).toEqual([]);
      expect(list).not.toContain('tensorbank_handoff');
    }
  });

  it('5: a bot token carrying work scopes does no work; an unprojected, disabled or removed assistant gets 401', async () => {
    const b = await bot();
    const { createWorkItem } = await bankModule('work.ts');
    const { insertRecord } = await bankModule('records.ts');
    const src = insertRecord(bank.db, { kind: 'source', type: 'note', title: 'Acme call', source: 'manual', bodyMd: 'We agreed to ship on Friday.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(bank.db, 'summarize', [src]);
    const c = await direct(b.id, ASSISTANT_SCOPES);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain('tensorbank_next_work');
    const tried = (await c.callTool({ name: 'tensorbank_next_work', arguments: { task: 'summarize', max_items: 1 } }).catch((e: Error) => ({ isError: true, error: e.message }))) as { isError?: boolean };
    expect(tried.isError).toBe(true);
    expect((bank.db.prepare("SELECT status FROM work_items WHERE task = 'summarize'").get() as { status: string }).status).toBe('pending');
    await c.close();
    // A historical assistant the Square never adopted: nobody's credential.
    const old = await historical('assistant', 'Old Codex');
    expect(await directStatus(old.id)).toBe(401);
    const a = await assistant();
    expect(await directStatus(a.id)).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' })).status).toBe(200);
    await h.worker.bank();
    expect(await directStatus(a.id)).toBe(401);
    expect((await h.api('DELETE', `/api/v1/agents/${a.id}`)).status).toBe(200);
    await h.worker.bank();
    expect(await directStatus(a.id)).toBe(401);
    expect(bankPrincipal(a.id)).toMatchObject({ kind: 'assistant', status: 'disabled' });
    expect(bankPrincipal(a.id)?.removed_at).not.toBeNull();
  });

  it('8: a role is fixed: PATCH with a role is refused, and a roster entry whose role does not fit is skipped both ways', async () => {
    const a = await assistant();
    const b = await bot('Fable', 'anthropic', false);
    const r = await h.api('PATCH', `/api/v1/agents/${b.id}`, { role: 'assistant' });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("can't be changed");
    expect(() => h.sq.db.prepare("UPDATE principals SET role = 'assistant' WHERE id = ?").run(b.id)).toThrow(/role/);
    const out = await roster(1_000_000, [
      { id: b.id, name: 'Fable', status: 'active', role: 'assistant' },
      { id: a.id, name: 'Codex', status: 'active', role: 'bot' },
    ]);
    expect(out.status).toBe(200);
    expect(out.body.skipped.sort()).toEqual([a.id, b.id].sort());
    expect(bankPrincipal(a.id)?.kind).toBe('assistant');
    expect(bankPrincipal(b.id)?.kind).toBe('agent');
    // Nor a removal sent under the other role.
    expect((await roster(1_000_001, [{ id: a.id, name: 'Codex', status: 'removed', role: 'bot' }])).body.skipped).toEqual([a.id]);
    expect(bankPrincipal(a.id)?.removed_at ?? null).toBeNull();
  });

  it('S7, QC1-4: a Bank that does not know roles is never sent an assistant, and the roster stays unsynced', async () => {
    // An older Bank: it answers without roles, and would make anything it is sent an agent.
    const link = h.sq.bank!;
    const realAdmin = link.admin.bind(link);
    const sent: string[] = [];
    link.admin = async (method: string, apiPath: string, body?: unknown) => {
      if (apiPath === '/square/principals' && method === 'PUT') sent.push(...((body as { principals: { id: string }[] }).principals.map((p) => p.id)));
      const out = await realAdmin(method, apiPath, body);
      if (apiPath === '/square/principals' && method === 'PUT') delete (out.body as { roles?: unknown }).roles;
      return out;
    };
    const a = await h.addAgent({ name: 'Codex', vendor: 'openai', reachability: ['pull'], role: 'assistant' });
    await expect(link.syncPrincipals(h.sq.db, { force: true })).rejects.toThrow(/does not know assistants/);
    expect(sent).not.toContain(a.id);
    expect(bankPrincipal(a.id)).toBeUndefined();
  });

  it('QC2-1: a Bank put back to an older version after a good sync, or a probe that fails, is never sent a new assistant', async () => {
    await assistant();
    const link = h.sq.bank!;
    const realAdmin = link.admin.bind(link);
    const sent: string[] = [];
    let mode: 'older' | 'failing' = 'older';
    link.admin = async (method: string, apiPath: string, body?: unknown) => {
      const roster = apiPath === '/square/principals' && method === 'PUT';
      if (roster && mode === 'failing' && (body as { principals: unknown[] }).principals.length === 0) return { status: 500, body: null };
      if (roster) sent.push(...((body as { principals: { id: string }[] }).principals.map((p) => p.id)));
      const out = await realAdmin(method, apiPath, body);
      if (roster) delete (out.body as { roles?: unknown }).roles;
      return out;
    };
    const b = await h.addAgent({ name: 'Claude Code', vendor: 'anthropic', reachability: ['pull'], role: 'assistant' });
    await expect(link.syncPrincipals(h.sq.db, { force: true })).rejects.toThrow(/does not know assistants/);
    mode = 'failing';
    await expect(link.syncPrincipals(h.sq.db, { force: true })).rejects.toThrow(/refused the agent list \(500\)/);
    expect(sent).not.toContain(b.id);
    expect(bankPrincipal(b.id)).toBeUndefined();
  });

  it('QC2-2: adopting again with another role than the agent has is refused, however the request arrives', async () => {
    const codex = await historical('assistant', 'Codex');
    const body = { bank_principal_id: codex.id, name: 'Codex', vendor: 'openai', reachability: ['pull'] };
    expect((await h.api('POST', '/api/v1/agents/adopt', body)).status).toBe(200);
    expect((await h.api('POST', '/api/v1/agents/adopt', { ...body, role: 'bot' })).status).toBe(409);
    expect((await h.api('POST', '/api/v1/agents/adopt', { ...body, role: 'assistant' })).body).toMatchObject({ already: true, key: null });
  });

  it('QC1-4: an assistant the Bank holds as another kind is skipped there and counts as no sync', async () => {
    const a = await assistant();
    bank.db.prepare("UPDATE principals SET kind = 'agent' WHERE id = ?").run(a.id);
    await expect(h.sq.bank!.syncPrincipals(h.sq.db, { force: true })).rejects.toThrow(/as another kind: remove it under Agents/);
    expect(bankPrincipal(a.id)?.kind).toBe('agent');
  });
});

describe('assistants and bots: what each reads', () => {
  it('3: an assistant reads an owner note, a bot’s save, another assistant’s saved memory, a digest of a bot’s save and a history summary', async () => {
    const a = await assistant();
    const b = await bot();
    const other = await historical('assistant', 'Claude Code');
    const m = await memorySet(b.id, other.id);
    const c = await h.mcp(a.key);
    const fetched = async (id: string, body: string) => readOk(await c.callTool({ name: 'fetch', arguments: { id } }), body);
    expect(await fetched(m.ownerNote, 'beta for December')).toBe(true);
    expect(await fetched(m.botSave, 'Lantern changelog')).toBe(true);
    expect(await fetched(other.save, 'Claude Code remembers that Lantern raised its pricing')).toBe(true);
    expect(await fetched(m.fromBot, 'A digest of what the bot found')).toBe(true);
    expect(await fetched(m.summary, 'Everything every agent did')).toBe(true);
  });

  it('4: a bot’s reads are unchanged: never another bot’s save, an assistant’s saved memory or a digest of another bot’s save; an assistant’s clean digest, yes', async () => {
    const a = await assistant();
    const fable = await bot();
    const grok = await bot('Grok', 'xai');
    const m = await memorySet(grok.id, a.id);
    const asst = await h.mcp(a.key);
    const saved = await asst.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Codex own memory', content_md: 'Codex keeps the deploy rota.' } });
    expect((saved as { isError?: boolean }).isError).toBeFalsy();
    const asstSave = (bank.db.prepare("SELECT id FROM records WHERE title = 'Codex own memory'").get() as { id: string }).id;
    const c = await h.mcp(fable.key);
    const denied = async (id: string) => expect(text(await c.callTool({ name: 'fetch', arguments: { id } }))).toContain('No readable TensorBank record');
    await denied(m.botSave);
    await denied(asstSave);
    await denied(m.fromBot);
    await denied(m.summary);
    expect(readOk(await c.callTool({ name: 'fetch', arguments: { id: m.cleanDigest } }), 'A digest of the owner note only')).toBe(true);
  });

  it('10: an assistant denied a project reads neither its records nor what derives from them', async () => {
    const a = await assistant();
    const { insertRecord, addEdge } = await bankModule('records.ts');
    const secret = insertRecord(bank.db, { kind: 'source', type: 'note', title: 'Merger note', project: 'Merger', source: 'manual', bodyMd: 'The merger closes in March.', originKind: 'owner', reviewState: 'confirmed' });
    const digest = insertRecord(bank.db, { kind: 'derived', type: 'digest', title: 'Merger digest', source: 'tensorbank', bodyMd: 'A digest of the merger note.', originKind: 'ai', originPrincipalId: a.id, reviewState: 'confirmed' });
    expect(addEdge(bank.db, digest, secret, 'derived_from', { origin: 'ai' })).toBe(true);
    const c = await h.mcp(a.key);
    expect(readOk(await c.callTool({ name: 'fetch', arguments: { id: secret } }), 'merger closes')).toBe(true);
    expect((await h.api('PUT', `/bank/api/connections/${a.id}/limits`, { deny: [{ field: 'project', value: 'Merger' }] })).status).toBe(200);
    for (const id of [secret, digest]) expect(readOk(await c.callTool({ name: 'fetch', arguments: { id } }), 'merger')).toBe(false);
  });
});

describe('assistants and bots: AI work', () => {
  it('6: an assistant takes and submits work, authored as itself; nothing is offered while the Square or the Bank’s AI is paused', async () => {
    const a = await assistant();
    const { createWorkItem } = await bankModule('work.ts');
    const { insertRecord } = await bankModule('records.ts');
    const src = insertRecord(bank.db, { kind: 'source', type: 'note', title: 'Acme call', source: 'manual', bodyMd: 'We agreed to ship on Friday and review pricing next week.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(bank.db, 'summarize', [src]);
    const c = await h.mcp(a.key);
    const next = async () => (await c.callTool({ name: 'tensorbank_next_work', arguments: { task: 'summarize', max_items: 1 } })) as { isError?: boolean; structuredContent?: { items?: { work_id: string; records: { record_id: string }[] }[]; playbook?: { version: number } } };
    // The Bank's AI paused: nothing offered.
    const { setSetting, SETTING_KEYS } = await bankModule('settings.ts');
    setSetting(bank.db, SETTING_KEYS.pauseAi, '1');
    expect((await next()).structuredContent?.items ?? []).toEqual([]);
    setSetting(bank.db, SETTING_KEYS.pauseAi, '0');
    // The Square paused: its gateway refuses the call.
    expect((await h.api('POST', '/api/v1/pause', { paused: true })).status).toBe(200);
    expect(text(await next())).toContain('PAUSED');
    expect((await h.api('POST', '/api/v1/pause', { paused: false })).status).toBe(200);
    await h.worker.bank();
    const batch = (await next()).structuredContent!;
    expect(batch.items).toHaveLength(1);
    const item = batch.items![0]!;
    const sub = (await c.callTool({ name: 'tensorbank_submit_result', arguments: { work_id: item.work_id, playbook_version: batch.playbook!.version, model: 'test', title: 'Acme summary', summary_md: `## Key points\n- Shipping Friday. [${item.records[0]!.record_id}]` } })) as { isError?: boolean; structuredContent?: { status?: string } };
    expect(sub.isError).toBeFalsy();
    expect(sub.structuredContent?.status).toBe('accepted');
    const out = bank.db.prepare("SELECT origin_principal_id, origin_kind FROM records WHERE title = 'Acme summary'").get() as { origin_principal_id: string; origin_kind: string };
    expect(out).toEqual({ origin_principal_id: a.id, origin_kind: 'ai' });
  });
});

describe('assistants and bots: adoption', () => {
  it('7: historical assistant and ChatGPT connections adopt as assistants with their ids and kinds; a historical bot as a bot', async () => {
    const codex = await historical('assistant', 'Codex');
    const chat = await historical('chatgpt', 'ChatGPT (Chat)');
    const fenna = await historical('agent', 'Fenna');
    const adopt = (id: string, name: string, extra: Record<string, unknown> = {}) => h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: id, name, vendor: 'openai', reachability: ['pull'], ...extra });
    // A request naming another role than the Bank's kind gives is refused.
    expect((await adopt(codex.id, 'Codex', { role: 'bot' })).status).toBe(409);
    const ac = await adopt(codex.id, 'Codex');
    const ag = await adopt(chat.id, 'ChatGPT');
    const af = await adopt(fenna.id, 'Fenna');
    for (const r of [ac, ag, af]) expect(r.status).toBe(200);
    expect((ac.body.agent as { role: string }).role).toBe('assistant');
    expect((ag.body.agent as { role: string }).role).toBe('assistant');
    expect((af.body.agent as { role: string }).role).toBe('bot');
    await h.worker.bank();
    expect(bankPrincipal(codex.id)?.kind).toBe('assistant');
    expect(bankPrincipal(chat.id)?.kind).toBe('chatgpt');
    expect(bankPrincipal(fenna.id)?.kind).toBe('agent');
    for (const [r, who] of [
      [ac, codex],
      [ag, chat],
    ] as const) {
      const c = await h.mcp(r.body.key as string);
      expect(readOk(await c.callTool({ name: 'fetch', arguments: { id: who.save } }), 'remembers that Lantern raised its pricing')).toBe(true);
    }
    // An adopted ChatGPT connection has the five work tools too.
    expect((await (await h.mcp(ag.body.key as string)).listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(WORK_TOOLS));
    const again = await adopt(chat.id, 'ChatGPT');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ already: true, key: null });
    // History names the role.
    expect(events('principal.added').some((e) => { const p = e.payload as { role?: string; agent?: { id: string } }; return p.agent?.id === chat.id && p.role === 'assistant'; })).toBe(true);
  });
});

describe('assistants and bots: limits on an assistant', () => {
  it('9: adding a deny rule applies and is logged after; removing one is logged first and waits on custody; a bot’s id is 404; other connection changes stay refused', async () => {
    const a = await assistant();
    const b = await bot();
    const limits = (id: string, deny: { field: string; value: string }[]) => h.api('PUT', `/bank/api/connections/${id}/limits`, { deny });
    expect((await limits(a.id, [{ field: 'tag', value: 'health' }])).status).toBe(200);
    expect(bankPrincipal(a.id)).toMatchObject({ read_limits: JSON.stringify([{ field: 'tag', value: 'health' }]) });
    const changed = events('bank.authority_changed').at(-1) as { payload: Record<string, unknown> };
    expect(changed.payload).toEqual({ kind: 'read_limits', target: a.id, from: { deny: 0 }, to: { deny: 1 }, widens: false });
    expect(JSON.stringify(changed)).not.toContain('health');
    expect((await limits(b.id, [])).status).toBe(404);
    expect((await limits('prn_00000000000000000000000000', [])).status).toBe(404);
    for (const [method, p] of [
      ['POST', `/bank/api/connections/${a.id}/status`],
      ['DELETE', `/bank/api/connections/${a.id}`],
      ['PUT', `/bank/api/connections/${a.id}/name`],
      ['PATCH', `/bank/api/connections/${a.id}`],
    ] as const) {
      expect((await h.api(method, p, { status: 'disabled', name: 'X' })).status).toBe(403);
    }
    // Removing a rule widens: refused while history is behind custody, nothing logged as applied, the rule kept.
    h.sq.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
    h.clock.advance(31_000);
    await h.worker.tick();
    expect(h.sq.journal.lagExceeded()).toBe(true);
    const refused = await limits(a.id, []);
    expect(refused.body.error).toBe('CUSTODY_LAG');
    expect(bankPrincipal(a.id)).toMatchObject({ read_limits: JSON.stringify([{ field: 'tag', value: 'health' }]) });
  });

  it('QC3-1: a limits save is bound to the limits it was checked against: a change made meanwhile refuses it', async () => {
    const a = await assistant();
    const put = (body: Record<string, unknown>) => h.api('PUT', `/bank/api/connections/${a.id}/limits`, body);
    expect((await put({ deny: [{ field: 'project', value: 'Merger' }] })).status).toBe(200);
    // Named from an older version: refused at the Square.
    expect((await put({ deny: [{ field: 'project', value: 'Merger' }], expected: null })).status).toBe(409);
    // A project renamed after the Square read the limits and before the Bank writes them (projects.ts moves the rule).
    const link = h.sq.bank!;
    const realAdmin = link.admin.bind(link);
    link.admin = async (method: string, apiPath: string, body?: unknown) => {
      const out = await realAdmin(method, apiPath, body);
      if (method === 'GET' && apiPath === '/connections') bank.db.prepare('UPDATE principals SET read_limits = ? WHERE id = ?').run(JSON.stringify([{ field: 'project', value: 'Acquisition' }]), a.id);
      return out;
    };
    const r = await put({ deny: [{ field: 'project', value: 'Merger' }, { field: 'tag', value: 'health' }] });
    expect(r.status).toBe(409);
    expect(bankPrincipal(a.id)).toMatchObject({ read_limits: JSON.stringify([{ field: 'project', value: 'Acquisition' }]) });
  });

  it('QC5-1: a malformed limit is refused as the sender’s mistake, changing nothing', async () => {
    const a = await assistant();
    for (const deny of [[null], ['tag'], [{ field: 'tag' }], [{ field: 'tag', value: 7 }]]) {
      const r = await h.api('PUT', `/bank/api/connections/${a.id}/limits`, { deny });
      expect(r.status).toBe(400);
    }
    expect(bankPrincipal(a.id)).toMatchObject({ read_limits: null });
    // A bot's policy with one is the Bank's to refuse, not a crash here.
    const b = await bot('Fable', 'anthropic', false);
    const p = await personal();
    expect((await h.api('PUT', `/bank/api/agents/${b.id}/policy`, { policy: { ...p, read: { ...p.read, deny: [null] } } })).status).toBe(400);
  });

  it('QC1-2: a deny rule whose value only changes case counts as dropped, so it waits on custody like any widening', async () => {
    const a = await assistant();
    const limits = (deny: { field: string; value: string }[]) => h.api('PUT', `/bank/api/connections/${a.id}/limits`, { deny });
    const rec = 'rec_' + 'a'.repeat(26);
    expect((await limits([{ field: 'record', value: rec }])).status).toBe(200);
    h.sq.journal.custody.putSegment = async () => {
      throw new Error('custodian down');
    };
    h.clock.advance(31_000);
    await h.worker.tick();
    expect((await limits([{ field: 'record', value: rec.toUpperCase() }])).body.error).toBe('CUSTODY_LAG');
    expect(bankPrincipal(a.id)).toMatchObject({ read_limits: JSON.stringify([{ field: 'record', value: rec }]) });
  });

  it('9: removing a deny rule is admitted to history before it applies', async () => {
    const a = await assistant();
    const limits = (deny: { field: string; value: string }[]) => h.api('PUT', `/bank/api/connections/${a.id}/limits`, { deny });
    expect((await limits([{ field: 'project', value: 'Merger' }])).status).toBe(200);
    expect((await limits([])).status).toBe(200);
    const changing = events('bank.authority_changing').at(-1) as { payload: Record<string, unknown> };
    expect(changing.payload).toEqual({ kind: 'read_limits', target: a.id, from: { deny: 1 }, to: { deny: 0 }, widens: true });
    expect(bankPrincipal(a.id)).toMatchObject({ read_limits: null });
  });
});

describe('assistants and bots: the bot argument, disable and remove, sign-in', () => {
  it('11: an assistant may not run a call as a bot; a bot still names its sub-bots', async () => {
    const a = await assistant();
    const b = await bot();
    const ac = await h.mcp(a.key);
    const search = (await ac.listTools()).tools.find((t) => t.name === 'search')!;
    expect(Object.keys((search.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})).not.toContain('bot');
    const refused = (await ac.callTool({ name: 'search', arguments: { query: 'lantern', bot: 'Fable' } }).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }))) as { isError?: boolean };
    expect(refused.isError).toBe(true);
    const bc = await h.mcp(b.key);
    const sub = (await bc.callTool({ name: 'search', arguments: { query: 'lantern', bot: 'Nobody' } })) as { isError?: boolean };
    expect(text(sub)).not.toContain('signs in as itself');
  });

  it('12: disabling stops an assistant at once and the Bank follows; removing keeps its saves', async () => {
    const a = await assistant();
    const c = await h.mcp(a.key);
    expect((await c.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Codex note', content_md: 'Keep this.' } }) as { isError?: boolean }).isError).toBeFalsy();
    expect((await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' })).status).toBe(200);
    const after = await c.callTool({ name: 'search', arguments: { query: 'keep' } }).catch((e: Error) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
    expect((after as { isError?: boolean }).isError).toBe(true);
    await h.worker.bank();
    expect(bankPrincipal(a.id)?.status).toBe('disabled');
    expect((await h.api('DELETE', `/api/v1/agents/${a.id}`)).status).toBe(200);
    await h.worker.bank();
    expect(bankPrincipal(a.id)?.removed_at).not.toBeNull();
    expect((bank.db.prepare("SELECT count(*) AS n FROM records WHERE title = 'Codex note' AND lifecycle_state <> 'deleted'").get() as { n: number }).n).toBe(1);
  });

  it('13: an app that signs in as an assistant gets the assistant’s tools; its sign-in ends when the assistant is disabled', async () => {
    const a = await assistant();
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true })).status).toBe(200);
    const CALLBACK = 'http://127.0.0.1:9/callback';
    const reg = (await (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Local app', redirect_uris: [CALLBACK] }) })).json()) as { client_id: string };
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${h.base}/mcp` });
    const az = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    const request = new URL(az.headers.get('location')!, h.base).searchParams.get('request')!;
    const described = await h.api('GET', `/api/v1/apps/requests/${request}`);
    expect(described.body.agents).toEqual(expect.arrayContaining([expect.objectContaining({ id: a.id, role: 'assistant' })]));
    const d = await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: a.id });
    const code = new URL(d.body.redirect as string).searchParams.get('code')!;
    const t = (await (await fetch(`${h.base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: reg.client_id, resource: `${h.base}/mcp` }) })).json()) as { access_token: string };
    const c = await h.mcp(t.access_token);
    expect((await c.listTools()).tools.map((x) => x.name)).toEqual(expect.arrayContaining(WORK_TOOLS));
    const me = (await c.callTool({ name: 'square_whoami', arguments: {} })) as { structuredContent: { id: string; role: string } };
    expect(me.structuredContent).toMatchObject({ id: a.id, role: 'assistant' });
    expect((await h.api('PATCH', `/api/v1/agents/${a.id}`, { status: 'disabled' })).status).toBe(200);
    const r = await fetch(`${h.base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${t.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'p', version: '1' } } }) });
    await r.text();
    expect(r.status).toBe(401);
  });
});

describe('assistants and bots: mediation and handoffs', () => {
  it('14: an assistant’s message to a bot of another vendor is held; within one vendor it passes', async () => {
    const a = await assistant('Codex', 'openai');
    await bot('Grok', 'xai', false);
    await bot('Juno', 'openai', false);
    const c = await h.mcp(a.key);
    expect((await h.tool(c, 'square_ask', { to: ['Grok'], text: 'What changed at Lantern?' })).deliveries).toMatchObject([{ state: 'held' }]);
    const same = await h.tool(c, 'square_ask', { to: ['Juno'], text: 'What changed at Lantern?' });
    expect((same.deliveries as { state: string }[])[0]!.state).not.toBe('held');
  });

  it('15: a handoff carried by the Square goes from assistant to bot and back; each reads the pack under its own access', async () => {
    const a = await assistant('Codex', 'anthropic');
    const fable = await bot('Fable', 'anthropic');
    const grok = await bot('Grok', 'xai');
    const m = await memorySet(grok.id, a.id);
    const ac = await h.mcp(a.key);
    const fc = await h.mcp(fable.key);
    const handOver = async (from: Client, to: Client, toName: string, records: string[]) => {
      const sent = await h.tool(from, 'square_handoff', { to: toName, goal: 'Draft the launch plan from these', record_ids: records });
      expect(sent.error).toBeUndefined();
      const inbox = (await h.tool(to, 'square_inbox')).items as { message_id: string; handoff: boolean }[];
      const opened = (await h.tool(to, 'square_handoff_open', { message_id: inbox.find((i) => i.handoff)!.message_id })).handoff as { handoff_id: string };
      return JSON.stringify(await to.callTool({ name: 'tensorbank_handoffs', arguments: { handoff_id: opened.handoff_id } }));
    };
    // The assistant may read Grok's save; Fable may not, so the pack it reads leaves it out.
    const toBot = await handOver(ac, fc, 'Fable', [m.ownerNote, m.botSave]);
    expect(toBot).toContain(m.ownerNote);
    expect(toBot).not.toContain('Lantern changelog');
    const fableSave = (await fc.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Fable plan', content_md: 'Fable drafted the plan.' } })) as { isError?: boolean };
    expect(fableSave.isError).toBeFalsy();
    const fs2 = (bank.db.prepare("SELECT id FROM records WHERE title = 'Fable plan'").get() as { id: string }).id;
    const back = await handOver(fc, ac, 'Codex', [fs2]);
    expect(back).toContain(fs2);
  });
});

describe('assistants and bots: upgrade and export', () => {
  it('16: migration 46 on an existing database leaves every agent a bot; export and restore keep roles', async () => {
    const a = await assistant();
    const b = await bot('Fable', 'anthropic', false);
    // An export and a restore into a fresh Square keep each role.
    const made = await h.api('POST', '/api/v1/exports');
    expect(made.status).toBe(200);
    const id = (made.body.manifest as { id: string }).id;
    const bytes = Buffer.from(await (await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).arrayBuffer());
    const target = openSquare(loadConfig({ TS_HANDLE: 'restored', TS_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ts-restore-')), TS_PORT: '7999', TS_ALLOW_PRIVATE_AGENT_URLS: '1' }));
    try {
      restoreBundle(target, bytes);
      const role = (pid: string) => (target.db.prepare('SELECT role FROM principals WHERE id = ?').get(pid) as { role: string }).role;
      expect([role(a.id), role(b.id)]).toEqual(['assistant', 'bot']);
    } finally {
      closeSquare(target);
    }
    // A database from before migration 46 (as an older one is): every agent comes out a bot.
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-m46-')), 'square.db');
    const old = openDb(file);
    old.prepare("INSERT INTO principals (id, workspace_id, kind, name, name_key, vendor, description, status, reachability, a2a_url, acts_as, rules, created_at, updated_at) VALUES ('prn_a', ?, 'agent', 'Old', 'old', 'openai', '', 'active', '[\"pull\"]', NULL, 'own_identity', '[]', ?, ?)").run(DEFAULT_WORKSPACE, new Date().toISOString(), new Date().toISOString());
    // Later migrations are taken back too (47: passkeys; 48: feeds; 49: reset links; 50: sign-in's New; 51: help levels; 52: agents' status; 53: hand-off threads; 54: undone changes; 55: desktop helpers; 56: TensorHall, its triggers first; 57: its H1 tables and triggers; 58: its H2 tables and trigger; 59: its H3 plans, loops, caps and ladders; 60: its H4 bench; 61: its H5 comparisons; 62: its H7 experiments; 63: its H6 tables; 64: QC round h6's slots, views, needs and run copies), so the database is as it was at 45.
    old.exec(
      "DROP TABLE plan_calls; DROP TABLE plan_attempts; DROP TABLE plan_lock; DROP TABLE intake_submissions; DROP TABLE intakes; DROP TABLE restore_absent_artifacts; ALTER TABLE message_handoffs DROP COLUMN return_message_id; DROP TABLE hall_jobs; DROP TABLE hall_experiments; DROP TABLE hall_trials; DROP TABLE hall_suggestion_drafts; DROP TABLE hall_rate_signals; DROP TABLE hall_comparisons; DROP TABLE hall_ab_pairs; DROP TABLE hall_usage_reports; DROP TABLE hall_agent_billing; DROP TABLE hall_task_sets; DROP TABLE hall_tasks; DROP TABLE hall_runs; DROP TABLE hall_judgings; DROP TABLE hall_bench_threads; DROP TABLE hall_bench_members; DROP TABLE hall_run_effects; DROP TABLE hall_grades; DROP TABLE hall_thread_marks; DROP TABLE hall_failures; DROP TABLE hall_agent_notes; DROP TABLE hall_refusals; DROP TABLE hall_ladder_runs; DROP TABLE hall_ladders; DROP TABLE hall_edge_caps; DROP TABLE hall_thread_caps; DROP TABLE hall_loop_runs; DROP TABLE hall_plan_loops; DROP TABLE hall_plan_versions; DROP TABLE hall_plans; DROP VIEW hall_edge_days; DROP VIEW hall_edge_hist; DROP VIEW hall_loops; DROP TRIGGER hall_schedule_run_kept; DROP TABLE hall_schedule_runs; DROP TABLE hall_rule_needs; DROP TABLE hall_day_live; DROP TABLE hall_loop_live; DROP TABLE hall_edge_days_b; DROP TABLE hall_edge_hist_b; DROP TABLE hall_loops_b; DROP TABLE hall_day_build; DROP TABLE hall_wake_tries; DROP TABLE hall_managed_rules; DROP INDEX hall_qc_work_results_author; DROP INDEX hall_qc_work_items_updated; DROP INDEX hall_qc_work_reviews_work; DROP TABLE hall_suggestions; DROP TABLE hall_suggestion_nevers; DROP TRIGGER hall_effect_reheld; DROP TRIGGER hall_helper_day; DROP TABLE hall_loop_state; DROP TABLE hall_effect_held; DROP TABLE hall_helper_days; DROP TRIGGER hall_wake_failed; DROP TABLE hall_findings; DROP TABLE hall_reports; DROP TABLE hall_anti_jobs; DROP TABLE hall_wake_fails; DROP TRIGGER hall_owner_effect; DROP TRIGGER hall_owner_card; DROP TRIGGER hall_wake_done; DROP TRIGGER hall_helper_start; DROP TRIGGER hall_helper_end; DROP TABLE hall_loops_a; DROP TABLE hall_seen; DROP TABLE hall_bank_days; DROP TABLE hall_layout; DROP TABLE hall_dirty_threads; DROP TRIGGER hall_mark_delivery; DROP TRIGGER hall_mark_request; DROP TRIGGER hall_mark_handoff; DROP TRIGGER hall_mark_schedule_run; DROP INDEX requests_message; DROP TABLE hall_marks; DROP TABLE hall_hops; DROP TABLE hall_stops; DROP TABLE hall_edge_days_a; DROP TABLE hall_edge_hist_a; DROP TABLE hall_agent_days; DROP TABLE hall_dirty_days; DROP TABLE hall_owner_time; DROP TABLE hall_budget_days; DROP TABLE hall_budget_entries; DROP TABLE hall_budget_holds; DELETE FROM settings WHERE k IN ('hall_since_rowid', 'hall_since_message'); DROP TABLE helper_runs; DROP TABLE helpers; DROP TABLE agent_change_undos; ALTER TABLE message_handoffs DROP COLUMN thread_id; ALTER TABLE message_handoffs DROP COLUMN receiver_id; ALTER TABLE message_handoffs DROP COLUMN state; ALTER TABLE message_handoffs DROP COLUMN result; ALTER TABLE message_handoffs DROP COLUMN returned_at; ALTER TABLE message_handoffs DROP COLUMN owner_seen; DROP TABLE agent_status; DROP TABLE assistant_changes; DROP TABLE change_cards; DROP TRIGGER principals_help_assistant_only; ALTER TABLE principals DROP COLUMN help_level; ALTER TABLE oauth_requests DROP COLUMN made_principal_id; DROP TABLE totp_pending; ALTER TABLE setup_tokens DROP COLUMN kind; DROP TABLE feed_entries; DROP TABLE feed_records; DROP TABLE feeds; DROP TABLE passkeys; DROP TABLE webauthn_challenges; DROP TABLE login_failures; ALTER TABLE sessions DROP COLUMN passkey_id; ALTER TABLE sessions DROP COLUMN auth_at; ALTER TABLE owner DROP COLUMN webauthn_user; DELETE FROM schema_migrations WHERE version >= 47;",
    );
    old.exec("DROP TRIGGER principals_role_fixed; ALTER TABLE principals DROP COLUMN role; DELETE FROM schema_migrations WHERE version = 46;");
    old.close();
    const upgraded = openDb(file);
    try {
      expect(upgraded.prepare("SELECT role FROM principals WHERE id = 'prn_a'").get()).toEqual({ role: 'bot' });
      expect((upgraded.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBeGreaterThanOrEqual(47);
    } finally {
      upgraded.close();
    }
  });
});

describe('N1 item 8: a fresh proof for sensitive actions', () => {
  const stale = () => h.sq.db.prepare('UPDATE sessions SET auth_at = 0').run();
  const fresh = () => h.sq.db.prepare("UPDATE sessions SET auth_at = CAST(strftime('%s', 'now') AS INTEGER)").run();
  const confirmRequired = (r: { status: number; body: { error?: string } }) => r.status === 403 && r.body.error === 'CONFIRM_REQUIRED';

  it('connecting an assistant, widening an agent and exporting wait for it; a bot, narrowing and releases don’t', async () => {
    const a = await assistant();
    const b = await bot();
    stale();
    expect(confirmRequired(await h.api('POST', '/api/v1/agents', { name: 'Gemini', vendor: 'google', reachability: ['pull'], role: 'assistant' }))).toBe(true);
    expect((await h.api('POST', '/api/v1/agents', { name: 'Helper', vendor: 'openai', reachability: ['pull'] })).status).toBe(200);
    expect(confirmRequired(await h.api('POST', '/api/v1/agents/adopt', { id: 'prn_00000000000000000000000000' }))).toBe(true);
    expect(confirmRequired(await h.api('POST', `/api/v1/agents/${a.id}/rotate-key`))).toBe(true);
    expect((await h.api('POST', `/api/v1/agents/${b.id}/rotate-key`)).status).toBe(200);
    // Narrowing goes at once; widening it back waits.
    expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'disabled' })).status).toBe(200);
    expect(confirmRequired(await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'active' }))).toBe(true);
    expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { description: 'A note' })).status).toBe(200);
    expect(confirmRequired(await h.api('POST', '/api/v1/exports', {}))).toBe(true);
    fresh();
    expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'active' })).status).toBe(200);
    expect((await h.api('POST', '/api/v1/exports', {})).status).toBe(200);
    expect((await h.api('POST', `/api/v1/agents/${a.id}/rotate-key`)).status).toBe(200);
  });

  it('an app signing in as an assistant waits for it, and can be approved after confirming', async () => {
    const a = await assistant();
    expect((await h.api('PUT', '/api/v1/apps', { enabled: true })).status).toBe(200);
    const CALLBACK = 'http://127.0.0.1:9/callback';
    const reg = (await (await fetch(`${h.base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Local app', redirect_uris: [CALLBACK] }) })).json()) as { client_id: string };
    const challenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${h.base}/mcp` });
    const az = await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    const request = new URL(az.headers.get('location')!, h.base).searchParams.get('request')!;
    stale();
    expect(confirmRequired(await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: a.id }))).toBe(true);
    fresh();
    const d = await h.api('POST', `/api/v1/apps/requests/${request}`, { agent_id: a.id });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(new URL(d.body.redirect as string).searchParams.get('code')).toBeTruthy();
  });

  it('deleting TensorBank records and exporting it wait for it; its other bulk actions don’t', async () => {
    stale();
    expect(confirmRequired(await h.api('POST', '/bank/api/records/rec_00000000000000000000000000/delete', {}))).toBe(true);
    expect(confirmRequired(await h.api('POST', '/bank/api/records/bulk', { ids: ['rec_00000000000000000000000000'], action: 'delete' }))).toBe(true);
    expect(confirmRequired(await h.api('GET', '/bank/api/export'))).toBe(true);
    const tag = await h.api('POST', '/bank/api/records/bulk', { ids: ['rec_00000000000000000000000000'], action: 'tag', value: 'x' });
    expect(confirmRequired(tag)).toBe(false);
    fresh();
    expect(confirmRequired(await h.api('POST', '/bank/api/records/bulk', { ids: ['rec_00000000000000000000000000'], action: 'delete' }))).toBe(false);
  });

  it('QC3: a NUL-split value, connection grants and export downloads are covered; only taking away goes at once', async () => {
    const b = await bot();
    // QC3-1: what the Bank would read as "delete" is refused, not passed.
    const sneaky = await fetch(`${h.base}/bank/api/records/bulk`, { method: 'POST', headers: { cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base, 'content-type': 'application/json' }, body: '{"ids":["rec_00000000000000000000000000"],"action":"de\\u0000lete"}' });
    stale();
    const sneakyStale = await fetch(`${h.base}/bank/api/records/bulk`, { method: 'POST', headers: { cookie: h.cookie, 'x-csrf-token': h.csrf, origin: h.base, 'content-type': 'application/json' }, body: '{"ids":["rec_00000000000000000000000000"],"action":"de\\u0000lete"}' });
    expect([sneaky.status, sneakyStale.status]).toEqual([400, 400]);
    // QC3-2: giving an agent a connection waits; taking it away doesn't.
    const model = { provider: 'model', name: 'Endpoint', config: { base_url: 'http://127.0.0.1:9/v1', models: ['m1'], budget: { calls_per_day: 2, tokens_per_day: 10_000, max_tokens_per_call: 100 } }, capabilities: { call: 'on' } };
    expect(confirmRequired(await h.api('POST', '/api/v1/connections', { ...model, agents: [b.id] }))).toBe(true);
    const made = await h.api('POST', '/api/v1/connections', { ...model, agents: [] });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const conn = made.body.connection as { id: string; rev: number };
    expect(confirmRequired(await h.api('PATCH', `/api/v1/connections/${conn.id}`, { expected_rev: conn.rev, agents: [b.id] }))).toBe(true);
    // QC3-5: only taking away (no more ways to be reached; disabled with a new description) goes at once.
    expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { reachability: ['none'] })).status).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'disabled', description: 'Paused for now' })).status).toBe(200);
    // QC3-3: an export already made isn't downloaded without one.
    fresh();
    const ex = await h.api('POST', '/api/v1/exports', {});
    stale();
    const id = (ex.body.manifest as { id: string }).id;
    expect(confirmRequired(await h.api('GET', `/api/v1/exports/${id}/download`))).toBe(true);
    expect(confirmRequired(await h.api('POST', '/api/v1/session/fresh', {}))).toBe(true);
    fresh();
    expect((await h.api('POST', '/api/v1/session/fresh', {})).status).toBe(200);
    expect((await fetch(`${h.base}/api/v1/exports/${id}/download`, { headers: { cookie: h.cookie } })).status).toBe(200);
  });

  it('QC4: an allow rule changed only in case widens; a restriction goes through even when history can’t be written first', async () => {
    const { policyWidens } = await import('../src/bank/proxy.js');
    const pol = (v: string) => ({ read: { everything: false, team: false, allow: [{ field: 'record', value: v }], deny: [] }, write: { project: 'x', perHour: 1 } });
    expect(policyWidens(pol('REC_01ABC'), pol('rec_01abc'), false)).toBe(true);
    expect(policyWidens(pol('rec_01abc'), pol('rec_01abc'), false)).toBe(false);
    const b = await bot();
    const { SquareError } = await import('@tensorsquare/contracts');
    const real = h.sq.assertMayExpand.bind(h.sq);
    h.sq.assertMayExpand = () => {
      throw new SquareError('CUSTODY_LAG', 'History is behind.');
    };
    try {
      expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'disabled', description: 'Paused for now' })).status).toBe(200);
      expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { reachability: ['none'] })).status).toBe(200);
      expect((await h.api('PATCH', `/api/v1/agents/${b.id}`, { status: 'active' })).status).not.toBe(200);
    } finally {
      h.sq.assertMayExpand = real;
    }
  });

  it('QC6-1: lowering a connection’s budget, or dropping a model, goes at once', async () => {
    const b = await bot();
    const model = { provider: 'model', name: 'Endpoint', config: { base_url: 'http://127.0.0.1:9/v1', models: ['m1', 'm2'], budget: { calls_per_day: 100, tokens_per_day: 10_000, max_tokens_per_call: 100 } }, capabilities: { call: 'on' }, agents: [b.id] };
    const made = await h.api('POST', '/api/v1/connections', model);
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const c = made.body.connection as { id: string; rev: number };
    stale();
    const lower = { ...model.config, models: ['m1'], budget: { ...model.config.budget, calls_per_day: 50 } };
    const r = await h.api('PATCH', `/api/v1/connections/${c.id}`, { expected_rev: c.rev, config: lower });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const higher = { ...lower, budget: { ...lower.budget, calls_per_day: 500 } };
    expect(confirmRequired(await h.api('PATCH', `/api/v1/connections/${c.id}`, { expected_rev: c.rev + 1, config: higher }))).toBe(true);
  });

  it('widening what a bot reads in TensorBank waits for it', async () => {
    const b = await bot();
    type P = { policy: { read: Record<string, unknown> }; policy_rev?: string };
    const read = async () => (await h.api('GET', `/bank/api/agents/${b.id}`)).body as P;
    const put = (cur: P, deny: unknown[]) =>
      h.api('PUT', `/bank/api/agents/${b.id}/policy`, { policy: { ...cur.policy, read: { ...cur.policy.read, deny } }, ...(cur.policy_rev ? { expected_rev: cur.policy_rev } : {}) });
    // Narrowing (a deny rule) goes even in a stale session; taking it away again waits.
    stale();
    const narrowed = await put(await read(), [{ field: 'tag', value: 'sensitive' }]);
    expect(narrowed.status, JSON.stringify(narrowed.body)).toBe(200);
    const r = await put(await read(), []);
    expect(confirmRequired(r), JSON.stringify(r.body)).toBe(true);
    fresh();
    expect((await put(await read(), [])).status).toBe(200);
  });
});
