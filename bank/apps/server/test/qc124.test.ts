import { describe, expect, it } from 'vitest';
import { ingestSourceItem, setReviewState } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC124', () => {
  it('an as-of result carries the version it shows, so reviewing it is refused', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'a', type: 'conversation', title: 'Plan', bodyMd: 'Plan version A.', sourceCreatedAt: ago(20), sourceModifiedAt: ago(20) }).recordId;
    ingestSourceItem(db, { source: 'codex', sourceRef: 'a', type: 'conversation', title: 'Plan', bodyMd: 'Plan version B.', sourceCreatedAt: ago(20), sourceModifiedAt: ago(2) });
    db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(ago(20), id);
    const hit = searchRecords(db, { q: 'plan', asOf: ago(10).slice(0, 10) }).items[0]!;
    expect(hit.snippet).toContain('version A');
    expect(() => setReviewState(db, id, 'confirmed', hit.current_revision_id)).toThrow(/new text/);
  });
});