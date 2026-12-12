import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncBankPause } from '../src/bank/pause.js';
import { freePort, harness, type Harness } from './helpers.js';

// End-to-end QC sweep, round 1: the items that need the real TensorBank fork beside the Square (M1-9, M1-11).

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));

let h: Harness;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let bank: { db: any; close: () => Promise<void> };

beforeEach(async () => {
  const key = randomBytes(32);
  const { loadConfig: bankConfig } = await bankModule('config.ts');
  const { openDb: bankDb } = await bankModule('db/db.ts');
  const { createAdminApp } = await bankModule('admin/app.ts');
  const { createPublicApp } = await bankModule('app.ts');
  const { OAuthService } = await bankModule('auth/oauth.ts');
  (await bankModule('square/mode.ts')).setSquareMode(key);
  const [pub, admin] = [await freePort(), await freePort()];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-bank-'));
  const config = bankConfig({ TB_PUBLIC_URL: `http://127.0.0.1:${pub}`, TB_PUBLIC_PORT: String(pub), TB_ADMIN_PORT: String(admin), TB_DATA_DIR: dir, TB_VECTORS: 'off', TB_PLAYBOOKS_DIR: path.resolve(BANK_SRC, '../../../playbooks') });
  config.dbFile = ':memory:';
  const db = bankDb(config.dbFile);
  const deps = { config, db, oauth: new OAuthService(db, config) };
  const servers: Server[] = [createAdminApp(deps).listen(admin, '127.0.0.1'), createPublicApp(deps).listen(pub, '127.0.0.1')];
  await Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))));
  bank = {
    db,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  h = await harness({
    env: { TS_HALL: 'on', TS_BANK_ADMIN_URL: `http://127.0.0.1:${admin}/`, TS_BANK_MCP_URL: `http://127.0.0.1:${pub}/mcp` },
    beforeOpen: (d) => {
      fs.mkdirSync(path.join(d, 'secrets'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(d, 'secrets', 'bank.key'), key.toString('base64url'), { mode: 0o600 });
    },
  });
});

afterEach(async () => {
  await h?.close();
  await bank.close();
});

describe('M1-9: a pause the Bank never heard of stops its AI work anyway', () => {
  it('the Square’s “not paused” is a lease: renewed while the Square can reach the Bank, and paused once it lapses', async () => {
    const { squarePaused, squarePauseState } = await bankModule('square/pause.ts');
    await syncBankPause(h.sq);
    const first = squarePauseState(bank.db);
    expect(squarePaused(bank.db)).toBe(false);
    // Nothing heard from the Square for longer than the lease: the Bank takes it as paused (no new AI work).
    expect(squarePaused(bank.db, Date.now() + 16 * 60_000)).toBe(true);
    // The Square renews it on its passes, before it lapses, though nothing changed.
    h.clock.advance(6 * 60_000);
    await syncBankPause(h.sq);
    expect(squarePauseState(bank.db).rev).toBeGreaterThan(first.rev);
    expect(squarePaused(bank.db)).toBe(false);
  });
});

describe('M1-11: an agent in a test run takes no TensorBank work through the gateway', () => {
  it('tensorbank_next_work (it hands work out, whatever its hint says) is refused while contained', async () => {
    const a = await h.addAgent({ name: 'Grok', vendor: 'xai', reachability: ['pull'], role: 'assistant' });
    await h.worker.bank();
    h.sq.db.prepare("INSERT INTO hall_bench_threads (thread_id, role, ref_id, open, max_turns, deadline_ms) VALUES ('thr_bench', 'run', 'hrn_x', 1, 15, ?)").run(h.sq.now() + 3_600_000);
    h.sq.db.prepare("INSERT INTO hall_bench_members (thread_id, principal_id) VALUES ('thr_bench', ?)").run(a.id);
    const m = await h.mcp(a.key);
    const tools = (await m.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('tensorbank_next_work');
    const r = await h.tool(m, 'tensorbank_next_work', { task: 'auto' });
    expect([r.error, String(r.message)]).toEqual(['FORBIDDEN', expect.stringMatching(/test run/)]);
  });
});
