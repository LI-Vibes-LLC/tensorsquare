import { describe, expect, it } from 'vitest';
import { afterPeople, entityDetail, listEntities, updateEntity } from '../src/people.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC159', () => {
  it("an alias with a comma survives saving a person's note, and saving it as one alias", () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Call', source: 'manual', bodyMd: 'Jane Doe joined the call.', originKind: 'owner', reviewState: 'confirmed' });
    afterPeople(db, src, null as unknown as string, [{ kind: 'person', name: 'Jane Doe', quote: 'Jane Doe' }]);
    const jane = listEntities(db, {}, 'owner')[0]!;
    updateEntity(db, jane.id, { aliases: ['Doe, Jane'] });
    expect(entityDetail(db, jane.id, 'owner')!.aliases).toContain('Doe, Jane');
    // The People screen sends aliases only when they were edited: a note-only save leaves them alone.
    updateEntity(db, jane.id, { name: 'Jane Doe', note: 'Prefers email.' });
    expect(entityDetail(db, jane.id, 'owner')!.aliases).toContain('Doe, Jane');
    expect(entityDetail(db, jane.id, 'owner')!.aliases).not.toContain('Doe');
  });
});
