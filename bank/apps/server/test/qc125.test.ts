import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { ingestSourceItem, insertRecord, OWNER_ONLY_TAG } from '../src/records.js';
import { discardStage, requestActivation, stageRestore } from '../src/restore.js';
import { mergeInto } from '../src/review.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC125', () => {
  it("merging keeps the owner's privacy tag the owner's on the record kept", () => {
    const { db } = makeDeps();
    const keep = ingestSourceItem(db, { source: 'gdrive', sourceRef: 'k', type: 'note', title: 'Talk', bodyMd: 'Talk kept.', tags: [OWNER_ONLY_TAG] }).recordId; // (not a PC collector: its owner-only tag is a rule)
    const dup = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Talk', source: 'manual', bodyMd: 'Talk copy.', originKind: 'owner', tags: [OWNER_ONLY_TAG], tagOrigin: 'owner' });
    mergeInto(db, dup, keep);
    expect((db.prepare('SELECT origin FROM record_tags WHERE record_id = ? AND tag = ?').get(keep, OWNER_ONLY_TAG) as { origin: string }).origin).toBe('owner');
    // The source withdrawing its tag no longer removes it.
    ingestSourceItem(db, { source: 'gdrive', sourceRef: 'k', type: 'note', title: 'Talk', bodyMd: 'Talk kept.', tags: [] });
    expect(db.prepare('SELECT 1 FROM record_tags WHERE record_id = ? AND tag = ?').get(keep, OWNER_ONLY_TAG)).toBeTruthy();
  });

  it('a merge of versions that have moved on is refused', () => {
    const { db } = makeDeps();
    const a = ingestSourceItem(db, { source: 'codex', sourceRef: 'a', type: 'conversation', title: 'Plan', bodyMd: 'Plan A.' }).recordId;
    const b = ingestSourceItem(db, { source: 'codex', sourceRef: 'b', type: 'conversation', title: 'Plan', bodyMd: 'Plan A too.' }).recordId;
    const shown = (db.prepare('SELECT current_revision_id AS r FROM records WHERE id = ?').get(b) as { r: string }).r;
    ingestSourceItem(db, { source: 'codex', sourceRef: 'b', type: 'conversation', title: 'Plan', bodyMd: 'Plan A too, plus new findings.' });
    expect(() => mergeInto(db, b, a, { from: shown })).toThrow(/new text/);
  });

  it('once activation is asked for, nothing can replace or discard the stage', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc125-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    const db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    await expect(stageRestore(db, config, backup.file, 'nightly', master.toString('base64'))).rejects.toThrow(/being put in place/);
    expect(() => discardStage(config)).toThrow(/being put in place/);
    db.close();
  });
});