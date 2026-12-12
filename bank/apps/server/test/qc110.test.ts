import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { buildContextPack, packText } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { authenticateDevice, createPairing, pairDevice } from '../src/devices.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC110 restore', () => {
  it('reconciles with an earlier bank older than some tables (they are treated as having nothing current)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc110-'));
    dirs.push(root);
    const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
    let db = openDb(config.dbFile);
    storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
    const paired = pairDevice(db, createPairing(db, 'PC', 'windows').code, {});
    const master = ensureBackupKey(config);
    const backup = await runBackup(db, config, 'test', master);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    // The earlier bank as an older TensorBank left it: no devices tables, no exclusions, no deletions table.
    const old = new Database(path.join(applied.journal.before, 'tensorbank.db'));
    old.exec('DROP TABLE device_pairings; DROP TABLE devices; DROP TABLE record_tag_exclusions; DROP TABLE deletions');
    old.close();
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    applied.release();
    expect(authenticateDevice(db, paired.token)).toBeNull();
    db.close();
  });
});

describe('QC110 freshness and packs', () => {
  it('a confirmation after the date does not make a record durable as of it', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Roadmap', source: 'manual', bodyMd: 'Roadmap.', originKind: 'owner', sourceCreatedAt: ago(200) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(200), id);
    db.prepare("UPDATE records SET created_at = ?, review_state = 'confirmed', verified_at = ? WHERE id = ?").run(ago(200), ago(1), id);
    const hit = searchRecords(db, { q: 'roadmap', asOf: ago(110) }).items[0]!;
    expect(hit.freshness_class).not.toBe('durable');
    expect(hit.review_state).toBe('confirmed'); // still shown as it is now
    expect(searchRecords(db, { q: 'roadmap' }).items[0]!.freshness_class).toBe('durable');
  });

  it('a pack fits its budget as rendered', async () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    insertRecord(db, { kind: 'source', type: 'note', title: 'Launch steps', source: 'manual', bodyMd: `The launch steps: ${'detail '.repeat(800)}`, originKind: 'owner', reviewState: 'confirmed' });
    const pack = await buildContextPack(db, app, { task: 'Plan the launch', max_chars: 1000 });
    expect(packText(pack).length).toBeLessThanOrEqual(1000);
    expect(pack.used_chars).toBe(packText(pack).length);
    expect(pack.items.length).toBe(1);
  });
});