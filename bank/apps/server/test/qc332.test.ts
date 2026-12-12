import { describe, expect, it } from 'vitest';
import { MergeError, mergeEntities, updateEntity } from '../src/people.js';
import { newProjectNames } from '../src/projects.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

function entity(db: ReturnType<typeof makeDeps>['db'], name: string) {
  const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source' });
  const id = newId('ent');
  const now = nowIso();
  db.prepare("INSERT INTO entities (id, kind, name, created_at, updated_at) VALUES (?, 'person', ?, ?, ?)").run(id, name, now, now);
  db.prepare('INSERT INTO entity_mentions (entity_id, record_id, quote, created_at, name) VALUES (?, ?, ?, ?, ?)').run(id, rec, name, now, name);
  return id;
}

describe('QC332-1: an entry\'s kept aliases are checked with an edit that leaves them', () => {
  it('a rename completing a credential with a kept alias is refused', () => {
    const { db } = makeDeps();
    const id = entity(db, 'Ana Ruiz');
    updateEntity(db, id, { aliases: ['"TestOnly42!AB"'] });
    expect(() => updateEntity(db, id, { name: 'DB_PASSWORD =' })).toThrow(/would contain/);
    expect((db.prepare('SELECT name FROM entities WHERE id = ?').get(id) as { name: string }).name).toBe('Ana Ruiz');
  });
});

describe('QC332-2: a merge is checked as the merged entry', () => {
  it('a name in one entry and its value in the other refuse the merge, changing nothing', () => {
    const { db } = makeDeps();
    const into = entity(db, 'Ana Ruiz');
    const from = entity(db, 'Ana R');
    updateEntity(db, into, { name: 'DB_PASSWORD =' });
    updateEntity(db, from, { note: '"TestOnly42!AB"' });
    expect(() => mergeEntities(db, from, into)).toThrow(MergeError);
    expect(db.prepare('SELECT COUNT(*) AS n FROM entities').get()).toEqual({ n: 2 });
    expect((db.prepare('SELECT note FROM entities WHERE id = ?').get(into) as { note: string | null }).note).toBeNull();
  });

  it('an ordinary merge still works', () => {
    const { db } = makeDeps();
    const into = entity(db, 'Ana Ruiz');
    const from = entity(db, 'Ana R');
    updateEntity(db, from, { note: 'Runs the Dublin office.' });
    expect(mergeEntities(db, from, into)).toBe(true);
  });
});

describe('QC332-3: a project the owner moved a record into is decided', () => {
  it("a later collected record under it isn't asked about", () => {
    const { db } = makeDeps();
    const note = insertRecord(db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    ownerEditRecord(db, note, { project: 'Atlas' });
    insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source', project: 'Atlas' });
    expect(newProjectNames(db)).toEqual([]);
  });
});
