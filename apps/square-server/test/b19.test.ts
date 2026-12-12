import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handoffFromMessage, handoffMessage } from '../src/handoffs.js';
import { freePort, harness, type Harness } from './helpers.js';

// B19: handoffs between agents, carried by the Square (handoffs.ts) and made in its Bank (bank/.../square/handoffs.ts).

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
  // One at a time, in the order the Bank's main.ts loads them (bank.test.ts).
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

const everything = { policy: { read: { everything: true, team: true, allow: [], deny: [] }, write: { project: 'Agent inbox', perHour: 10 } } };
type Held = { message_id: string; versions: { id: string; body: string }[] };
const held = async () => (await h.api('GET', '/api/v1/held')).body.items as Held[];

async function twoAgents() {
  const fable = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
  const sonnet = await h.addAgent({ name: 'Sonnet', vendor: 'anthropic', reachability: ['pull'] });
  await h.worker.bank();
  for (const a of [fable, sonnet]) expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, everything)).status).toBe(200);
  const { insertRecord } = await bankModule('records.ts');
  const note = (title: string) => insertRecord(bank.db, { kind: 'derived', type: 'memory', title, source: 'mcp', bodyMd: `${title}: what was decided about the spring launch.`, originKind: 'owner', originPrincipalId: null });
  return { fable, sonnet, recA: note('Launch decisions'), recB: note('Pricing notes') };
}

describe('B19: the message a handoff goes as', () => {
  it('says the goal, the questions and the records; read back from the delivered words, records only those named and still listed', () => {
    const a = 'rec_' + 'a'.repeat(26);
    const b = 'rec_' + 'b'.repeat(26);
    const text = handoffMessage('Draft the launch plan', ['Which date?', 'Who signs off?'], [a, b]);
    expect(text).toBe(`Draft the launch plan\n\nOpen questions:\n- Which date?\n- Who signs off?\n\nRecords handed over: ${a}, ${b}`);
    expect(handoffFromMessage(text, [a, b])).toEqual({ goal: 'Draft the launch plan', questions: ['Which date?', 'Who signs off?'], record_ids: [a, b], project: null });
    // The owner took one record out and added one the sender didn't name: only the first stays.
    const c = 'rec_' + 'c'.repeat(26);
    expect(handoffFromMessage(`Draft it by Friday (see ${c})\n\nRecords handed over: ${a}, ${c}`, [a, b])).toEqual({ goal: 'Draft it by Friday (see [record])', questions: [], record_ids: [a], project: null });
  });
});

describe('B19: handoffs between agents pass the Square', () => {
  it('held for the owner, delivered as allowed, opened by the receiver, read from the Bank under its own access', async () => {
    const { fable, sonnet, recA, recB } = await twoAgents();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'hold' });
    const f = await h.mcp(fable.key);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Draft the launch plan from what was decided', questions: ['Which date?'], record_ids: [recA, recB], project: 'Launch' });
    expect(sent.error).toBeUndefined();
    expect((sent.deliveries as { state: string }[])[0]!.state).toBe('held');
    const s = await h.mcp(sonnet.key);
    // Nothing reaches the receiver, nor can it be opened, before the owner allows it.
    expect((await h.tool(s, 'square_inbox')).items).toEqual([]);
    expect((await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).error).toBe('NOT_FOUND');
    // The owner hands over only the first record.
    const [item] = await held();
    const edited = item!.versions[0]!.body.replace(`, ${recB}`, '');
    expect((await h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: item!.versions[0]!.id, text: edited })).status).toBe(200);
    const inbox = (await h.tool(s, 'square_inbox')).items as { message_id: string; handoff: boolean }[];
    expect(inbox[0]!.handoff).toBe(true);
    const opened = (await h.tool(s, 'square_handoff_open', { message_id: inbox[0]!.message_id })).handoff as { handoff_id: string; records: number };
    expect(opened.records).toBe(1);
    // Opening again finds the same handoff.
    expect(((await h.tool(s, 'square_handoff_open', { message_id: inbox[0]!.message_id })).handoff as { handoff_id: string }).handoff_id).toBe(opened.handoff_id);
    const pack = JSON.stringify(await s.callTool({ name: 'tensorbank_handoffs', arguments: { handoff_id: opened.handoff_id } }));
    expect(pack).toContain('Draft the launch plan');
    expect(pack).toContain(recA);
    expect(pack).not.toContain(recB);
    expect(h.sq.journal.list({ limit: 200 }).some((e: { type: string }) => e.type === 'handoff.opened')).toBe(true);
  });

  it('only its receiver opens it; record ids belong in record_ids; an agent still can’t make one in the Bank itself', async () => {
    const { fable, sonnet, recA } = await twoAgents();
    const grok = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'] });
    await h.worker.bank();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    expect((await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: `Use ${recA} for this` })).error).toBe('INVALID_REQUEST');
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Summarise the decisions for the team', record_ids: [recA] });
    expect((sent.deliveries as { state: string }[])[0]!.state).not.toBe('held');
    const s = await h.mcp(sonnet.key);
    // Not opened before the receiver has the message (read in its inbox).
    expect((await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).error).toBe('NOT_FOUND');
    expect(((await h.tool(s, 'square_inbox')).items as unknown[]).length).toBe(1);
    const g = await h.mcp(grok.key);
    expect((await h.tool(g, 'square_handoff_open', { message_id: sent.message_id as string })).error).toBe('NOT_FOUND');
    // The sender can't open its own.
    expect((await h.tool(f, 'square_handoff_open', { message_id: sent.message_id as string })).error).toBe('NOT_FOUND');
    expect((await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).error).toBeUndefined();
    // The Bank tool that would hand over directly is still not offered.
    expect((await f.listTools()).tools.map((t) => t.name)).not.toContain('tensorbank_handoff');
  });

  it('a record the sender may not read is left out, and counted', async () => {
    const { fable, sonnet, recA, recB } = await twoAgents();
    // Fable may no longer read the second record.
    expect((await h.api('POST', '/bank/api/access/stop-sharing', { principal_id: fable.id, record_id: recB })).status).toBe(200);
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Summarise the decisions for the team', record_ids: [recA, recB] });
    const s = await h.mcp(sonnet.key);
    await h.tool(s, 'square_inbox');
    const opened = (await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).handoff as { handoff_id: string; left_out: number };
    expect(opened.left_out).toBe(1);
    const pack = JSON.stringify(await s.callTool({ name: 'tensorbank_handoffs', arguments: { handoff_id: opened.handoff_id } }));
    expect(pack).toContain(recA);
    expect(pack).not.toContain(recB);
  });
});

describe('QC68: handoffs carry only what the owner allowed', () => {
  it('QC68-1, QC68-5: the project is in the message; what the owner takes out (project, records) is not handed over, nor offered back as support', async () => {
    const { fable, sonnet, recA, recB } = await twoAgents();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'hold' });
    const f = await h.mcp(fable.key);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Draft the launch plan from what was decided', record_ids: [recA, recB], project: 'Secret codename Bluebird' });
    const [item] = await held();
    expect(item!.versions[0]!.body).toContain('Project: Secret codename Bluebird');
    const edited = item!.versions[0]!.body.replace('Project: Secret codename Bluebird\n', '').replace(`, ${recB}`, '');
    await h.api('POST', `/api/v1/held/${item!.message_id}/release`, { version_id: item!.versions[0]!.id, text: edited });
    const s = await h.mcp(sonnet.key);
    await h.tool(s, 'square_inbox');
    const opened = (await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).handoff as { handoff_id: string };
    const row = bank.db.prepare('SELECT project FROM handoffs WHERE id = ?').get(opened.handoff_id) as { project: string | null };
    expect(row.project).toBeNull();
    expect(bank.db.prepare('SELECT record_id FROM square_handoff_exclusions WHERE handoff_id = ?').all(opened.handoff_id)).toEqual([{ record_id: recB }]);
    const pack = JSON.stringify(await s.callTool({ name: 'tensorbank_handoffs', arguments: { handoff_id: opened.handoff_id } }));
    expect(pack).not.toContain('Bluebird');
    expect(pack).not.toContain(recB);
  });

  it('QC68-6: once the receiver may no longer read the message, it can’t read the handoff in the Bank either', async () => {
    const { fable, sonnet, recA } = await twoAgents();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Summarise the decisions for the team', record_ids: [recA] });
    const s = await h.mcp(sonnet.key);
    await h.tool(s, 'square_inbox');
    const opened = (await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).handoff as { handoff_id: string };
    expect(JSON.stringify(await s.callTool({ name: 'tensorbank_handoffs', arguments: {} }))).toContain(opened.handoff_id);
    await h.api('PATCH', `/api/v1/agents/${sonnet.id}`, { rules_rev: await h.rulesRev(sonnet.id), rules: [{ effect: 'allow', action: 'message.ask', target: '*' }, { effect: 'deny', action: 'tag:read', target: '*' }] });
    const s2 = await h.mcp(sonnet.key);
    const read = (await s2.callTool({ name: 'tensorbank_handoffs', arguments: { handoff_id: opened.handoff_id } })) as { isError?: boolean; content: { text: string }[] };
    expect(read.isError).toBe(true);
    expect(JSON.stringify(read)).not.toContain('Summarise the decisions');
    expect(JSON.stringify(await s2.callTool({ name: 'tensorbank_handoffs', arguments: {} }))).not.toContain(opened.handoff_id);
  });

  it('QC68-7: the handoff row is written with its message', async () => {
    const { fable, sonnet, recA } = await twoAgents();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Summarise the decisions', record_ids: [recA] });
    expect(h.sq.db.prepare('SELECT record_ids FROM message_handoffs WHERE message_id = ?').get(sent.message_id)).toEqual({ record_ids: JSON.stringify([recA]) });
  });
});

describe('QC69: handoffs after B19’s second review', () => {
  it('QC69-1: which handoffs the Square carried is the Bank’s record, not only its own', async () => {
    const { fable, sonnet, recA } = await twoAgents();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'pass_through' });
    const f = await h.mcp(fable.key);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Summarise the decisions for the team', record_ids: [recA] });
    const s = await h.mcp(sonnet.key);
    await h.tool(s, 'square_inbox');
    const opened = (await h.tool(s, 'square_handoff_open', { message_id: sent.message_id as string })).handoff as { handoff_id: string };
    // The Square's own note of it lost (an answer that never came back, an older Square): still checked.
    h.sq.db.prepare('DELETE FROM handoff_opens').run();
    await h.api('PATCH', `/api/v1/agents/${sonnet.id}`, { rules_rev: await h.rulesRev(sonnet.id), rules: [{ effect: 'allow', action: 'message.ask', target: '*' }, { effect: 'deny', action: 'tag:read', target: '*' }] });
    const s2 = await h.mcp(sonnet.key);
    const read = (await s2.callTool({ name: 'tensorbank_handoffs', arguments: { handoff_id: opened.handoff_id } })) as { isError?: boolean };
    expect(read.isError).toBe(true);
    const list = JSON.stringify(await s2.callTool({ name: 'tensorbank_handoffs', arguments: {} }));
    expect(list).not.toContain(opened.handoff_id);
    expect(list).not.toContain('next_before":"');
  });

  it('QC69-2: a project with a credential leaves none beside the message', async () => {
    const { fable, sonnet } = await twoAgents();
    await h.api('PUT', '/api/v1/mediation', { from_id: fable.id, to_id: sonnet.id, mode: 'hold' });
    const f = await h.mcp(fable.key);
    const key = 'sk-proj-' + 'a1b2c3d4e5'.repeat(4);
    const sent = await h.tool(f, 'square_handoff', { to: 'Sonnet', goal: 'Summarise the decisions', project: key });
    expect(JSON.stringify(h.sq.db.prepare('SELECT * FROM message_handoffs WHERE message_id = ?').get(sent.message_id))).not.toContain(key);
  });
});
