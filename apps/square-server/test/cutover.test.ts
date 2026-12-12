import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bankKeys } from '../src/bank/tokens.js';
import { freePort, harness, type Harness } from './helpers.js';

// Moving a standalone TensorBank into a Square: the product changes, end to end: the real Bank fork in Square mode (as in bank.test.ts) behind a real
// Square, with agents calling through the Square's gateway (its grants and mediation), not with hand-made tokens. The
// Bank holds what a migrated TensorBank holds: historical agents (switched off by the migration), their saves, and the
// owner's AI workers' derived records.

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
  const { loadConfig } = await bankModule('config.ts');
  const { openDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  const mode = await bankModule('square/mode.ts');
  mode.setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
  const config = loadConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = openDb(config.dbFile);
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

const bankPrincipal = (id: string) => bank.db.prepare('SELECT * FROM principals WHERE id = ?').get(id) as { status: string; kind: string; name: string; source_label: string | null } | undefined;
const projected = (id: string) => bank.db.prepare('SELECT 1 FROM square_principals WHERE id = ?').get(id) !== undefined;

/** A historical Bank agent as the migration leaves it: its saves kept, itself switched off, never projected. */
async function historicalAgent(name: string): Promise<{ id: string; save: string }> {
  const { createPrincipal } = await bankModule('principals.ts');
  const { insertRecord } = await bankModule('records.ts');
  const p = createPrincipal(bank.db, { kind: 'agent', name });
  const save = insertRecord(bank.db, { kind: 'source', type: 'memory', title: `${name} finding on Lantern pricing`, source: 'agent', bodyMd: `${name} found that Lantern raised its pricing.`, originKind: 'agent', originPrincipalId: p.id });
  bank.db.prepare("UPDATE principals SET status = 'disabled' WHERE id = ?").run(p.id);
  return { id: p.id, save };
}

/** The Bank's MCP endpoint answering a Square-signed token for this principal, bypassing the gateway (initialize). */
async function directStatus(principalId: string): Promise<number> {
  const r = await fetch(bank.mcpUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${bankKeys(key).agentToken(principalId, Math.floor(Date.now() / 1000))}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
  });
  await r.text();
  return r.status;
}

const text = (r: unknown) => JSON.stringify((r as { content?: unknown }).content ?? r);
/** A fetch that really read the record (QC1-6): no error, its body there. A denial names the id too, so the id is not enough. */
const readOk = (r: unknown, body: string) => {
  const x = r as { isError?: boolean; structuredContent?: { error?: unknown } };
  return !x.isError && !x.structuredContent?.error && text(r).includes(body);
};
const personal = async () => (await bankModule('agents.ts')).presetPolicy('personal', 'Agent inbox', true);

describe('cutover A: only agents the Square projected act in its Bank', () => {
  it('refuses a validly signed token for an active historical agent the Square never projected', async () => {
    const old = await historicalAgent('Juno');
    bank.db.prepare("UPDATE principals SET status = 'active' WHERE id = ?").run(old.id); // even switched back on
    expect(projected(old.id)).toBe(false);
    expect(await directStatus(old.id)).toBe(401);
    // A Square agent, projected by the roster, still gets in.
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect(projected(a.id)).toBe(true);
    expect(await directStatus(a.id)).toBe(200);
  });
});

describe('cutover B: adopting a historical agent', () => {
  it('gives it a fresh key in the Square, its own saves back through the gateway, and is idempotent', async () => {
    const fenna = await historicalAgent('Fenna');
    const r = await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: fenna.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] });
    expect(r.status).toBe(200);
    expect((r.body as { agent: { id: string } }).agent.id).toBe(fenna.id);
    expect(String(r.body.key)).toMatch(/^tsak_/);
    await h.worker.bank();
    expect(bankPrincipal(fenna.id)).toMatchObject({ status: 'active', kind: 'agent' });
    expect(projected(fenna.id)).toBe(true);
    // Through the Square's gateway, as itself: its own historical save.
    const c = await h.mcp(r.body.key as string);
    expect(readOk(await c.callTool({ name: 'fetch', arguments: { id: fenna.save } }), 'Fenna found that Lantern raised its pricing')).toBe(true);
    // Again: the same agent, no new key.
    const again = await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: fenna.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ already: true, key: null });
    // One agent with that id, never a second.
    const ev = h.sq.db.prepare("SELECT count(*) AS n FROM principals WHERE id = ?").get(fenna.id) as { n: number };
    expect(ev.n).toBe(1);
  });

  it('propagates disable and removal to the Bank, which then refuses its tokens', async () => {
    const juno = await historicalAgent('Juno');
    const r = await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: juno.id, name: 'Juno', vendor: 'openai', reachability: ['pull'] });
    expect(r.status).toBe(200);
    await h.worker.bank();
    expect(await directStatus(juno.id)).toBe(200);
    expect((await h.api('PATCH', `/api/v1/agents/${juno.id}`, { status: 'disabled' })).status).toBe(200);
    await h.worker.bank();
    expect(bankPrincipal(juno.id)!.status).toBe('disabled');
    expect(await directStatus(juno.id)).toBe(401);
    expect((await h.api('PATCH', `/api/v1/agents/${juno.id}`, { status: 'active' })).status).toBe(200);
    await h.worker.bank();
    expect(await directStatus(juno.id)).toBe(200);
    expect((await h.api('DELETE', `/api/v1/agents/${juno.id}`)).status).toBe(200);
    await h.worker.bank();
    expect(await directStatus(juno.id)).toBe(401);
    // A removed adoption is never revived by adopting again.
    expect((await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: juno.id, name: 'Juno', vendor: 'openai', reachability: ['pull'] })).status).toBe(409);
  });

  it('refuses ambiguous or impossible mappings, and only the owner may adopt', async () => {
    const { createPrincipal } = await bankModule('principals.ts');
    const worker = createPrincipal(bank.db, { kind: 'assistant', name: 'Codex' });
    const adopt = (id: string) => h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: id, name: 'X', vendor: 'anthropic', reachability: ['pull'] });
    // One of the owner's own apps adopts as an assistant (assistants and bots, S12; assistants.test.ts covers it).
    expect((await adopt(worker.id)).body).toMatchObject({ agent: { id: worker.id, role: 'assistant' } });
    expect((await adopt('prn_00000000000000000000000000')).status).toBe(404);
    expect((await adopt('not-an-id')).status).toBe(400);
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    // A Square agent's own id: already the Square's, nothing new.
    expect((await adopt(a.id)).body).toMatchObject({ already: true, key: null });
    const old = await historicalAgent('Fenna');
    expect((await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: old.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] }, { csrf: null })).status).toBe(403);
    expect((await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: old.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] }, { cookie: null })).status).toBe(401);
  });
});

describe('cutover B: worker-derived intelligence, under the sharing rules', () => {
  it('is readable under a sharing policy, never by default, never when it carries another agent\'s words', async () => {
    const { createPrincipal } = await bankModule('principals.ts');
    const { insertRecord, addEdge } = await bankModule('records.ts');
    const codex = createPrincipal(bank.db, { kind: 'assistant', name: 'Codex' });
    const digest = insertRecord(bank.db, { kind: 'derived', type: 'digest', title: 'Weekly competitor digest', source: 'tensorbank', bodyMd: 'Competitors shipped three releases this week.', originKind: 'ai', originPrincipalId: codex.id, reviewState: 'confirmed' });
    // A worker digest built on a historical agent's save: that agent's words, so lineage keeps it from others.
    const fenna = await historicalAgent('Fenna');
    const fromFenna = insertRecord(bank.db, { kind: 'derived', type: 'digest', title: 'Digest of the Lantern finding', source: 'tensorbank', bodyMd: 'Summary of what Fenna found.', originKind: 'ai', originPrincipalId: codex.id, reviewState: 'confirmed' });
    expect(addEdge(bank.db, fromFenna, fenna.save, 'derived_from', { origin: 'ai' })).toBe(true);
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    const fetchText = async (id: string) => text(await c.callTool({ name: 'fetch', arguments: { id } }));
    // Default policy (its own saves only): nothing.
    expect(await fetchText(digest)).toContain('No readable TensorBank record');
    // The owner shares through the Bank's own Access screen (via the Square's /bank, CSRF-checked).
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: await personal() })).status).toBe(200);
    expect(readOk(await c.callTool({ name: 'fetch', arguments: { id: digest } }), 'Competitors shipped three releases this week')).toBe(true);
    // Its author stays the worker.
    expect((bank.db.prepare('SELECT origin_kind, origin_principal_id FROM records WHERE id = ?').get(digest) as { origin_principal_id: string }).origin_principal_id).toBe(codex.id);
    // Never another agent's words: the save itself, nor the digest derived from it.
    expect(await fetchText(fenna.save)).toContain('No readable TensorBank record');
    expect(await fetchText(fromFenna)).toContain('No readable TensorBank record');
    const found = text(await c.callTool({ name: 'search', arguments: { query: 'digest' } }));
    expect(found).toContain(digest);
    expect(found).not.toContain(fromFenna);
  });

  it('opens only AI work: a worker principal\'s non-AI saves and the history summaries stay closed', async () => {
    const { createPrincipal } = await bankModule('principals.ts');
    const { insertRecord } = await bankModule('records.ts');
    const codex = createPrincipal(bank.db, { kind: 'assistant', name: 'Codex' });
    const note = insertRecord(bank.db, { kind: 'source', type: 'memory', title: 'Codex own note', source: 'agent', bodyMd: 'A note Codex saved as itself.', originKind: 'agent', originPrincipalId: codex.id });
    const summary = insertRecord(bank.db, { kind: 'derived', type: 'digest', title: 'Square history summary', source: 'tensorsquare', bodyMd: 'Everything every agent did.', originKind: 'ai', originPrincipalId: codex.id });
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: await personal() })).status).toBe(200);
    const c = await h.mcp(a.key);
    for (const id of [note, summary]) expect(text(await c.callTool({ name: 'fetch', arguments: { id } }))).toContain('No readable TensorBank record');
  });
});

describe('cutover QC1 fixes', () => {
  it('QC1-1: what an AI-work connection saved as a memory stays its own (not worker-derived intelligence)', async () => {
    const { createPrincipal } = await bankModule('principals.ts');
    const { saveMemory } = await bankModule('memory.ts');
    const codex = createPrincipal(bank.db, { kind: 'assistant', name: 'Codex' });
    const saved = saveMemory(bank.db, codex, { title: 'Codex private memory', content_md: 'The deploy rotation happens on Fridays.' }) as { status: string; record_id?: string };
    expect(saved.status).toBe('saved');
    const id = saved.record_id;
    expect(typeof id).toBe('string');
    expect((bank.db.prepare('SELECT kind, origin_kind FROM records WHERE id = ?').get(id) as { kind: string }).kind).toBe('source');
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: await personal() })).status).toBe(200);
    const c = await h.mcp(a.key);
    expect(text(await c.callTool({ name: 'fetch', arguments: { id } }))).toContain('No readable TensorBank record');
  });

  it('QC1-2: a historical agent-to-agent handoff is never shown to the adopted receiver; the owner\'s is', async () => {
    const juno = await historicalAgent('Juno');
    const fenna = await historicalAgent('Fenna');
    const ins = bank.db.prepare("INSERT INTO handoffs (id, from_principal_id, via_principal_id, to_principal_id, goal, questions, project, record_ids, pins, status, supersedes, created_at) VALUES (?, ?, NULL, ?, ?, '[]', NULL, '[]', '{}', 'open', NULL, ?)");
    ins.run('hof_00000000000000000000000001', juno.id, fenna.id, 'Juno asks Fenna about the secret merger', new Date().toISOString());
    ins.run('hof_00000000000000000000000002', null, fenna.id, 'The owner asks Fenna for a pricing table', new Date().toISOString());
    const r = await h.api('POST', '/api/v1/agents/adopt', { bank_principal_id: fenna.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] });
    expect(r.status).toBe(200);
    await h.worker.bank();
    const c = await h.mcp(r.body.key as string);
    const listed = text(await c.callTool({ name: 'tensorbank_handoffs', arguments: {} }));
    expect(listed).not.toContain('secret merger');
    expect(listed).toContain('pricing table');
  });

  it('QC1-3: an adoption whose owner session ended during the Bank lookup makes nothing', async () => {
    const fenna = await historicalAgent('Fenna');

    const { getPrincipal, NO_SESSION } = await import('../src/principals.js');
    const o = getPrincipal(h.sq.db, h.sq.ownerIdOrSystem())!;
    await expect(h.sq.adoptAgent(o, { bank_principal_id: fenna.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] }, { proof: NO_SESSION('fixture'), live: () => false })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(getPrincipal(h.sq.db, fenna.id)).toBeFalsy();
  });

  it('QC1-4: a removal that reaches the Bank before the adopted agent was ever projected still removes it', async () => {
    const old = await historicalAgent('Juno');
    const r = await fetch(`${bank.adminUrl}api/square/principals`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${bankKeys(key).ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 999, principals: [{ id: old.id, name: 'Juno', status: 'removed' }] }),
    });
    expect(r.status).toBe(200);
    expect((bank.db.prepare('SELECT removed_at FROM principals WHERE id = ?').get(old.id) as { removed_at: string | null }).removed_at).not.toBeNull();
  });

  it('QC1-5: two identical adoptions at once give one agent and one key', async () => {
    const fenna = await historicalAgent('Fenna');
    const body = { bank_principal_id: fenna.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] };
    const [a, b] = await Promise.all([h.api('POST', '/api/v1/agents/adopt', body), h.api('POST', '/api/v1/agents/adopt', body)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const keys = [a.body.key, b.body.key].filter(Boolean);
    expect(keys).toHaveLength(1);
    expect((h.sq.db.prepare('SELECT count(*) AS n FROM principals WHERE id = ?').get(fenna.id) as { n: number }).n).toBe(1);
  });
});

describe('cutover QC2-2: a Square closed for its cutover (TS_CUTOVER_CLOSED=1)', () => {
  it('lets agents read but not write, refuses A2A, and keeps the owner\'s screens', async () => {
    const old = await historicalAgent('Fenna');
    const closed = await harness({
      env: { TS_BANK_ADMIN_URL: bank.adminUrl, TS_BANK_MCP_URL: bank.mcpUrl, TS_CUTOVER_CLOSED: '1' },
      beforeOpen: (dir) => {
        fs.mkdirSync(path.join(dir, 'secrets'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(dir, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
      },
    });
    try {
      expect(closed.sq.config.cutoverClosed).toBe(true);
      const r = await closed.api('POST', '/api/v1/agents/adopt', { bank_principal_id: old.id, name: 'Fenna', vendor: 'anthropic', reachability: ['pull'] });
      expect(r.status).toBe(200);
      await closed.worker.bank();
      const c = await closed.mcp(r.body.key as string);
      expect(readOk(await c.callTool({ name: 'fetch', arguments: { id: old.save } }), 'Fenna found that Lantern raised its pricing')).toBe(true);
      const before = (bank.db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n;
      await expect(c.callTool({ name: 'tensorbank_save_memory', arguments: { title: 'Closed', content_md: 'Must not be saved.' } })).rejects.toThrow();
      expect((bank.db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n).toBe(before);
      const a2a = await fetch(`${closed.base}/a2a/agents/${old.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(a2a.status).toBe(503);
      // QC3-4: public mutations and MCP protocol mutations, not only tool calls.
      const pub = await fetch(`${closed.base}/api/public/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(pub.status).toBe(503);
      const ev = await fetch(`${closed.base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${String(r.body.key)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe', params: {} }),
      });
      expect(ev.status).toBe(503);
      // QC4-11: starting an app authorization writes a pending request even on GET/HEAD: refused while closed.
      for (const method of ['GET', 'HEAD']) {
        for (const p of ['/oauth/authorize', '/OAuth/Authorize', '/oauth/authorize/']) {
          const az = await fetch(`${closed.base}${p}?client_id=x&response_type=code`, { method, redirect: 'manual' });
          expect(az.status).toBe(503);
        }
      }
      expect((await closed.api('GET', '/api/v1/agents')).status).toBe(200);
    } finally {
      await closed.close();
    }
  });
});
