import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.js';
import { insertRecord } from '../src/records.js';
import { EVAL_QUERIES, runSearchEval } from '../src/search/eval.js';
import { searchLikeApps, searchRecords } from '../src/search/search.js';
import { fakeEmbedder } from './helpers.js';

describe('search tuning', () => {
  it('a record found only by meaning must be clearly close; keyword matches keep their meaning boost', () => {
    const db = openDb(':memory:');
    const near = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'We launch in May.', originKind: 'owner' });
    const far = insertRecord(db, { kind: 'source', type: 'note', title: 'Oven repair', source: 'manual', bodyMd: 'The oven was fixed.', originKind: 'owner' });
    const tuning = { minSim: 0.5, meaningOnlyMin: 0.62, relDrop: 0.12, meaningWeight: 1 };
    // A nonsense query whose nearest neighbours are only loosely similar: nothing.
    const nonsense = searchRecords(db, { q: 'tb-check-z454v2gh', semantic: [{ record_id: near, sim: 0.55, start: 0, end: 5 }, { record_id: far, sim: 0.52, start: 0, end: 5 }], tuning });
    expect(nonsense.items).toEqual([]);
    // A meaning match that clears the bar comes back; one far below the best does not.
    const meant = searchRecords(db, { q: 'when do we go live', semantic: [{ record_id: near, sim: 0.8, start: 0, end: 5 }, { record_id: far, sim: 0.63, start: 0, end: 5 }], tuning });
    expect(meant.items.map((i) => i.id)).toEqual([near]);
    // A keyword match keeps a weaker meaning signal.
    const kw = searchRecords(db, { q: 'oven', semantic: [{ record_id: far, sim: 0.55, start: 0, end: 5 }], tuning });
    expect(kw.items[0]).toMatchObject({ id: far, matched: expect.arrayContaining(['meaning']) });
    db.close();
  });

  it('the same text saved twice shows once', () => {
    const db = openDb(':memory:');
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Lead', source: 'chatgpt', bodyMd: 'A promising lead.', originKind: 'ai' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Lead', source: 'scout', bodyMd: 'A promising lead.', originKind: 'agent' });
    const out = searchRecords(db, { q: 'promising', semantic: [{ record_id: a, sim: 0.9, start: 0, end: 5 }] });
    expect(out.items).toHaveLength(1);
    db.close();
  });

  it('a record the search may not show does not raise the bar for the rest', () => {
    const db = openDb(':memory:');
    const hidden = insertRecord(db, { kind: 'source', type: 'note', title: 'Elsewhere', source: 'manual', bodyMd: 'Other project.', originKind: 'owner', project: 'Atlas' });
    const shown = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch plan', source: 'manual', bodyMd: 'We go live in May.', originKind: 'owner', project: 'Orbit' });
    const tuning = { minSim: 0.5, meaningOnlyMin: 0.58, relDrop: 0.06, meaningWeight: 1 };
    const semantic = [
      { record_id: hidden, sim: 0.94, start: 0, end: 5 },
      { record_id: shown, sim: 0.71, start: 0, end: 5 },
    ];
    expect(searchRecords(db, { q: 'when is it', semantic, tuning, project: 'Orbit' }).items.map((i) => i.id)).toEqual([shown]);
    db.close();
  });

  it('duplicates are removed before paging, so pages and totals agree', () => {
    const db = openDb(':memory:');
    const ids = ['Alpha', 'Alpha', 'Gamma', 'Delta'].map((t, i) =>
      insertRecord(db, { kind: 'source', type: 'note', title: t, source: i === 1 ? 'scout' : 'manual', bodyMd: t === 'Alpha' ? 'Same zebra text.' : `${t} zebra.`, originKind: 'owner' }),
    );
    const semantic = ids.map((id, i) => ({ record_id: id, sim: 0.9 - i * 0.01, start: 0, end: 5 }));
    const first = searchRecords(db, { q: 'zebra', semantic, limit: 2 });
    expect(first.total).toBe(3);
    const second = searchRecords(db, { q: 'zebra', semantic, limit: 2, offset: first.items.length });
    const all = [...first.items, ...second.items].map((i) => i.title);
    expect(all.sort()).toEqual(['Alpha', 'Delta', 'Gamma']);
    db.close();
  });

  it('the any-word fallback leaves out common words', () => {
    const db = openDb(':memory:');
    insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'manual', bodyMd: 'We need to go to a shop.', originKind: 'owner' });
    const dog = insertRecord(db, { kind: 'source', type: 'note', title: 'Dog', source: 'manual', bodyMd: 'The puppy sleeps.', originKind: 'owner' });
    expect(searchLikeApps(db, { q: 'how to train a puppy to sit', lifecycle: 'active' }, 'unrestricted').out.items.map((i) => i.id)).toEqual([dog]);
    expect(searchLikeApps(db, { q: 'how to be a', lifecycle: 'active' }, 'unrestricted').out.items).toEqual([]);
    db.close();
  });

  it('an evaluation over an incomplete index fails instead of reporting', async () => {
    const base = fakeEmbedder();
    const failing = { ...base, embedDocuments: async () => Promise.reject(new Error('model crashed')) };
    await expect(runSearchEval(failing as typeof base, undefined, [{ minSim: 0.5, meaningOnlyMin: 0.6, relDrop: 0.1, meaningWeight: 1 }])).rejects.toThrow(/failed|pending/);
  });

  it('the evaluation scores a grid and recommends a tuning with no nonsense results', async () => {
    const report = await runSearchEval(fakeEmbedder(), undefined, [
      { minSim: 0.1, meaningOnlyMin: 0.1, relDrop: 1, meaningWeight: 1 },
      { minSim: 0.5, meaningOnlyMin: 0.9, relDrop: 0.1, meaningWeight: 1 },
    ]);
    expect(report.rows).toHaveLength(2);
    expect(report.counts.nonsense).toBe(EVAL_QUERIES.filter((q) => q.kind === 'nonsense').length);
    const rec = report.rows.find((r) => JSON.stringify(r.tuning) === JSON.stringify(report.recommended))!;
    expect(rec.nonsenseResults).toBe(0);
    expect(report.rows[0]!.nonsenseResults).toBeGreaterThan(0); // the loose one lets noise through
  });
});
