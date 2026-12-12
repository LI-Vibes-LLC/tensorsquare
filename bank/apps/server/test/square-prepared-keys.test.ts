import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureBackupKey } from '../src/backup.js';
import { loadSealKey } from '../src/google/seal.js';
import { openDb } from '../src/db/db.js';

// TensorSquare fork (docs/fork-ledger.md), A2 (QC-a2-rc-4): in a Square's container (TB_SQUARE_MODE=1, TB_KEYS=prepared)
// the container made every key at its first start, so the Bank never makes one: its backup key is refused, not created.
// Plain TensorBank, and a Square's Bank outside the container, are unchanged.
describe('container mode: the Bank makes no key', () => {
  it('ensureBackupKey refuses to create one in container mode, and creates one otherwise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-prepared-'));
    expect(() => ensureBackupKey({ secretsDir: dir }, { TB_SQUARE_MODE: '1', TB_KEYS: 'prepared' })).toThrow(/^A key this Bank needs is missing \(backup\.key\)/);
    expect(fs.existsSync(path.join(dir, 'backup.key'))).toBe(false);
    expect(ensureBackupKey({ secretsDir: dir }, {}).length).toBe(32);
    expect(fs.existsSync(path.join(dir, 'backup.key'))).toBe(true);
  });

  it('the connector key is only ever loaded, never made (a missing one is refused, in any mode)', () => {
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-prepared-')), 'connectors.key');
    expect(() => loadSealKey(missing)).toThrow(/is missing/);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('after the first start (TB_DATABASES=existing in Square mode) a missing database is refused, never created (QC-a2-rc2-3)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mustexist-'));
    const file = path.join(dir, 'data', 'tensorbank.db');
    const saved = { mode: process.env.TB_SQUARE_MODE, dbs: process.env.TB_DATABASES };
    try {
      process.env.TB_SQUARE_MODE = '1';
      process.env.TB_DATABASES = 'existing';
      expect(() => openDb(file)).toThrow();
      expect(fs.existsSync(file)).toBe(false);
      delete process.env.TB_DATABASES;
      openDb(file).close(); // the first start makes it
      process.env.TB_DATABASES = 'existing';
      openDb(file).close(); // and later starts open it
    } finally {
      if (saved.mode === undefined) delete process.env.TB_SQUARE_MODE;
      else process.env.TB_SQUARE_MODE = saved.mode;
      if (saved.dbs === undefined) delete process.env.TB_DATABASES;
      else process.env.TB_DATABASES = saved.dbs;
    }
  });
});
