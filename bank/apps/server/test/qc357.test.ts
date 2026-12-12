import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactStored } from '../src/maintenance.js';
import { insertRecord } from '../src/records.js';
import { indexRecord } from '../src/search/indexer.js';
import { nowIso } from '../src/util.js';
import { pendingCount, pendingRecords } from '../src/vectors/store.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('QC357-1: copies of Voice items in work and evaluation cases are checked whole', () => {
  it('a finished distillation copy holding a credential across final and stated_reason is cleaned', () => {
    const { db } = makeDeps();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc357-'));
    dirs.push(d);
    const items = [{ item_id: 'vi_x', kind: 'original', final: 'Config: DB_PASSWORD =', stated_reason: '"TestOnly42!AB"' }];
    db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES ('wrk_done', 'voice-distill', 'done', '[]', 0, ?, ?, ?)").run(
      JSON.stringify({ profile_id: 'vp_x', items }),
      nowIso(),
      nowIso(),
    );
    redactStored(db, { artifactsDir: path.join(d, 'a'), backupsDir: path.join(d, 'b') }, { apply: true });
    const params = (db.prepare("SELECT params FROM work_items WHERE id = 'wrk_done'").get() as { params: string }).params;
    expect(params.includes('DB_PASSWORD') && params.includes('TestOnly42')).toBe(false);
  });
});

describe('QC357-2: vectors go out of date whenever the text is re-indexed, whatever the clock says', () => {
  it('a re-index stamped earlier than the vectors still makes them pending', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'N', source: 'manual', bodyMd: 'First text.', originKind: 'owner' });
    const stamp = (db.prepare('SELECT indexed_at FROM search_docs WHERE record_id = ?').get(rec) as { indexed_at: string }).indexed_at;
    db.prepare("INSERT INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'k', 'm', 1, ?)").run(rec, stamp);
    expect(pendingCount(db, 'm')).toBe(0);
    // The clock was put back, then the record re-indexed.
    db.prepare("UPDATE search_docs SET indexed_at = '2000-01-01T00:00:00.000Z' WHERE record_id = ?").run(rec);
    expect(pendingCount(db, 'm')).toBe(1);
    expect(pendingRecords(db, 'm', 10).map((p) => p.record_id)).toEqual([rec]);
  });

  it('two re-indexings in one millisecond still give different stamps', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'N', source: 'manual', bodyMd: 'Text.', originKind: 'owner' });
    const at = () => (db.prepare('SELECT indexed_at FROM search_docs WHERE record_id = ?').get(rec) as { indexed_at: string }).indexed_at;
    const seen = new Set<string>([at()]);
    for (let i = 0; i < 5; i++) {
      indexRecord(db, rec);
      seen.add(at());
    }
    expect(seen.size).toBe(6);
  });
});
