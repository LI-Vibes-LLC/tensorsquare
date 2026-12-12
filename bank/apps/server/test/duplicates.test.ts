import { describe, expect, it } from 'vitest';
import { dismissDuplicate, duplicateCount, duplicatePairs } from '../src/duplicates.js';
import { insertRecord } from '../src/records.js';
import { mergeInto } from '../src/review.js';
import { makeDeps } from './helpers.js';

describe('duplicate finder', () => {
  it('pairs records with the same text or very close meaning; dismissed pairs and merged ones go', () => {
    const { db } = makeDeps();
    const body = 'The Lantern launch moved to May because of the DNS issue.';
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch moved', source: 'manual', bodyMd: body, originKind: 'owner' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch moved (copy)', source: 'chatgpt', bodyMd: body, originKind: 'ai' });
    const c = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch in May', source: 'manual', bodyMd: 'Launch is in May now, DNS caused it.', originKind: 'owner' });
    const d = insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Lunch plans for Friday with the whole team.', originKind: 'owner' });
    db.prepare('INSERT INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, 0.97), (?, ?, 0.97), (?, ?, 0.5)').run(c, a, a, c, a, d);
    const pairs = duplicatePairs(db);
    expect(pairs.map((p) => [p.a.id, p.b.id].sort().join() + (p.same_text ? ':same' : ''))).toEqual(expect.arrayContaining([[a, b].sort().join() + ':same', [a, c].sort().join()]));
    expect(duplicateCount(db)).toBe(2);
    dismissDuplicate(db, c, a);
    expect(duplicateCount(db)).toBe(1);
    mergeInto(db, b, a);
    expect(duplicateCount(db)).toBe(0);
  });
});