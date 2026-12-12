import { describe, expect, it } from 'vitest';
import { addRecordTag, insertRecord, RECORD_LIMITS } from '../src/records.js';
import { mergeInto } from '../src/review.js';
import { makeDeps } from './helpers.js';

describe('QC134', () => {
  it('no addition (by hand, in bulk or by a merge) takes a record past the tag limit', () => {
    const { db } = makeDeps();
    const tags = (p: string) => Array.from({ length: 20 }, (_, i) => `${p}${i}`);
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'A text.', originKind: 'owner', tags: tags('a') });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'B text.', originKind: 'owner', tags: tags('b') });
    expect(() => mergeInto(db, b, a)).toThrow(/at most/);
    expect((db.prepare('SELECT COUNT(*) AS n FROM record_tags WHERE record_id = ?').get(a) as { n: number }).n).toBe(20);
    for (let i = 0; i < RECORD_LIMITS.tagsMax - 20; i++) addRecordTag(db, a, `x${i}`, 'owner');
    expect(() => addRecordTag(db, a, 'one-more', 'owner')).toThrow(/at most/);
    expect(addRecordTag(db, a, 'a1', 'owner')).toBe(false); // one it already has is fine
  });
});