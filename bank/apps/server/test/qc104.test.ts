import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeArtifact } from '../src/artifacts.js';
import { createOwner, hasOwner } from '../src/auth/owner.js';
import { ensureBackupKey, runBackup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db/db.js';
import { saveCalendar } from '../src/google/calendar.js';
import { getTags, ingestSourceItem, insertRecord, OWNER_ONLY_TAG, ownerEditRecord } from '../src/records.js';
import { applyPendingRestore, finishRestore, requestActivation, stageRestore } from '../src/restore.js';
import { searchRecords } from '../src/search/search.js';
import { porterStem, textMatches } from '../src/search/textmatch.js';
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

async function bank() {
  const root = tmp('tb-qc104-');
  const config = loadConfig({ TB_DATA_DIR: path.join(root, 'data'), TB_PLAYBOOKS_DIR: PLAYBOOKS_DIR });
  const db = openDb(config.dbFile);
  storeArtifact(db, config.artifactsDir, Buffer.from('original'), { mime: 'text/plain' });
  return { config, db, master: ensureBackupKey(config) };
}

describe('QC104 restore', () => {
  it('an undo interrupted before its journal went is not replayed over the live database', async () => {
    const { config, db: live, master } = await bank();
    let db = live;
    insertRecord(db, { kind: 'source', type: 'note', title: 'In backup', source: 'manual', bodyMd: 'B.', originKind: 'owner' });
    const backup = await runBackup(db, config, 'test', master);
    insertRecord(db, { kind: 'source', type: 'note', title: 'Only live', source: 'manual', bodyMd: 'L.', originKind: 'owner' });
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const realRename = fs.renameSync;
    const realRm = fs.rmSync;
    let failed = false;
    vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
      // The last planned move (a staged original into place) fails once: everything before it is undone.
      if (!failed && String(a).includes('stage-') && String(b).startsWith(config.artifactsDir)) {
        failed = true;
        throw new Error('disk trouble');
      }
      return realRename(a, b);
    });
    vi.spyOn(fs, 'rmSync').mockImplementation((p, o) => {
      if (String(p).endsWith('journal.json')) throw new Error('crash before the journal goes');
      return realRm(p, o);
    });
    expect(() => applyPendingRestore(config)).toThrow(/crash/);
    vi.restoreAllMocks();
    expect(applyPendingRestore(config)).toMatchObject({ error: expect.stringMatching(/interrupted/) });
    db = openDb(config.dbFile);
    expect(count(db, 'SELECT COUNT(*) AS n FROM records')).toBe(2);
    db.close();
  });

  it('sharing withdrawn since stays withdrawn: calendar events owner-only again, Gmail labels as now', async () => {
    const { config, db: live, master } = await bank();
    let db = live;
    const now = new Date().toISOString();
    saveCalendar(db, { calendar_id: 'cal1', name: 'Work', project: null, collect: true, bots: true });
    const ev = insertRecord(db, { kind: 'source', type: 'event', title: 'Meeting', source: 'gcal', bodyMd: 'Board meeting.', originKind: 'source' });
    db.prepare("INSERT INTO calendar_events (event_key, calendar_id, record_id, status, updated_at) VALUES ('e1', 'cal1', ?, 'confirmed', ?)").run(ev, now);
    db.prepare("INSERT INTO gmail_labels (label_id, name, tag, collect, share_apps, updated_at) VALUES ('L1', 'Shared', 'shared', 1, 1, ?), ('L2', 'Mine', 'mine', 1, 0, ?)").run(now, now);
    db.prepare("INSERT INTO gmail_thread_labels (thread_id, label_id) VALUES ('t1', 'L1'), ('t1', 'L2')").run();
    const backup = await runBackup(db, config, 'test', master);
    saveCalendar(db, { calendar_id: 'cal1', name: 'Work', project: null, collect: true, bots: false });
    db.prepare("DELETE FROM record_tags WHERE record_id = ? AND tag = ?").run(ev, OWNER_ONLY_TAG); // as in the backup
    db.prepare("DELETE FROM gmail_thread_labels WHERE thread_id = 't1' AND label_id = 'L1'").run();
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(getTags(db, ev).map((t) => t.tag)).toContain(OWNER_ONLY_TAG);
    expect((db.prepare("SELECT label_id FROM gmail_thread_labels WHERE thread_id = 't1'").all() as { label_id: string }[]).map((r) => r.label_id)).toEqual(['L2']);
    db.close();
  });

  it('with the earlier bank unreadable, the restored owner sign-in goes too', async () => {
    const { config, db: live, master } = await bank();
    let db = live;
    await createOwner(db, { username: 'tom', password: 'correct horse battery staple', totpSecret: 'JBSWY3DPEHPK3PXP' });
    const backup = await runBackup(db, config, 'test', master);
    const stage = await stageRestore(db, config, backup.file, 'nightly', master.toString('base64'));
    requestActivation(db, config, stage.id);
    db.close();
    const applied = applyPendingRestore(config);
    if (!applied || !('journal' in applied)) throw new Error('not applied');
    for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(applied.journal.before, `tensorbank.db${s}`), { force: true });
    fs.writeFileSync(path.join(applied.journal.before, 'tensorbank.db'), 'not a database');
    db = openDb(config.dbFile);
    finishRestore(db, config, applied.journal);
    expect(hasOwner(db)).toBe(false);
    expect(count(db, 'SELECT COUNT(*) AS n FROM recovery_codes')).toBe(0);
    db.close();
  });
});

describe('QC104 as-of', () => {
  it('a record first collected after the date, known changed at its source since, has no text of that date', () => {
    const { db } = makeDeps();
    ingestSourceItem(db, { source: 'codex', sourceRef: 'x', type: 'conversation', title: 'Launch', bodyMd: 'Launch cancelled.', sourceCreatedAt: ago(20), sourceModifiedAt: ago(2) });
    const then = ago(10).slice(0, 10);
    expect(searchRecords(db, { q: 'cancelled', asOf: then }).total).toBe(0);
    expect(searchRecords(db, { asOf: then }).total).toBe(0);
    ingestSourceItem(db, { source: 'codex', sourceRef: 'y', type: 'conversation', title: 'Old', bodyMd: 'Unchanged since.', sourceCreatedAt: ago(20), sourceModifiedAt: ago(15) });
    expect(searchRecords(db, { q: 'unchanged', asOf: then }).total).toBe(1);
  });

  it('exclusions match whole words (and stems), as the index does', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch catalog.', originKind: 'owner', sourceCreatedAt: ago(10) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(10), id);
    ownerEditRecord(db, id, { bodyMd: 'Launch plan.' });
    const then = ago(5).slice(0, 10);
    expect(searchRecords(db, { q: 'launch -cat', asOf: then }).total).toBe(1);
    expect(searchRecords(db, { q: 'launch -catalogs', asOf: then }).total).toBe(0);
  });

  it('the stemmer and matcher follow the index', () => {
    expect(['caresses', 'ponies', 'running', 'relational', 'hopeful', 'agreed'].map(porterStem)).toEqual(['caress', 'poni', 'run', 'relat', 'hope', 'agre']);
    const spec = (q: string[], neg: string[] = [], prefix = false) => ({ positive: q.map((w) => ({ words: w.split(' '), prefix })), negative: neg.map((w) => ({ words: w.split(' '), prefix: false })), any: false });
    expect(textMatches('The launches were delayed.', spec(['launch']))).toBe(true);
    expect(textMatches('Launch plan ready', spec(['plan ready']))).toBe(true);
    expect(textMatches('Ready plan', spec(['plan ready']))).toBe(false);
    expect(textMatches('Catalogue', spec(['cat'], [], true))).toBe(true);
    expect(textMatches('Café opening', spec(['cafe']))).toBe(true);
  });
});
