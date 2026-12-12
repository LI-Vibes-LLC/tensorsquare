import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { purgeDeletions, releasedFor, requestDeletion } from '../src/deletion.js';
import { applySourceProjectTo, getRecord, ingestSourceItem, insertRecord, setReviewState } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC121', () => {
  it('every recent release is listed (none crowds out a later one); old ones age out', () => {
    const { db } = makeDeps();
    const ins = db.prepare("INSERT INTO reimport_allowed (record_id, source, source_ref, allowed_at) VALUES (?, 'codex', ?, ?)");
    for (let i = 0; i < 600; i++) ins.run(`rec_${String(i).padStart(26, '0')}`, `s${i}`, ago(1));
    ins.run('rec_old00000000000000000000000', 'old', ago(40));
    const ids = releasedFor(db, 'codex');
    expect(ids.length).toBe(600);
    expect(ids).not.toContain('rec_old00000000000000000000000');
  });

  it('a sync seeing a deleted file again gives its tombstone no project', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc121-a-'));
    config.backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc121-b-'));
    dirs.push(config.artifactsDir, config.backupsDir);
    const id = ingestSourceItem(db, { source: 'gdrive', sourceRef: 'f1', type: 'document', title: 'Doc', bodyMd: 'Doc.', project: 'Open' }).recordId;
    requestDeletion(db, [id]);
    purgeDeletions(db, config);
    expect(applySourceProjectTo(db, id, 'Open')).toBe(false);
    expect(getRecord(db, id)!.project).toBeNull();
  });

  it('a later re-confirmation keeps an earlier confirmation in as-of freshness', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Policy', source: 'manual', bodyMd: 'Policy.', originKind: 'owner', sourceCreatedAt: ago(200) });
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(200), id);
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(200), id);
    setReviewState(db, id, 'confirmed');
    db.prepare('UPDATE review_events SET at = ? WHERE record_id = ?').run(ago(150), id);
    setReviewState(db, id, 'confirmed'); // again, today: verified_at moves
    expect(searchRecords(db, { q: 'policy', asOf: ago(100) }).items[0]!.freshness_class).toBe('durable');
    expect(searchRecords(db, { q: 'policy', asOf: ago(180) }).items[0]!.freshness_class).not.toBe('durable');
  });
});