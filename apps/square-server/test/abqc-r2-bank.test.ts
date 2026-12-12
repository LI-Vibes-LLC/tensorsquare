import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// End-to-end QC sweep, round 2: M2-11 needs the real TensorBank fork (its Square-mode pause).

const BANK_SRC = path.resolve(import.meta.dirname, '../../../bank/apps/server/src');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bankModule = (file: string): Promise<any> => import(path.join(BANK_SRC, file));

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
  const { freePort } = await import('./helpers.js');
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
});

afterEach(async () => {
  await bank.close();
});

describe('M2-11: a Square-mode Bank does AI work only on a current lease from its Square', () => {
  it('never heard from its Square: paused; a state from before the lease (no time): paused until the next command', async () => {
    const { squarePaused, setSquarePaused } = await bankModule('square/pause.ts');
    expect(squarePaused(bank.db)).toBe(true);
    // An upgraded Bank: "not paused" applied before leases existed (no time recorded).
    const put = bank.db.prepare('INSERT INTO square_state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
    put.run('square_paused', '0');
    put.run('square_paused_rev', '3');
    expect(squarePaused(bank.db)).toBe(true);
    // The Square's next command: a current lease.
    setSquarePaused(bank.db, false, 4);
    expect(squarePaused(bank.db)).toBe(false);
  });
});
