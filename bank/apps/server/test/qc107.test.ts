import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { buildContextPack } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { DELETION_LIMITS, purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC107 restore', () => {
  it("keeps how a record's project was set, and falls back when the earlier bank fails part-way", async () => {
    const root = tmp('tb-qc107-');
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', project: 'Private' });
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    db.prepare("UPDATE records SET project_owner_set = 1, source_project = 'Open' WHERE id = ?").run(rec);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    applied.release();
    expect((db.prepare('SELECT project_owner_set, source_project FROM records WHERE id = ?').get(rec) as { project_owner_set: number; source_project: string }).project_owner_set).toBe(1);
    db.close();
  });
});

describe('QC107 deletion', () => {
  it('a deletion whose purge kept failing is tried again daily, and at once when asked again', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc107-a-');
    config.backupsDir = tmp('tb-qc107-b-');
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Gone', source: 'manual', bodyMd: 'Gone.', originKind: 'owner' });
    requestDeletion(db, [id]);
    db.prepare("UPDATE deletions SET status = 'failed', attempts = ?, attempted_at = ? WHERE record_id = ?").run(DELETION_LIMITS.attempts, new Date().toISOString(), id);
    expect(purgeDeletions(db, config).done).toBe(0); // tried recently
    requestDeletion(db, [id]); // asked again
    expect(purgeDeletions(db, config).done).toBe(1);
    expect(getRecord(db, id)!.lifecycle_state).toBe('deleted');
  });
});

describe('QC107 as-of and context', () => {
  it('as-of exclusions are judged on the text of that date, not on words added since', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch plan.', originKind: 'owner', sourceCreatedAt: ago(10) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(10), id);
    ownerEditRecord(db, id, { bodyMd: 'Launch plan cancelled.' });
    expect(searchRecords(db, { q: 'launch -cancelled', asOf: ago(5).slice(0, 10) }).total).toBe(1);
    expect(searchRecords(db, { q: 'launch -cancelled' }).total).toBe(0);
  });

  it('a credential pasted into the task is not returned', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const token = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const pack = await buildContextPack(db, app, { task: `Deploy with ${token}` });
    expect(pack.task).not.toContain(token);
  });
});
