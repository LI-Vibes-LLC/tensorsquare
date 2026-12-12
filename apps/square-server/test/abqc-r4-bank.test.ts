import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// QC round ab4: QC-ab4-6 and QC-ab4-19 need the real TensorBank fork (its Square-mode pause and embedder).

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

describe('QC-ab4-6: the Bank’s lease runs by elapsed time, and a restart needs a fresh command', () => {
  it('twenty minutes pass while the wall clock is set back to four: paused', async () => {
    const { squarePaused, setSquarePaused } = await bankModule('square/pause.ts');
    const mono = performance.now();
    const wall = Date.now();
    setSquarePaused(bank.db, false, 1);
    expect(squarePaused(bank.db)).toBe(false);
    vi.spyOn(performance, 'now').mockReturnValue(mono + 20 * 60_000);
    vi.spyOn(Date, 'now').mockReturnValue(wall + 4 * 60_000);
    try {
      expect(squarePaused(bank.db)).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('the Bank process restarted: no lease until the Square’s next command, which it then asks for', async () => {
    const { setSquarePaused, squarePauseState } = await bankModule('square/pause.ts');
    setSquarePaused(bank.db, false, 2);
    // A new process: the module loaded afresh, the database as it was.
    vi.resetModules();
    const before = process.env.TB_SQUARE_MODE;
    process.env.TB_SQUARE_MODE = '1';
    try {
      const fresh = await bankModule('square/pause.ts');
      expect(fresh.squarePaused(bank.db)).toBe(true);
      expect(fresh.squarePauseState(bank.db)).toMatchObject({ paused: false, rev: 2, leased: false });
      fresh.setSquarePaused(bank.db, false, 3);
      expect(fresh.squarePaused(bank.db)).toBe(false);
    } finally {
      if (before === undefined) delete process.env.TB_SQUARE_MODE;
      else process.env.TB_SQUARE_MODE = before;
    }
    expect(typeof squarePauseState).toBe('function');
  });
});

describe('QC-ab4-19: only a Square-mode Bank uses the Square’s embedder', () => {
  it('TB_EMBED_URL set but Square mode off: the Bank keeps its own model', async () => {
    const { squareEmbedUrl } = await bankModule('square/embed.ts');
    expect(squareEmbedUrl({ TB_EMBED_URL: 'http://127.0.0.1:7777' })).toBeNull();
    expect(squareEmbedUrl({ TB_EMBED_URL: 'http://127.0.0.1:7777', TB_SQUARE_MODE: '1' })).toBe('http://127.0.0.1:7777');
  });
});
