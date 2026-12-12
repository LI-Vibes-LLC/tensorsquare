import { describe, expect, it } from 'vitest';
import { changeOwnerPassword, createOwner, MAX_PASSWORD_LENGTH, ownerGeneration, verifyOwnerLogin } from '../src/auth/owner.js';
import { forgetRecordMentions, updateEntity } from '../src/people.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC347-2: deletion cleanup is a new version of a People entry', () => {
  it('an editor opened before a deletion changed the name is refused, and the cleanup stays', () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Mrs. Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Ana Ruiz called.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_q', 'person', 'Mrs. Ana Ruiz', 0, 'x', 'v1')").run();
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Mrs. Ana Ruiz', 'ent_q')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_q', ?, NULL, NULL, NULL, 'Mrs. Ana Ruiz signed.', 'x', 'Mrs. Ana Ruiz'), ('ent_q', ?, NULL, NULL, NULL, 'Ana Ruiz called.', 'x', 'Ana Ruiz')").run(a, b);
    db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_q', ?, 'Mrs. Ana Ruiz', 'Mrs. Ana Ruiz signed.'), ('ent_q', ?, 'Ana Ruiz', 'Ana Ruiz called.')").run(a, b);
    db.transaction(() => forgetRecordMentions(db, a))();
    const after = db.prepare("SELECT name, updated_at, owner_set FROM entities WHERE id = 'ent_q'").get() as { name: string; updated_at: string; owner_set: number };
    expect(after.name).toBe('Ana Ruiz');
    expect(after.updated_at).not.toBe('v1');
    expect(updateEntity(db, 'ent_q', { name: 'Mrs. Ana Ruiz', expectedUpdatedAt: 'v1' })).toBe('changed');
    expect(db.prepare("SELECT name, owner_set FROM entities WHERE id = 'ent_q'").get()).toEqual({ name: 'Ana Ruiz', owner_set: 0 });
  });

  it('a deletion that leaves the name and aliases as they were changes no version', () => {
    const { db } = makeDeps();
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'Ana Ruiz signed.', originKind: 'owner', reviewState: 'confirmed' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'Ana Ruiz called.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("INSERT INTO entities (id, kind, name, owner_set, created_at, updated_at) VALUES ('ent_r', 'person', 'Ana Ruiz', 0, 'x', 'v1')").run();
    db.prepare("INSERT INTO entity_aliases (kind, alias_key, alias, entity_id) VALUES ('person', 'ana ruiz', 'Ana Ruiz', 'ent_r')").run();
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, role, organization, quote, created_at, name) VALUES ('ent_r', ?, NULL, NULL, NULL, 'Ana Ruiz signed.', 'x', 'Ana Ruiz'), ('ent_r', ?, NULL, NULL, NULL, 'Ana Ruiz called.', 'x', 'Ana Ruiz')").run(a, b);
    db.prepare("INSERT INTO entity_mention_names (entity_id, record_id, name, quote) VALUES ('ent_r', ?, 'Ana Ruiz', 'Ana Ruiz signed.'), ('ent_r', ?, 'Ana Ruiz', 'Ana Ruiz called.')").run(a, b);
    db.transaction(() => forgetRecordMentions(db, a))();
    expect(db.prepare("SELECT updated_at FROM entities WHERE id = 'ent_r'").get()).toEqual({ updated_at: 'v1' });
  });
});

describe('QC347-3: one password limit', () => {
  it('creation and change refuse a password longer than sign-in accepts; the longest accepted signs in', async () => {
    const { db } = makeDeps();
    await expect(createOwner(db, { username: 'tom', password: 'x'.repeat(MAX_PASSWORD_LENGTH + 1), totpSecret: 'JBSWY3DPEHPK3PXP' })).rejects.toThrow(/at most/);
    const longest = 'p'.repeat(MAX_PASSWORD_LENGTH);
    const codes = await createOwner(db, { username: 'tom', password: longest, totpSecret: 'JBSWY3DPEHPK3PXP' });
    expect((await verifyOwnerLogin(db, longest, codes[0]!)).ok).toBe(true);
    await expect(changeOwnerPassword(db, 'q'.repeat(MAX_PASSWORD_LENGTH + 1), ownerGeneration(db)!)).rejects.toThrow(/at most/);
  }, 30_000);
});
