import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allowReimport, purgeDeletions, requestDeletion } from '../src/deletion.js';
import { ingestSourceItem } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const ahead = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

describe('QC119', () => {
  it('allowing a Drive file back in clears its checkpoint, so the next sync reads it again', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = tmp('tb-qc119-a-');
    config.backupsDir = tmp('tb-qc119-b-');
    const id = ingestSourceItem(db, { source: 'gdrive', sourceRef: 'file1', type: 'document', title: 'Doc', bodyMd: 'Doc.' }).recordId;
    db.prepare("INSERT INTO drive_folders (folder_id, name, collect, updated_at) VALUES ('f', 'F', 1, ?)").run(ago(0));
    db.prepare("INSERT INTO drive_files (file_id, folder_id, modified_time, record_id, updated_at) VALUES ('file1', 'f', '2026-01-01T00:00:00Z', ?, ?)").run(id, ago(0));
    requestDeletion(db, [id]);
    purgeDeletions(db, config);
    expect(allowReimport(db, id)).toBe(true);
    expect(db.prepare("SELECT 1 FROM drive_files WHERE file_id = 'file1'").get()).toBeUndefined();
  });

  it('a future meeting known before the date is in an as-of search', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'gcal', sourceRef: 'cal/e1', type: 'event', title: 'Board meeting', bodyMd: 'Board meeting.', sourceCreatedAt: ahead(10), sourceModifiedAt: ago(20) }).recordId;
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(20), id);
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(20), id);
    expect(searchRecords(db, { q: 'board', asOf: ago(5).slice(0, 10) }).total).toBe(1);
    expect(searchRecords(db, { q: 'board', asOf: ago(30).slice(0, 10) }).total).toBe(0);
  });
});