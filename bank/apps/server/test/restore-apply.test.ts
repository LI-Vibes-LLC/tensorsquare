import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { insertRecord } from '../src/records.js';
import { applyRestoreNow, requestActivation, stageRestore } from '../src/restore.js';
import { getSetting, SETTING_KEYS } from '../src/settings.js';
import { PLAYBOOKS_DIR } from './helpers.js';

// restore:apply (cli.ts): with the service stopped, a prepared restore (restore:prepare) is put in place and reconciled
// now, as the service's next start would do it, so a host restoring a lost bank, or a Square restoring its own, is done
// before anything serves.

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function prepared(opts: { keepLive: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-apply-'));
  dirs.push(root);
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  const db = openDb(config.dbFile);
  insertRecord(db, { kind: 'source', type: 'note', title: 'Kept', source: 'manual', bodyMd: 'In the backup.', originKind: 'owner' });
  const master = ensureBackupKey(config);
  const backup = await runBackup(db, config, 'test', master);
  db.close();
  if (!opts.keepLive) for (const suffix of ['', '-wal', '-shm']) fs.rmSync(config.dbFile + suffix, { force: true });
  const stage = await stageRestore(null, config, backup.file, 'nightly', master.toString('base64'));
  requestActivation(null, config, stage.id);
  return config;
}

describe('restore:apply', () => {
  it('onto an empty data folder (a lost bank): put in place and reconciled now, paused, every credential revoked', async () => {
    const config = await prepared({ keepLive: false });
    const report = applyRestoreNow(config);
    expect(report.records).toBeGreaterThan(0);
    const db = openDb(config.dbFile);
    try {
      expect((db.prepare("SELECT COUNT(*) AS n FROM records WHERE title = 'Kept'").get() as { n: number }).n).toBe(1);
      expect(getSetting(db, SETTING_KEYS.pauseAi)).toBe('1');
      expect(getSetting(db, SETTING_KEYS.pauseCollection)).toBe('1');
      expect(JSON.parse(getSetting(db, 'restore.last')!)).toMatchObject({ credentials: 'revoked' });
    } finally {
      db.close();
    }
  });

  it('nothing prepared: refused, nothing changed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-apply-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    expect(() => applyRestoreNow(config)).toThrow(/No restore is prepared/);
    expect(fs.existsSync(config.dbFile)).toBe(false);
  });

  it('applied once: a second call finds nothing prepared', async () => {
    const config = await prepared({ keepLive: true });
    applyRestoreNow(config);
    expect(() => applyRestoreNow(config)).toThrow(/No restore is prepared/);
  });
});
