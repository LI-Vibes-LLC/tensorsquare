import { describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/fixtures.js';
import { insertRecord, ownerEditRecord, setLifecycle } from '../src/records.js';
import { parseQuery } from '../src/search/query.js';
import { HL_START, searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

function seeded() {
  const { db } = makeDeps();
  seedFixtures(db);
  return db;
}

describe('query parsing', () => {
  it('quotes every term so FTS5 syntax in input is inert', () => {
    expect(parseQuery('lantern banner')!.match).toBe('"lantern" "banner"');
    expect(parseQuery('"incident banner" bann*')!.match).toBe('"incident banner" "bann"*');
    expect(parseQuery('title:secret OR NEAR(a b)')!.match).toBe('"title secret" "OR" "NEAR a" "b"');
    expect(parseQuery('lantern -retro')!.match).toBe('("lantern") NOT ("retro")');
    expect(parseQuery('-only -negatives')).toBeNull();
    expect(parseQuery('   ')).toBeNull();
    expect(parseQuery('tide wid', { prefixLast: true })!.match).toBe('"tide" "wid"*');
  });
});

describe('keyword search', () => {
  it('ranks by BM25 with highlighted snippets and match reasons', () => {
    const db = seeded();
    const out = searchRecords(db, { q: 'incident banner' });
    expect(out.total).toBeGreaterThanOrEqual(2);
    expect(out.items[0]!.title).toMatch(/Lantern/);
    expect(out.items[0]!.snippet).toContain(HL_START);
    expect(out.items[0]!.matched).toContain('body');
    expect(out.items.every((i) => i.rank !== null)).toBe(true);
  });

  it('weights titles above body text', () => {
    const { db } = makeDeps();
    insertRecord(db, { kind: 'source', type: 'note', title: 'Unrelated', source: 'manual', bodyMd: 'We talked about pricing for a while. pricing pricing', originKind: 'owner' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Pricing decision', source: 'manual', bodyMd: 'We chose a one-time fee.', originKind: 'owner' });
    const out = searchRecords(db, { q: 'pricing' });
    expect(out.items[0]!.title).toBe('Pricing decision');
    expect(out.items[0]!.matched).toContain('title');
  });

  it('stems words and supports prefixes and exclusions', () => {
    const db = seeded();
    expect(searchRecords(db, { q: 'interviewing' }).total).toBeGreaterThan(0); // porter: interview
    expect(searchRecords(db, { q: 'widg*' }).total).toBe(2);
    const all = searchRecords(db, { q: 'lantern' }).total;
    const noRetro = searchRecords(db, { q: 'lantern -retro' }).total;
    expect(noRetro).toBe(all - 1);
  });

  it('filters and counts facets', () => {
    const db = seeded();
    const out = searchRecords(db, { project: 'tide-research' });
    expect(out.total).toBe(3);
    expect(out.facets.project.find((f) => f.value === 'lantern-meetings')?.count).toBe(3); // facet ignores its own filter
    expect(out.facets.type).toEqual([{ value: 'research', count: 3 }]);
    expect(searchRecords(db, { fixtures: 'exclude' }).total).toBe(0);
    expect(searchRecords(db, { tag: 'tide' }).total).toBe(3);
  });

  it('hides archived records unless asked and reflects edits immediately', () => {
    const db = seeded();
    const hit = searchRecords(db, { q: 'DNS' }).items[0]!;
    setLifecycle(db, hit.id, 'archived');
    expect(searchRecords(db, { q: 'DNS' }).total).toBe(0);
    expect(searchRecords(db, { q: 'DNS', lifecycle: 'all' }).total).toBe(1);
    setLifecycle(db, hit.id, 'active');
    ownerEditRecord(db, hit.id, { bodyMd: 'Replaced text about zebras.' });
    expect(searchRecords(db, { q: 'DNS' }).total).toBe(0);
    expect(searchRecords(db, { q: 'zebras' }).items[0]!.id).toBe(hit.id);
  });

  it('treats hostile input as text', () => {
    const db = seeded();
    for (const q of ['"', '***', 'a" OR "1"="1', 'NEAR(', '(', 'col:val', '^lantern']) {
      expect(() => searchRecords(db, { q })).not.toThrow();
    }
  });
});
