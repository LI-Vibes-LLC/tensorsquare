import { describe, expect, it } from 'vitest';
import { afterPeople, entityDetail, listEntities, updateEntity } from '../src/people.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC147', () => {
  it('a person the owner edited stays listed once nothing mentions them', () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Kickoff', source: 'manual', bodyMd: 'Ana Ruiz and Bo Chen met.', originKind: 'owner', reviewState: 'confirmed' });
    afterPeople(db, src, null as unknown as string, [
      { kind: 'person', name: 'Ana Ruiz', quote: 'Ana Ruiz' },
      { kind: 'person', name: 'Bo Chen', quote: 'Bo Chen' },
    ]);
    const ana = listEntities(db, { q: 'ana' }, 'owner')[0]!;
    updateEntity(db, ana.id, { note: 'Prefers mornings.' });
    // A replacement reading names only Bo: Ana (edited) stays, with no mentions.
    afterPeople(db, src, null as unknown as string, [{ kind: 'person', name: 'Bo Chen', quote: 'Bo Chen' }]);
    expect(listEntities(db, {}, 'owner').map((e) => [e.name, e.mentions])).toEqual([
      ['Bo Chen', 1],
      ['Ana Ruiz', 0],
    ]);
    expect(listEntities(db, { q: 'ruiz' }, 'owner').map((e) => e.id)).toEqual([ana.id]);
    expect(entityDetail(db, ana.id, 'owner')!.note).toBe('Prefers mornings.');
    // Its only source deleted: Bo (not edited) no longer counts; Ana is still there.
    db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(src);
    expect(listEntities(db, {}, 'owner').map((e) => e.name)).toEqual(['Ana Ruiz']);
  });
});
