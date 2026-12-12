import { describe, expect, it } from 'vitest';
import { insertRecord, setReviewState } from '../src/records.js';
import { listWatches } from '../src/watches.js';
import { makeDeps } from './helpers.js';

describe('QC139', () => {
  it('a watch no longer lists a hit once it is rejected', () => {
    const { db } = makeDeps();
    const now = new Date().toISOString();
    db.prepare("INSERT INTO watches (id, question, project, active, created_at) VALUES ('wch_1', 'Acme?', NULL, 1, ?)").run(now);
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Acme renewal', source: 'manual', bodyMd: 'Acme renewal.', originKind: 'owner' });
    db.prepare("INSERT INTO watch_hits (watch_id, record_id, found_at) VALUES ('wch_1', ?, ?)").run(rec, now);
    expect(listWatches(db)[0]!.hits.map((h) => h.record_id)).toEqual([rec]);
    setReviewState(db, rec, 'rejected');
    expect(listWatches(db)[0]!.hits).toEqual([]);
  });
});