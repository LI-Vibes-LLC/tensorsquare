import { describe, expect, it } from 'vitest';
import { ingestSourceItem, insertRecord, setReviewState } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC122', () => {
  it('new source text takes an earlier confirmation back out of the review history', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'manual', sourceRef: 'p1', type: 'policy', title: 'Policy', bodyMd: 'Policy one.', sourceCreatedAt: ago(100), sourceModifiedAt: ago(100) }).recordId;
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(100), id);
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(100), id);
    setReviewState(db, id, 'confirmed');
    db.prepare('UPDATE review_events SET at = ? WHERE record_id = ?').run(ago(90), id);
    ingestSourceItem(db, { source: 'manual', sourceRef: 'p1', type: 'policy', title: 'Policy', bodyMd: 'Policy two.', sourceCreatedAt: ago(100), sourceModifiedAt: ago(60) });
    const hit = searchRecords(db, { q: 'policy', asOf: ago(30).slice(0, 10) }).items[0]!;
    expect(hit.freshness_class).not.toBe('durable');
  });

  it('a later re-confirmation keeps the earlier confirmation time as of a date', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'd1', type: 'conversation', title: 'Report', bodyMd: 'Report.', sourceCreatedAt: ago(365), sourceModifiedAt: ago(365) }).recordId;
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(365), id);
    db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(ago(365), id);
    setReviewState(db, id, 'confirmed');
    db.prepare('UPDATE review_events SET at = ? WHERE record_id = ?').run(ago(10), id);
    db.prepare('UPDATE records SET verified_at = ? WHERE id = ?').run(ago(10), id);
    const before = searchRecords(db, { q: 'report', asOf: ago(5) }).items[0]!.freshness;
    setReviewState(db, id, 'confirmed'); // again today
    expect(searchRecords(db, { q: 'report', asOf: ago(5) }).items[0]!.freshness).toBeCloseTo(before, 3);
  });

  it('a digest exists as of the day it was written, not its input date', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'ai', bodyMd: 'Digest of the corrected plan.', originKind: 'ai', sourceCreatedAt: ago(300) });
    expect(searchRecords(db, { q: 'digest', asOf: ago(200).slice(0, 10) }).total).toBe(0);
    expect(searchRecords(db, { q: 'digest' }).items.map((i) => i.id)).toContain(id);
  });
});