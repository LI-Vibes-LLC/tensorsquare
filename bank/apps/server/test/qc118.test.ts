import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { ingestBatch } from '../src/ingest.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};

describe('QC118', () => {
  it('a restore keeps Drive subfolder choices, GitHub categories and connector projects as they are now', async () => {
    const root = tmp('tb-qc118-');
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const now = new Date().toISOString();
    db.prepare("INSERT INTO drive_folders (folder_id, name, project, collect, updated_at) VALUES ('f1', 'Docs', 'Open', 1, ?)").run(now);
    db.prepare("INSERT INTO github_repos (repo, enabled, issues, pulls, project, added_at) VALUES ('o/r', 1, 1, 1, 'Open', ?)").run(now);
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    db.prepare("UPDATE drive_folders SET project = 'Private', subfolder_mode = 'only', subfolders = '[\"s1\"]' WHERE folder_id = 'f1'").run();
    db.prepare("UPDATE github_repos SET pulls = 0, project = 'Private' WHERE repo = 'o/r'").run();
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    applied.release();
    expect(db.prepare("SELECT project, subfolder_mode, subfolders FROM drive_folders WHERE folder_id = 'f1'").get()).toEqual({ project: 'Private', subfolder_mode: 'only', subfolders: '["s1"]' });
    expect(db.prepare("SELECT pulls, project FROM github_repos WHERE repo = 'o/r'").get()).toEqual({ pulls: 0, project: 'Private' });
    db.close();
  });

  it('a deleted item sent again is answered as deleted, with its tombstone', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc118-a-');
    config.backupsDir = tmp('tb-qc118-b-');
    const line = JSON.stringify({ source: 'codex', source_ref: 'gone', type: 'conversation', title: 'Talk', body_md: 'Private.' });
    const [first] = ingestBatch(db, config, line, 'pc');
    requestDeletion(db, [first!.record_id!]);
    purgeDeletions(db, config);
    expect(ingestBatch(db, config, line, 'pc')[0]).toMatchObject({ status: 'deleted', record_id: first!.record_id });
  });
});