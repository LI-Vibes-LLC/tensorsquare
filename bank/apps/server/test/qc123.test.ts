import { describe, expect, it } from 'vitest';
import { getTags, ingestSourceItem, removeRecordTag, setReviewState } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC123', () => {
  it('a confirmation of a version that has moved on is refused', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'v', type: 'conversation', title: 'Talk', bodyMd: 'Version A.' }).recordId;
    const shown = (db.prepare('SELECT current_revision_id AS r FROM records WHERE id = ?').get(id) as { r: string }).r;
    ingestSourceItem(db, { source: 'codex', sourceRef: 'v', type: 'conversation', title: 'Talk', bodyMd: 'Version B.' });
    expect(() => setReviewState(db, id, 'confirmed', shown)).toThrow(/new text/);
    const now = (db.prepare('SELECT current_revision_id AS r, review_state AS s FROM records WHERE id = ?').get(id) as { r: string; s: string });
    expect(now.s).not.toBe('confirmed');
    expect(setReviewState(db, id, 'confirmed', now.r).review_state).toBe('confirmed');
  });

  it('removing one tag leaves every other tag and its origin as it was', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 't', type: 'conversation', title: 'Talk', bodyMd: 'Talk.', tags: ['todo', 'shared'] }).recordId;
    expect(removeRecordTag(db, id, 'todo')).toBe(true);
    const tags = getTags(db, id);
    expect(tags.map((t) => t.tag)).toEqual(['shared']);
    expect((tags[0] as { origin?: string }).origin ?? (db.prepare("SELECT origin FROM record_tags WHERE record_id = ? AND tag = 'shared'").get(id) as { origin: string }).origin).toBe('source');
    // The source withdrawing its tag can still do so.
    ingestSourceItem(db, { source: 'codex', sourceRef: 't', type: 'conversation', title: 'Talk', bodyMd: 'Talk.', tags: [] });
    expect(getTags(db, id).map((t) => t.tag)).toEqual([]);
  });
});