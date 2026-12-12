import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { ingestSourceItem, insertRecord } from '../src/records.js';
import { applyPendingRestore, currentStage, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function bank() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc111-'));
  dirs.push(root);
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  const db = openDb(config.dbFile);
  storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
  return { config, db, master: ensureBackupKey(config) };
}

describe('QC111 restore', () => {
  it('a stage whose flush fails is not published', async () => {
    const { config, db, master } = await bank();
    const backup = await runBackup(db, config, 'test', master);
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });
    await expect(stageRestore(db, config, backup.file, 'nightly', master.toString('base64'))).rejects.toThrow(/EIO/);
    vi.restoreAllMocks();
    expect(currentStage(config)).toBeNull();
    db.close();
  });

  it('project aliases, the OpenRouter ledger and confirmation times come from the earlier bank', async () => {
    const { config, db: live, master } = await bank();
    let db = live;
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner' });
    const backup = await runBackup(db, config, 'test', master);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES ('oldprivate', 'OldPrivate', 'Private', ?)").run(now);
    db.prepare("INSERT INTO openrouter_calls (id, at, month, task, model, reserved_usd, cost_usd, outcome) VALUES ('orc1', ?, ?, 'summarize', 'm', 95, 95, 'accepted')").run(now, now.slice(0, 7));
    db.prepare("UPDATE records SET review_state = 'confirmed', verified_at = ? WHERE id = ?").run(now, note);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    applied.release();
    expect(db.prepare("SELECT canonical FROM project_aliases WHERE alias_folded = 'oldprivate'").get()).toEqual({ canonical: 'Private' });
    expect((db.prepare('SELECT SUM(cost_usd) AS s FROM openrouter_calls').get() as { s: number }).s).toBe(95);
    expect((db.prepare('SELECT verified_at FROM records WHERE id = ?').get(note) as { verified_at: string }).verified_at).toBe(now);
    db.close();
  });
});

describe('QC111 as-of freshness', () => {
  it('an undated import stays undated as of a date', () => {
    const { db } = makeDeps();
    ingestSourceItem(db, { source: 'codex', sourceRef: 'u', type: 'conversation', title: 'Undated', bodyMd: 'Undated talk.' });
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(searchRecords(db, { q: 'undated' }).items[0]!.freshness_uncertain).toBe(true);
    expect(searchRecords(db, { q: 'undated', asOf: tomorrow }).items[0]!.freshness_uncertain).toBe(true);
  });
});