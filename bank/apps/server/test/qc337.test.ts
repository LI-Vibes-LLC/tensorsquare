import { describe, expect, it } from 'vitest';
import { MergeError, mergeEntities, peopleCredential } from '../src/people.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createProfile, decideGuide, getGuide, recordPosted, setAccess } from '../src/voice.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

describe('QC337-1: an exemplar reason is checked with its post when the guide is confirmed', () => {
  it('a reason completing a credential with the post refuses the confirmation, changing nothing', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const post = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping today. DB_PASSWORD =' }] }).items[0]!.item_id!;
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, items_considered, created_at) VALUES ('vg_x', ?, 1, 'proposed', '# Guide', '[]', ?, '[]', ?)").run(
      tom.id,
      JSON.stringify([{ item_id: post, reason: '"TestOnly42!AB"' }]),
      nowIso(),
    );
    expect(() => decideGuide(db, 'vg_x', 'confirm')).toThrow(/credential|contain/);
    expect(getGuide(db, 'vg_x').status).toBe('proposed');
    expect(db.prepare('SELECT exemplar, exemplar_reason FROM voice_items WHERE id = ?').get(post)).toEqual({ exemplar: 0, exemplar_reason: null });
  });
});

describe('QC337-2: entries for one entity are checked as the one mention they make', () => {
  it('two entries for the same name, each fine alone, are refused together', () => {
    const { db } = makeDeps();
    const found = peopleCredential(db, [
      { kind: 'person', name: 'Ana', role: 'DB_PASSWORD =', organization: null, quote: 'Ana' },
      { kind: 'person', name: 'Ana', role: null, organization: '"TestOnly42!AB"', quote: 'Ana' },
    ]);
    expect(found.length).toBeGreaterThan(0);
    // Different people: not combined.
    expect(
      peopleCredential(db, [
        { kind: 'person', name: 'Ana', role: 'DB_PASSWORD =', organization: null, quote: 'Ana' },
        { kind: 'person', name: 'Ben', role: null, organization: '"TestOnly42!AB"', quote: 'Ben' },
      ]),
    ).toEqual([]);
  });

  it('a name that is an alias of an existing entry joins it', () => {
    const { db } = makeDeps();
    const id = newId('ent');
    const now = nowIso();
    db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', 'Ana Ruiz', ?, ?)").run(id, now, now);
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Ana Ruiz', ?), ('person', 'ana r', 'Ana R', ?)").run(id, id);
    expect(
      peopleCredential(db, [
        { kind: 'person', name: 'Ana Ruiz', role: 'DB_PASSWORD =', organization: null, quote: 'Ana Ruiz' },
        { kind: 'person', name: 'Ana R', role: null, organization: '"TestOnly42!AB"', quote: 'Ana R' },
      ]).length,
    ).toBeGreaterThan(0);
  });

  it('a merge combining two mentions of one record into one is undone', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Ana and Ana R.', originKind: 'source' });
    const now = nowIso();
    const [a, b] = [newId('ent'), newId('ent')];
    db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', 'Ana', ?, ?), (?, 'person', 'Ana R', ?, ?)").run(a, now, now, b, now, now);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, role, organization, quote, created_at, name) VALUES (?, ?, 'DB_PASSWORD =', NULL, 'Ana', ?, 'Ana'), (?, ?, NULL, ?, 'Ana R', ?, 'Ana R')").run(a, rec, now, b, rec, '"TestOnly42!AB"', now);
    expect(() => mergeEntities(db, b, a)).toThrow(MergeError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entities').get()).toEqual({ n: 2 });
    expect((db.prepare('SELECT organization FROM entity_mentions WHERE entity_id = ?').get(a) as { organization: string | null }).organization).toBeNull();
  });
});
