import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { connectionStatusFor, proposeMetadata } from '../src/context.js';
import { openDb } from '../src/db/db.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { ingestSourceItem, insertRecord, ownerEditRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { createWorkItem } from '../src/work.js';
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
const count = (db: ReturnType<typeof openDb>, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

async function bankWithBackup() {
  const root = tmp('tb-qc103-restore-');
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  const db = openDb(config.dbFile);
  storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
  insertRecord(db, { kind: 'source', type: 'note', title: 'In backup', source: 'manual', bodyMd: 'B.', originKind: 'owner' });
  const now = new Date().toISOString();
  db.prepare("INSERT INTO gmail_labels (label_id, name, tag, collect, share_apps, updated_at) VALUES ('L1', 'Clients', 'clients', 1, 1, ?)").run(now);
  db.prepare("INSERT INTO github_connection (id, token_sealed, updated_at) VALUES (1, 'sealed-token', ?)").run(now);
  const master = ensureBackupKey(config);
  const backup = await runBackup(db, config, 'test', master);
  return { config, db, master, backup };
}

describe('QC103 restore', () => {
  it('a crash before the first move is undone without touching the live database', async () => {
    const { config, db: live, master, backup } = await bankWithBackup();
    let db = live;
    insertRecord(db, { kind: 'source', type: 'note', title: 'Only live', source: 'manual', bodyMd: 'L.', originKind: 'owner' });
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      if (String(a) === config.dbFile) throw new Error('crash'); // the first move: nothing moved yet
      return real(a, b);
    });
    expect(applyPendingRestore(config)).toMatchObject({ error: expect.stringMatching(/could not be put in place/) });
    vi.restoreAllMocks();
    db = openDb(config.dbFile);
    expect(count(db, 'SELECT COUNT(*) AS n FROM records')).toBe(2);
    db.close();
  });

  it('connector credentials and sharing come from the earlier bank', async () => {
    const { config, db: live, master, backup } = await bankWithBackup();
    let db = live;
    db.prepare("UPDATE gmail_labels SET share_apps = 0 WHERE label_id = 'L1'").run();
    db.prepare('UPDATE github_connection SET token_sealed = NULL').run();
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(count(db, "SELECT share_apps AS n FROM gmail_labels WHERE label_id = 'L1'")).toBe(0);
    expect((db.prepare('SELECT token_sealed FROM github_connection').get() as { token_sealed: string | null }).token_sealed).toBeNull();
    db.close();
  });
});

describe('QC103 privacy', () => {
  it('a purge removes proposals about the record', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc103-a-');
    config.backupsDir = tmp('tb-qc103-b-');
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'manual', bodyMd: 'Notes.', originKind: 'owner', reviewState: 'confirmed' });
    proposeMetadata(db, app, rec, { tags: ['roadmap'], note: 'It says the launch slips.' });
    requestDeletion(db, [rec]);
    purgeDeletions(db, config);
    expect(count(db, 'SELECT COUNT(*) AS n FROM metadata_proposals')).toBe(0);
  });

  it('bots, and apps without the work scope, see no work counts', () => {
    const { db, config } = makeDeps();
    const bot = getPrincipal(db, createPrincipal(db, { kind: 'agent', name: 'Grok' }).id)!;
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', reviewState: 'confirmed' });
    createWorkItem(db, 'summarize', [rec]);
    expect(connectionStatusFor(db, bot, config.playbooksDir, { work: true }).pending_work).toEqual([]);
    expect(connectionStatusFor(db, app, config.playbooksDir).pending_work).toEqual([]);
    expect(connectionStatusFor(db, app, config.playbooksDir, { work: true }).pending_work.length).toBeGreaterThan(0);
  });

  it('as-of searches apply excluded words to the text of that date', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'x', type: 'conversation', title: 'Launch', bodyMd: 'Launch cancelled.', sourceCreatedAt: ago(10) }).recordId;
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(10), id);
    ownerEditRecord(db, id, { bodyMd: 'Launch proceeding.' });
    const then = ago(5).slice(0, 10);
    expect(searchRecords(db, { q: 'launch -cancelled', asOf: then }).total).toBe(0);
    expect(searchRecords(db, { q: 'launch', asOf: then }).total).toBe(1);
  });
});
