import { describe, expect, it } from 'vitest';
import { buildContextPack, CONTEXT_LIMITS } from '../src/context.js';
import { readableSql, saveMemory, updateMemory } from '../src/memory.js';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord, setReviewState } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

describe('QC417', () => {
  it('QC417-1: a rejected memory update leaves the record, its history, citations and index as they were', () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const secret = ['hunter', '2-correct-horse-battery'].join('');
    const cited = insertRecord(db, { kind: 'source', type: 'note', title: 'Cited', source: 'manual', bodyMd: 'Cited notes.', originKind: 'owner', reviewState: 'confirmed' });
    const saved = saveMemory(db, chat, { title: 'Settings', content_md: 'Plain settings notes.', project: `"${secret}"` });
    expect(saved).toMatchObject({ status: 'saved' });
    const id = (saved as { record_id: string }).record_id;
    expect(getRecord(db, id)!.project).toBe(`"${secret}"`);
    setReviewState(db, id, 'confirmed');
    const snapshot = () => ({
      record: getRecord(db, id),
      revisions: db.prepare('SELECT * FROM revisions WHERE record_id = ? ORDER BY seq').all(id),
      reviews: db.prepare('SELECT * FROM review_events WHERE record_id = ? ORDER BY at').all(id),
      edges: db.prepare('SELECT * FROM edges WHERE src_id = ? OR dst_id = ? ORDER BY src_id, dst_id, rel').all(id, id),
      tags: db.prepare('SELECT * FROM record_tags WHERE record_id = ? ORDER BY tag').all(id),
      index: db.prepare('SELECT f.title, f.body FROM search_fts f JOIN search_docs d ON d.doc_no = f.rowid WHERE d.record_id = ?').all(id),
    });
    const before = snapshot();
    // The new text alone holds no credential; with the record's project after it, it does (QC416-1): refused, and nothing
    // of it is kept (its revision, the return to review, its citation, the index).
    const out = updateMemory(db, getPrincipal(db, chat.id)!, { record_id: id, content_md: `The service settings, see [${cited}].\nDB_PASSWORD =` });
    expect(out).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/would contain/)] });
    expect(snapshot()).toEqual(before);
    expect(getRecord(db, id)).toMatchObject({ body_md: 'Plain settings notes.', revision_count: 1, review_state: 'confirmed' });
    // An acceptable update still goes through.
    expect(updateMemory(db, getPrincipal(db, chat.id)!, { record_id: id, append_md: `More, see [${cited}].` })).toMatchObject({ status: 'updated', revision: 2 });
    expect(db.prepare('SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ?').get(id, cited)).toBeTruthy();
  });

  it('QC417-2: withheld historical versions never count, rank or take a candidate place as of a date', async () => {
    const { db } = makeDeps();
    const chat = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const early = '2026-01-01T00:00:00.000Z';
    const made = (title: string, body: string) => {
      const id = insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', reviewState: 'confirmed' });
      db.prepare('UPDATE records SET created_at = ? WHERE id = ?').run(early, id);
      db.prepare('UPDATE revisions SET created_at = ? WHERE record_id = ?').run(early, id);
      return id;
    };
    // More withheld matches than a pack has candidates, each ranking above the one valid match: their first versions
    // (with "alpha") are from before a lineage release, and changed since.
    const held: string[] = [];
    for (let i = 0; i <= CONTEXT_LIMITS.candidates; i++) {
      const id = made(`Zebra zebra plan ${i}`, 'Zebra zebra zebra plans with alpha.');
      db.prepare("INSERT INTO lineage_releases (record_id, released_at) VALUES (?, '2026-02-01T00:00:00.000Z')").run(id);
      ownerEditRecord(db, id, { bodyMd: 'Zebra zebra zebra plans, verified.' });
      held.push(id);
    }
    const valid = made('Launch notes', 'Notes on the launch, the venue, the guests, the catering and, once, a zebra.');
    const who = getPrincipal(db, chat.id)!;
    for (const query of ['zebra', 'zebra -alpha', 'zebra alpha']) {
      const pack = await buildContextPack(db, who, { task: 'Zebra plans', query, as_of: '2026-01-15' }, undefined, undefined, { quiet: true });
      expect(pack.items.map((i) => i.record_id)).toEqual([valid]); // "zebra alpha": none has both, then any word (searchLikeApps)
      // Nothing withheld is counted as left out: the counts read the same whatever the withheld text held.
      expect(pack.omitted).toBe(0);
    }
    // Counts and facets too, for any reader with a read rule.
    const out = searchRecords(db, { q: 'zebra', asOf: '2026-01-15', extraWhere: readableSql(who) });
    expect(out.total).toBe(1);
    expect(out.facets.project.reduce((n, f) => n + f.count, 0)).toBe(1);
    // The owner's own as-of search still finds every version of that date.
    expect(searchRecords(db, { q: 'zebra', asOf: '2026-01-15', limit: 50 }).total).toBe(held.length + 1);
  });
});
