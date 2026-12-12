import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { insertRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { getSetting, SETTING_KEYS } from '../src/settings.js';
import { PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC109 emergency restore', () => {
  it('stages without the live bank (restore:prepare) and the service start reconciles it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc109-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Kept', source: 'manual', bodyMd: 'In the backup.', originKind: 'owner' });
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    db.close();
    const stage = await stageRestore(null, config, backup.file, 'nightly', master.toString('base64'));
    expect(stage.ok).toBe(true);
    requestActivation(null, config, stage.id);
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    applied.release();
    expect(getSetting(db, SETTING_KEYS.pauseCollection)).toBe('1');
    expect((db.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(1);
    db.close();
  });
});