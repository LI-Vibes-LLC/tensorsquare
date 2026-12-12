import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { syncBankPause } from '../src/bank/pause.js';
import { syncBankTimeZone } from '../src/bank/timezone.js';
import { setSetting } from '../src/db.js';
import { bankKeys } from '../src/bank/tokens.js';
import { shrink } from '../src/work/workbench.js';
import { GATEWAY_TOOLS } from '../src/mcp/server.js';
import { freePort, harness, type Harness } from './helpers.js';

// B18: TensorBank 0.7 inside the Square. The Bank is the real fork, in this process, in Square mode (as in bank.test.ts).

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
const history = () => h.sq.journal.list({ limit: 200 }).map((e: { type: string; payload: unknown }) => ({ type: e.type, payload: e.payload as Record<string, unknown> }));
const note = (title: string, originKind: string) => ({ kind: 'derived', type: 'memory', title, source: 'mcp', bodyMd: `${title}: a note for the test.`, originKind, originPrincipalId: null });

describe('B18: the gateway offers agents only the Bank tools a build reviewed', () => {
  it('no handoff tool, no voice tools; the reviewed ones and 0.7’s read-side ones', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const c = await h.mcp(a.key);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain('search');
    expect(names).toContain('tensorbank_handoffs');
    expect(names).toContain('tensorbank_ask_librarian');
    expect(names).not.toContain('tensorbank_handoff');
    expect(names.filter((n) => n.startsWith('tensorbank_voice'))).toEqual([]);
    // Every Bank tool offered is on the list: a new upstream tool is held back until a build adds it.
    expect(names.filter((n) => !n.startsWith('square_') && !GATEWAY_TOOLS.has(n))).toEqual([]);
  });

  it('the Bank itself refuses a handoff made by an agent in Square mode; the owner’s goes through', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.addAgent({ name: 'Sonnet', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const { createHandoff } = await bankModule('handoffs.ts');
    const { getPrincipal } = await bankModule('principals.ts');
    const sender = getPrincipal(bank.db, a.id);
    expect(sender).toBeTruthy();
    expect(() => createHandoff(bank.db, sender, { to: 'Sonnet', goal: 'Draft the launch plan for the spring release' })).toThrow(/through the Square/);
    const own = await h.api('POST', '/bank/api/handoffs', { to: 'Sonnet', goal: 'Draft the launch plan for the spring release' });
    expect(own.status).toBeLessThan(300);
  });
});

describe('B18: an agent never reads another agent’s save, imported or not', () => {
  it('an agent save whose author isn’t known here (a package import) is readable by no agent', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/policy`, everything)).status).toBe(200);
    const { insertRecord } = await bankModule('records.ts');
    const { readable } = await bankModule('memory.ts');
    const { getPrincipal } = await bankModule('principals.ts');
    const imported = insertRecord(bank.db, note('Another agent’s note', 'agent'));
    const owners = insertRecord(bank.db, note('The owner’s note', 'owner'));
    const p = getPrincipal(bank.db, a.id);
    expect(readable(bank.db, p, owners)).toBe(true);
    expect(readable(bank.db, p, imported)).toBe(false);
  });
});

describe('B18: the Bank’s new switches over what agents get pass the Square’s authority path', () => {
  it('letting bots read the newest brief widens (admitted first); back to accepted narrows (logged after)', async () => {
    expect((await h.api('PUT', '/bank/api/brief-settings', { bots_read: 'newest' })).status).toBe(200);
    expect(((await h.api('GET', '/bank/api/brief-settings')).body as { bots_read: string }).bots_read).toBe('newest');
    expect(history().some((e) => e.type === 'bank.authority_changing' && e.payload.kind === 'brief_bots_read' && e.payload.widens === true)).toBe(true);
    expect((await h.api('PUT', '/bank/api/brief-settings', { bots_read: 'accepted' })).status).toBe(200);
    expect(history().some((e) => e.type === 'bank.authority_changed' && e.payload.kind === 'brief_bots_read' && e.payload.widens === false)).toBe(true);
  });

  it('allowing an agent the Librarian widens; stop sharing a record narrows', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    expect((await h.api('PUT', `/bank/api/agents/${a.id}/librarian`, { enabled: true })).status).toBe(200);
    expect(history().some((e) => e.type === 'bank.authority_changing' && e.payload.kind === 'librarian' && e.payload.target === a.id)).toBe(true);
    const { insertRecord } = await bankModule('records.ts');
    const rec = insertRecord(bank.db, note('Private', 'owner'));
    expect((await h.api('POST', '/bank/api/access/stop-sharing', { principal_id: a.id, record_id: rec })).status).toBe(200);
    expect(history().some((e) => e.type === 'bank.authority_changed' && e.payload.kind === 'stop_sharing' && e.payload.record === rec)).toBe(true);
    // A subject that isn't an ID is refused before anything is recorded.
    expect((await h.api('POST', '/bank/api/access/stop-sharing', { principal_id: '../x', record_id: rec })).status).toBe(400);
  });

  it('work triggers and the guided first workflow are the Square’s', async () => {
    expect((await h.api('POST', '/bank/api/triggers', { kind: 'webhook' })).status).toBe(403);
    expect((await h.api('GET', '/bank/api/start')).status).toBe(403);
    expect((await h.api('POST', '/bank/api/start/page', { url: 'https://example.com' })).status).toBe(403);
    // What triggers there are can still be read.
    expect((await h.api('GET', '/bank/api/triggers')).status).toBe(200);
  });
});

describe('B18: the Square’s pause pauses the Bank’s AI work', () => {
  it('paused and resumed with the Square; an older command never undoes a newer one; a Bank ahead is passed', async () => {
    const { aiPaused } = await bankModule('settings.ts');
    const pause = await bankModule('square/pause.ts');
    // Before the Square's first command the Bank holds no lease: paused (end-to-end QC M2-11); that command gives one.
    expect(aiPaused(bank.db)).toBe(true);
    await syncBankPause(h.sq);
    expect(aiPaused(bank.db)).toBe(false);
    expect((await h.api('POST', '/api/v1/pause', { paused: true })).status).toBe(200);
    await syncBankPause(h.sq);
    expect(aiPaused(bank.db)).toBe(true);
    expect(await syncBankPause(h.sq)).toBe('unchanged');
    expect(pause.setSquarePaused(bank.db, false, 1).applied).toBe(false);
    expect(aiPaused(bank.db)).toBe(true);
    expect((await h.api('POST', '/api/v1/pause', { paused: false })).status).toBe(200);
    await syncBankPause(h.sq);
    expect(aiPaused(bank.db)).toBe(false);
    pause.setSquarePaused(bank.db, true, 500);
    expect(aiPaused(bank.db)).toBe(true);
    expect(await syncBankPause(h.sq)).toBe('sent');
    expect(aiPaused(bank.db)).toBe(false);
  });

  it('the Bank sends no wakes of its own in Square mode (pull still records its wait)', async () => {
    const { squareWakes } = await bankModule('square/wake.ts');
    const wake = await bankModule('wake.ts');
    try {
      expect(squareWakes({ TB_SQUARE_MODE: '1' })).toBe(true);
      const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
      await h.worker.bank();
      const mk = () => wake.newWake({ principal_id: a.id, connection: 'Fable', reason: 'test', schedule_id: null, run_id: null, pending: 0, by_task: {} });
      // A route that would send: never reached.
      let sent = 0;
      wake.registerWakeRoute({ kind: 'b18-probe', label: 'probe', qualification: 'untested', send: async () => (sent++, { outcome: 'delivered', status: 'HTTP 202', error: null, retry: false }) });
      const out = await wake.deliverWake(bank.db, mk(), { route: 'b18-probe', ref: null }, { sealKey: () => Buffer.alloc(32) });
      expect(out.outcome).toBe('cancelled');
      expect(sent).toBe(0);
      const pulled = await wake.deliverWake(bank.db, mk(), { route: 'pull', ref: null }, { sealKey: () => Buffer.alloc(32) });
      expect(pulled.outcome).toBe('not_sent');
    } finally {
      wake.setWakeDispatcher(null);
    }
  });
});

describe('QC67: the round after B18', () => {
  it('QC67-5: the Bank’s capture page keeps its opener; every other page stays isolated', async () => {
    expect((await fetch(`${h.base}/bank/capture`)).headers.get('cross-origin-opener-policy')).toBe('unsafe-none');
    expect((await fetch(`${h.base}/bank/library`)).headers.get('cross-origin-opener-policy')).toBe('same-origin');
  });

  it('QC67-4: a stored result shrunk for reading keeps every failed check (counted when not listed)', () => {
    const checks = [...Array.from({ length: 250 }, (_, i) => ({ name: `column ${i}`, status: 'passed', detail: 'ok' })), { name: 'total', status: 'failed', detail: 'the total doesn’t add up' }];
    const out = shrink({ checks }) as { checks: { name: string; status: string }[] };
    expect(out.checks.length).toBeLessThanOrEqual(100);
    expect(out.checks.some((c) => c.name === 'total' && c.status === 'failed')).toBe(true);
    // Other long lists are still cut to 200, said so.
    expect((shrink(Array.from({ length: 300 }, (_, i) => i)) as unknown[]).length).toBe(201);
  });

  it('QC67-2: on the Bank’s public listener only /mcp takes a body in Square mode', async () => {
    const r = await fetch(bank.mcpUrl.replace(/\/mcp$/, '/oauth/token'), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' });
    expect(r.status).toBe(404);
  });

  it('QC67-1: one package at a time, the owner’s only', async () => {
    const owner = bankKeys(key).ownerToken;
    const url = new URL('api/uploads/package', bank.adminUrl);
    // Without the owner token: refused before anything is read.
    expect((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'x' })).status).toBe(401);
    // A package still arriving holds the one slot: another package's work is told to wait.
    const slow = http.request(url, { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream', 'content-length': '1000000' } });
    slow.on('error', () => undefined);
    slow.write(Buffer.alloc(1000));
    await new Promise((r) => setTimeout(r, 200));
    const busy = await fetch(new URL('api/packages/abc/import', bank.adminUrl), { method: 'POST', headers: { authorization: `Bearer ${owner}` } });
    expect(busy.status).toBe(503);
    slow.destroy();
    await new Promise((r) => setTimeout(r, 200));
    const free = await fetch(new URL('api/packages/abc/import', bank.adminUrl), { method: 'POST', headers: { authorization: `Bearer ${owner}` } });
    expect(free.status).not.toBe(503);
  });
});

describe('QC68: the round after B19', () => {
  it('QC68-2: a resume still on its way when the owner pauses again is overtaken, never left to land last', async () => {
    const { aiPaused } = await bankModule('settings.ts');
    const pause = await bankModule('square/pause.ts');
    expect((await h.api('POST', '/api/v1/pause', { paused: true })).status).toBe(200);
    await syncBankPause(h.sq);
    const held = pause.squarePauseState(bank.db).rev;
    // A resume reserved (number held + 1) but not yet arrived, then the owner pauses again.
    setSetting(h.sq.db, 'bank_pause_rev', String(held + 1));
    setSetting(h.sq.db, 'bank_pause_sent', 'false');
    expect(await syncBankPause(h.sq)).toBe('sent');
    // The late resume lands now: refused, older than the pause that overtook it.
    expect(pause.setSquarePaused(bank.db, false, held + 1).applied).toBe(false);
    expect(aiPaused(bank.db)).toBe(true);
  });

  it('QC68-3: a package route spelled with a trailing slash or capitals is gated too, and the limits apply from the first request', async () => {
    const { PACKAGE_LIMITS } = await bankModule('package-format.ts');
    await fetch(new URL('api/session', bank.adminUrl));
    expect(PACKAGE_LIMITS.dataBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
    for (const p of ['api/uploads/package/', 'api/Uploads/Package', 'api/packages/abc/import/']) {
      expect((await fetch(new URL(p, bank.adminUrl), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'x' })).status).toBe(401);
    }
  });
});

describe('QC70: the owner’s time zone reaches the Bank, numbered', () => {
  it('QC70-12: the Bank takes the newest zone and never an older one', async () => {
    const tz = await bankModule('square/timezone.ts');
    const { bankTimeZone } = await bankModule('scheduler.ts');
    expect((await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'Europe/London' })).status).toBe(200);
    await syncBankTimeZone(h.sq);
    expect(bankTimeZone(bank.db)).toBe('Europe/London');
    expect((await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'America/New_York' })).status).toBe(200);
    await syncBankTimeZone(h.sq);
    expect(bankTimeZone(bank.db)).toBe('America/New_York');
    // The first command, arriving late: refused.
    expect(tz.setSquareTimeZone(bank.db, 'Europe/London', 1).applied).toBe(false);
    expect(bankTimeZone(bank.db)).toBe('America/New_York');
  });
});

describe('QC71: the round after QC70', () => {
  it('QC71-3: a switch whose session ended while the Bank was read is refused, not sent', async () => {
    const admin = h.sq.bank!.admin.bind(h.sq.bank!);
    const spy = vi.spyOn(h.sq.bank!, 'admin').mockImplementation(async (method: string, p: string, ...rest: unknown[]) => {
      const r = await (admin as (...a: unknown[]) => Promise<unknown>)(method, p, ...rest);
      if (method === 'GET' && p === '/brief-settings') h.sq.db.prepare('DELETE FROM sessions').run();
      return r as Awaited<ReturnType<typeof admin>>;
    });
    try {
      expect((await h.api('PUT', '/bank/api/brief-settings', { bots_read: 'newest' })).status).toBe(401);
    } finally {
      spy.mockRestore();
    }
    expect(((await h.sq.bank!.admin('GET', '/brief-settings')).body as { bots_read: string }).bots_read).not.toBe('newest');
    expect(history().some((e) => e.type === 'bank.authority_changing' && e.payload.kind === 'brief_bots_read')).toBe(false);
  });

  it('QC71-5: a Bank holding a later number with another zone is given the owner’s, numbered above it', async () => {
    const tz = await bankModule('square/timezone.ts');
    const { bankTimeZone } = await bankModule('scheduler.ts');
    expect((await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'Europe/London' })).status).toBe(200);
    await syncBankTimeZone(h.sq);
    // A Bank kept past a restore of an older Square.
    expect(tz.setSquareTimeZone(bank.db, 'Asia/Tokyo', 10).applied).toBe(true);
    expect(await syncBankTimeZone(h.sq)).toBe('sent');
    expect(bankTimeZone(bank.db)).toBe('Europe/London');
    expect(tz.squareTimeZoneState(bank.db).rev).toBe(11);
    expect(await syncBankTimeZone(h.sq)).toBe('unchanged');
  });

  it('QC71-7: one export import at a time, its allowance held while it runs', async () => {
    const owner = bankKeys(key).ownerToken;
    const url = new URL('api/uploads/chatgpt-export?name=export.zip', bank.adminUrl);
    const slow = http.request(url, { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream', 'content-length': '1000000' } });
    slow.on('error', () => undefined);
    slow.write(Buffer.alloc(1000));
    await new Promise((r) => setTimeout(r, 200));
    const busy = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream' }, body: 'x' });
    expect(busy.status).toBe(503);
    slow.destroy();
    await new Promise((r) => setTimeout(r, 200));
    const free = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream' }, body: 'x' });
    expect(free.status).not.toBe(503);
  });
});

describe('QC72: export imports however their path is spelled', () => {
  it('QC72-1: a trailing slash or capitals take the same one slot', async () => {
    const owner = bankKeys(key).ownerToken;
    const slow = http.request(new URL('api/uploads/chatgpt-export?name=export.zip', bank.adminUrl), { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream', 'content-length': '1000000' } });
    slow.on('error', () => undefined);
    slow.write(Buffer.alloc(1000));
    await new Promise((r) => setTimeout(r, 200));
    for (const spelling of ['api/uploads/chatgpt-export/?name=x.zip', 'api/uploads/ChatGPT-Export?name=x.zip']) {
      const r = await fetch(new URL(spelling, bank.adminUrl), { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream' }, body: 'x' });
      expect(r.status).toBe(503);
    }
    slow.destroy();
  });
});

describe('QC73: the Bank in a Square, after QC72', () => {
  it('QC73-2: a Bank answer that comes after a sign-out is not passed on', async () => {
    const slow = http.createServer((_req, res) => {
      setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"records":["private"]}'), 300);
    });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    const was = h.sq.bank!.config.adminUrl;
    (h.sq.bank!.config as { adminUrl: string }).adminUrl = `http://127.0.0.1:${(slow.address() as { port: number }).port}`;
    try {
      const r = h.api('GET', '/bank/api/records?q=private');
      await new Promise((res) => setTimeout(res, 100));
      h.sq.db.prepare('DELETE FROM sessions').run();
      const out = await r;
      expect(out.status).toBe(401);
      expect(JSON.stringify(out.body)).not.toContain('private');
    } finally {
      (h.sq.bank!.config as { adminUrl: string }).adminUrl = was;
      await new Promise((r) => slow.close(r));
    }
  });

  it('QC73-3: a file over 16 MB is refused in Square mode before it is read', async () => {
    const owner = bankKeys(key).ownerToken;
    const status = await new Promise<number>((resolve) => {
      const req = http.request(new URL('api/uploads/file?name=page.html', bank.adminUrl), { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream', 'content-length': String(17 * 1024 * 1024) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => resolve(-1));
      req.write(Buffer.alloc(1000));
    });
    expect(status).toBe(413);
  });
});

describe('QC74: the Bank in a Square, after QC73', () => {
  it('QC74-3: a switch’s answer from the Bank goes nowhere once its session has ended', async () => {
    const raw = h.sq.bank!.adminRaw.bind(h.sq.bank!);
    const spy = vi.spyOn(h.sq.bank!, 'adminRaw').mockImplementation(async (...a: Parameters<typeof raw>) => {
      const out = await raw(...a);
      h.sq.db.prepare('DELETE FROM sessions').run();
      return out;
    });
    try {
      const r = await h.api('PUT', '/bank/api/brief-settings', { bots_read: 'accepted' });
      expect(r.status).toBe(401);
      expect(r.body.bots_read).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('QC74-2: a .docx’s document part is held to 8 MB in Square mode from the first request', async () => {
    const { EXTRACT_LIMITS } = await bankModule('uploads/extract.ts');
    await fetch(new URL('api/session', bank.adminUrl));
    expect(EXTRACT_LIMITS.docxXmlBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  });
});

describe('QC75: answers and allowances after QC74', () => {
  it('QC75-3: an owner answer that comes after a sign-out goes nowhere; signing out still answers', async () => {
    const counts = h.sq.ownerCounts.bind(h.sq);
    const spy = vi.spyOn(h.sq, 'ownerCounts').mockImplementation(() => {
      const out = counts();
      h.sq.db.prepare('DELETE FROM sessions').run();
      return out;
    });
    try {
      const r = await h.api('GET', '/api/v1/counts');
      expect(r.status).toBe(401);
      expect(r.body.held).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('QC75-3: signing out (the Square’s or the Bank app’s) still answers it was done', async () => {
    expect((await h.api('DELETE', '/bank/api/session')).status).toBe(200);
    const again = await harness();
    try {
      expect((await again.api('DELETE', '/api/v1/session')).status).toBe(200);
    } finally {
      await again.close();
    }
  });

  it('QC75-1: a file’s allowance is given back once its route has answered (one after another, each accepted)', async () => {
    const owner = bankKeys(key).ownerToken;
    for (let i = 0; i < 3; i++) {
      const r = await fetch(new URL(`api/uploads/file?name=note-${i}.txt`, bank.adminUrl), { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/octet-stream' }, body: `A note, number ${i}.` });
      expect(r.status).not.toBe(503);
    }
  });
});

describe('QC78: the Bank in a Square, after B24', () => {
  it('QC78-1: a memory policy edited from an older one is refused, nothing recorded, and the newer one kept', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    const opened = (await h.api('GET', `/bank/api/agents/${a.id}`)).body as { policy: { read: Record<string, unknown>; write: Record<string, unknown> }; policy_rev: string };
    expect(opened.policy_rev).toMatch(/^[0-9a-f]{16}$/);
    // One tab adds a denial, from the policy it opened.
    const denied = { ...opened.policy, read: { ...opened.policy.read, deny: [{ field: 'tag', value: 'health' }] } };
    const first = await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: denied, expected_rev: opened.policy_rev });
    expect(first.status).toBe(200);
    const events = () => history().filter((e) => e.payload.kind === 'memory_policy').length;
    const before = events();
    // The older tab changes only its save project, from the policy it opened: refused, the denial stays.
    const stale = { ...opened.policy, write: { ...opened.policy.write, project: 'Elsewhere' } };
    const second = await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: stale, expected_rev: opened.policy_rev });
    expect(second.status).toBe(409);
    expect((second.body as { error: string }).error).toBe('conflict');
    expect(events()).toBe(before);
    const now = (await h.api('GET', `/bank/api/agents/${a.id}`)).body as { policy: { read: { deny: { value: string }[] }; write: { project: string } }; policy_rev: string };
    expect(now.policy.read.deny.map((r) => r.value)).toEqual(['health']);
    expect(now.policy.write.project).not.toBe('Elsewhere');
    // Reloaded and made again, it saves.
    const again = await h.api('PUT', `/bank/api/agents/${a.id}/policy`, { policy: { ...now.policy, write: { ...now.policy.write, project: 'Elsewhere' } }, expected_rev: now.policy_rev });
    expect(again.status).toBe(200);
  });

  it('QC78-2: the Bank’s time zone is the Square’s: a change to it is refused; quiet hours, with the zone unchanged or left out, pass', async () => {
    const { bankTimeZone } = await bankModule('scheduler.ts');
    expect((await h.api('PUT', '/api/v1/schedule-settings', { time_zone: 'Europe/London' })).status).toBe(200);
    await syncBankTimeZone(h.sq);
    const changed = await h.api('PUT', '/bank/api/schedule-settings', { time_zone: 'Asia/Tokyo', quiet: null });
    expect(changed.status).toBe(403);
    expect((changed.body as { error: string }).error).toBe('square_owned');
    expect(bankTimeZone(bank.db)).toBe('Europe/London');
    const quiet = { start: '23:00', end: '06:00' };
    const same = await h.api('PUT', '/bank/api/schedule-settings', { time_zone: 'Europe/London', quiet });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ time_zone: 'Europe/London', quiet });
    const without = await h.api('PUT', '/bank/api/schedule-settings', { quiet: null });
    expect(without.status).toBe(200);
    expect(without.body).toMatchObject({ time_zone: 'Europe/London', quiet: null });
  });

  it('QC78-3: every lifecycle action the Bank’s Agents screen offered is refused (in a Square they are links to its Agents)', async () => {
    const a = await h.addAgent({ name: 'Fable', vendor: 'anthropic', reachability: ['pull'] });
    await h.worker.bank();
    for (const [method, p] of [
      ['POST', '/agents'],
      ['POST', '/agents/onboard'],
      ['POST', `/agents/${a.id}/connect`],
      ['POST', `/agents/${a.id}/sub-bots`],
      ['POST', `/connections/${a.id}/status`],
      ['DELETE', `/agents/${a.id}`],
    ] as const) {
      expect((await h.api(method, `/bank/api${p}`, method === 'DELETE' ? undefined : { name: 'Grok', status: 'disabled' })).status, `${method} ${p}`).toBe(403);
    }
    // What it may read and save, its brief and its index stay the Bank's own.
    expect((await h.api('GET', `/bank/api/agents/${a.id}`)).status).toBe(200);
  });
});
