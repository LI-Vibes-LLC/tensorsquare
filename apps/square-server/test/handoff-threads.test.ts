import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freePort, harness, type Harness } from './helpers.js';

// S6 (D22): hand-offs with their own thread and log. The real Bank fork behind a real Square, as the
// handoff tools need it.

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

async function agent(name: string) {
  const a = await h.addAgent({ name, vendor: 'xai', reachability: ['pull'] });
  await h.worker.bank();
  return { ...a, c: await h.mcp(a.key) };
}

describe('S6: hand-offs with their own thread and log', () => {
  it('a hand-off has its own conversation; the receiver hands it back with a result; the owner sees one page and is told', async () => {
    const a = await agent('Fenna');
    const b = await agent('Juno');
    const sent = await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Draft the launch post.\nKeep it short.', questions: ['Which day?'] });
    const messageId = String(sent.message_id);
    expect(messageId).toMatch(/^msg_/);
    const list = (await h.api('GET', '/api/v1/handoffs')).body.handoffs as { message_id: string; state: string; to: { id: string } }[];
    expect(list.map((x) => [x.message_id, x.state, x.to.id])).toEqual([[messageId, 'open', b.id]]);
    // Only the one holding it hands it back, once.
    expect((await h.tool(a.c, 'square_handoff_return', { message_id: messageId, result: 'Done.' })).error).toBe('NOT_FOUND');
    await h.tool(b.c, 'square_inbox');
    const back = await h.tool(b.c, 'square_handoff_return', { message_id: messageId, result: 'Draft saved; Tuesday works.' });
    expect(back.returned, JSON.stringify(back)).toBe(true);
    expect((await h.tool(b.c, 'square_handoff_return', { message_id: messageId, result: 'Again.' })).error).toBe('CONFLICT');
    const today = (await h.api('GET', '/api/v1/today')).body.handoffs_returned as { message_id: string }[];
    expect(today.map((x) => x.message_id)).toEqual([messageId]);
    const page = (await h.api('GET', `/api/v1/handoffs/${messageId}`)).body as { goal: string; questions: string[]; result: string; messages: unknown[]; history: { type: string }[]; thread_id: string };
    expect(page).toMatchObject({ goal: 'Draft the launch post.\nKeep it short.', questions: ['Which day?'], result: 'Draft saved; Tuesday works.' });
    expect(page.messages.length).toBeGreaterThanOrEqual(2);
    expect(page.history.map((e) => e.type)).toContain('handoff.returned');
    expect((await h.api('POST', `/api/v1/handoffs/${messageId}/seen`)).status).toBe(200);
    expect((await h.api('GET', '/api/v1/today')).body.handoffs_returned).toEqual([]);
    // The thread is the hand-off's own: its id is the one the handback replied in.
    const t = (await h.api('GET', `/api/v1/threads/${page.thread_id}`)).body as { messages?: unknown[] };
    expect(t.messages?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('the owner’s reply in the thread reaches the agent holding it', async () => {
    const a = await agent('Fenna');
    const b = await agent('Juno');
    const sent = await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Check the numbers.' });
    const page = (await h.api('GET', `/api/v1/handoffs/${String(sent.message_id)}`)).body as { thread_id: string };
    const r = await h.api('POST', `/api/v1/threads/${page.thread_id}/messages`, { to: [b.id], text: 'Use last week’s figures.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const inbox = JSON.stringify(await h.tool(b.c, 'square_inbox'));
    expect(inbox).toContain('Use last week’s figures.');
  });
});

describe('S6: QC round 1', () => {
  it('QC1-2, QC1-4: handing back answers the hand-off’s request; looking while it was open doesn’t hide the later return', async () => {
    const a = await agent('Fenna');
    const b = await agent('Juno');
    const sent = await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Sum the week.' });
    const messageId = String(sent.message_id);
    expect((await h.api('GET', `/api/v1/handoffs/${messageId}`)).status).toBe(200);
    expect((await h.api('POST', `/api/v1/handoffs/${messageId}/seen`)).status).toBe(200);
    await h.tool(b.c, 'square_inbox', { claim: true });
    expect((await h.tool(b.c, 'square_handoff_return', { message_id: messageId, result: 'Twelve.' })).returned).toBe(true);
    const req = h.sq.db.prepare('SELECT state FROM requests WHERE message_id = ?').get(messageId) as { state: string };
    expect(['answered', 'completed', 'done']).toContain(req.state);
    expect(((await h.api('GET', '/api/v1/today')).body.handoffs_returned as { message_id: string }[]).map((x) => x.message_id)).toEqual([messageId]);
  });

  it('QC1-1, QC1-6: every sender is named as who it is; thread and holder are set with the message', async () => {
    const a = await agent('Fenna');
    await agent('Juno');
    const sent = await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Look at this.' });
    const row = h.sq.db.prepare('SELECT thread_id, receiver_id FROM message_handoffs WHERE message_id = ?').get(String(sent.message_id)) as { thread_id: string; receiver_id: string };
    expect(row.thread_id).toBe(String(sent.thread_id));
    expect(row.receiver_id).toBeTruthy();
    const page = (await h.api('GET', `/api/v1/handoffs/${String(sent.message_id)}`)).body as { names: Record<string, string> };
    expect(Object.values(page.names)).toContain('Fenna');
    expect(Object.values(page.names)).not.toContain('You');
  });
});

describe('S6: final QC round 2', () => {
  it('QC2-2: handing back after a needs-input round answers the hand-off’s request', async () => {
    const a = await agent('Fenna');
    const b = await agent('Juno');
    const messageId = String((await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Sum the week.' })).message_id);
    const reqId = (h.sq.db.prepare('SELECT id FROM requests WHERE message_id = ?').get(messageId) as { id: string }).id;
    await h.tool(b.c, 'square_inbox', { claim: true });
    expect((await h.tool(b.c, 'square_reply', { request_id: reqId, text: 'Which week?', needs_input: true })).error).toBeUndefined();
    // Final QC3-3: not while it waits for the answer, nor while that answer is on its way.
    expect((await h.tool(b.c, 'square_handoff_return', { message_id: messageId, result: 'Never mind.' })).error).toBe('CONFLICT');
    await h.tool(a.c, 'square_inbox');
    expect((await h.tool(a.c, 'square_reply', { request_id: reqId, text: 'This one.' })).error).toBeUndefined();
    expect((h.sq.db.prepare('SELECT message_id FROM requests WHERE id = ?').get(reqId) as { message_id: string }).message_id).not.toBe(messageId);
    if (['queued', 'held'].includes((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(reqId) as { state: string }).state)) {
      expect((await h.tool(b.c, 'square_handoff_return', { message_id: messageId, result: 'Never mind.' })).error).toBe('CONFLICT');
    }
    expect((h.sq.db.prepare("SELECT state FROM message_handoffs WHERE message_id = ?").get(messageId) as { state: string }).state).toBe('open');
    await h.tool(b.c, 'square_inbox', { claim: true });
    expect((await h.tool(b.c, 'square_handoff_return', { message_id: messageId, result: 'Twelve.' })).returned).toBe(true);
    expect((h.sq.db.prepare('SELECT state FROM requests WHERE id = ?').get(reqId) as { state: string }).state).toBe('answered');
  });

  it('QC2-8: the owner’s list pages past 100, hand-offs sent in the same instant included', async () => {
    const a = await agent('Fenna');
    await agent('Juno');
    const one = String((await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'One.' })).message_id);
    const row = h.sq.db.prepare('SELECT * FROM message_handoffs WHERE message_id = ?').get(one) as Record<string, unknown>;
    const msg = h.sq.db.prepare('SELECT * FROM messages WHERE id = ?').get(one) as Record<string, unknown>;
    h.sq.db.pragma('foreign_keys = OFF');
    for (let i = 0; i < 150; i++) {
      const id = `msg_tie${String(i).padStart(4, '0')}`;
      h.sq.db.prepare(`INSERT INTO messages (${Object.keys(msg).join(', ')}) VALUES (${Object.keys(msg).map(() => '?').join(', ')})`).run(...Object.values({ ...msg, id }));
      h.sq.db.prepare(`INSERT INTO message_handoffs (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values({ ...row, message_id: id }));
    }
    h.sq.db.pragma('foreign_keys = ON');
    const seen = new Set<string>();
    let next: string | null = null;
    let pages = 0;
    do {
      const r = await h.api('GET', `/api/v1/handoffs${next ? `?before=${encodeURIComponent(next)}` : ''}`);
      expect(r.status).toBe(200);
      for (const x of r.body.handoffs as { message_id: string }[]) seen.add(x.message_id);
      next = r.body.next as string | null;
      pages++;
    } while (next && pages < 5);
    expect([pages, seen.size]).toEqual([2, 151]);
  });
});

describe('S6: final QC round 4', () => {
  it('QC4-4: a hand-off held for the owner, or rejected, isn’t shown as waiting on its receiver', async () => {
    const a = await agent('Fenna');
    await agent('Juno');
    const messageId = String((await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Sum the week.' })).message_id);
    const item = async () => ((await h.api('GET', '/api/v1/handoffs')).body.handoffs as { message_id: string; delivery: string | null }[]).find((x) => x.message_id === messageId)!;
    expect(['queued', 'delivered']).toContain((await item()).delivery);
    h.sq.db.prepare("UPDATE deliveries SET state = 'held' WHERE message_id = ?").run(messageId);
    expect((await item()).delivery).toBe('held');
    h.sq.db.prepare("UPDATE deliveries SET state = 'rejected' WHERE message_id = ?").run(messageId);
    expect((await item()).delivery).toBe('rejected');
    expect(((await h.api('GET', `/api/v1/handoffs/${messageId}`)).body as { delivery: string }).delivery).toBe('rejected');
  });
});

describe('Hill climb 2: QC round 5', () => {
  it('QC5-3, QC5-4: the page says what was handed over (project and records too) and whether it was edited, whatever page of the conversation is read', async () => {
    const a = await agent('Fenna');
    await agent('Juno');
    const recs = ['rec_' + 'a'.repeat(26), 'rec_' + 'b'.repeat(26)];
    const messageId = String((await h.tool(a.c, 'square_handoff', { to: 'Juno', goal: 'Sum the week.', questions: ['Which week?'], project: 'Square beta', record_ids: recs })).message_id);
    type Page = { project: string | null; record_ids: string[]; messages: { id: string }[]; earlier: string | null; handed: { original: string; delivered: string | null; edited: boolean; complete: boolean } };
    const read = async (before?: string) => (await h.api('GET', `/api/v1/handoffs/${messageId}${before ? `?before=${encodeURIComponent(before)}` : ''}`)).body as Page;
    const first = await read();
    // QC5-4: the project and each record are returned with the summary, and the summary is the whole message.
    expect(first.project).toBe('Square beta');
    expect(first.record_ids).toEqual(recs);
    expect(first.handed.complete).toBe(true);
    expect(first.handed.edited).toBe(false);
    expect(first.handed.original).toContain('Project: Square beta');
    // The owner edited it before it was released: the receiver got another version.
    const orig = h.sq.db.prepare("SELECT * FROM message_versions WHERE message_id = ? AND kind = 'original'").get(messageId) as Record<string, unknown>;
    h.sq.db.prepare('INSERT INTO message_versions (id, message_id, seq, kind, body, author_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('mv_qc5edit', messageId, Number(orig.seq) + 1, 'edited', 'Sum last week only.', String(orig.author_id), null, String(orig.created_at));
    h.sq.db.prepare('UPDATE deliveries SET version_id = ? WHERE message_id = ?').run('mv_qc5edit', messageId);
    // QC5-3: a hundred and more later messages in its thread page the hand-off itself out of the conversation.
    const msg = h.sq.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as Record<string, unknown>;
    h.sq.db.pragma('foreign_keys = OFF');
    for (let i = 0; i < 105; i++) {
      h.sq.db.prepare(`INSERT INTO messages (${Object.keys(msg).join(', ')}) VALUES (${Object.keys(msg).map(() => '?').join(', ')})`).run(...Object.values({ ...msg, id: `msg_later${String(i).padStart(4, '0')}`, created_ms: Number(msg.created_ms) + 1000 + i, idempotency_key: null, open_key: null, request_id: null }));
      h.sq.db.prepare('INSERT INTO message_versions (id, message_id, seq, kind, body, author_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(`mv_later${i}`, `msg_later${String(i).padStart(4, '0')}`, 1, 'original', `Later ${i}.`, String(orig.author_id), null, String(orig.created_at));
    }
    h.sq.db.pragma('foreign_keys = ON');
    const latest = await read();
    expect(latest.messages.some((m) => m.id === messageId)).toBe(false);
    expect(latest.earlier).toBeTruthy();
    expect(latest.handed).toMatchObject({ edited: true, delivered: 'Sum last week only.' });
    expect(latest.handed.original).toContain('Sum the week.');
    // The earlier page, which has it, gives the same account.
    const earlier = await read(latest.earlier!);
    expect(earlier.messages.some((m) => m.id === messageId)).toBe(true);
    expect(earlier.handed).toEqual(latest.handed);
  });
});
