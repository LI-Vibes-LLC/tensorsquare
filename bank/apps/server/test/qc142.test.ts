import { describe, expect, it } from 'vitest';
import { listCommitments } from '../src/commitments.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC142', () => {
  it("a commitment follows its record's project, and a person's are selected before the limit", () => {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Meeting', source: 'manual', bodyMd: 'Alice will send the deck.', originKind: 'owner', project: 'Alpha' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Other', source: 'manual', bodyMd: 'Other.', originKind: 'owner' });
    const now = new Date().toISOString();
    const ins = db.prepare("INSERT INTO commitments (id, kind, text, who, quote, source_record_id, project, status, owner_set, fingerprint, created_at, updated_at) VALUES (?, 'commitment', ?, ?, 'q', ?, ?, 'open', 0, ?, ?, ?)");
    for (let i = 0; i < 510; i++) ins.run(`cmt_u${i}`, `Unrelated ${i}`, null, other, null, `fu${i}`, now, now);
    ins.run('cmt_alice', 'Send the deck', 'Alice', src, 'Alpha', 'fa', now, now);
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_alice', 'person', 'Alice', NULL, 0, ?, ?)").run(now, now);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, quote, created_at, name) VALUES ('ent_alice', ?, ?, 'Alice will send', ?, 'Alice')").run(src, src, now);
    expect(listCommitments(db, { kind: 'commitment', status: 'all', limit: 500, person: { id: 'ent_alice', names: ['Alice'] } }, 'owner').map((c) => c.id)).toEqual(['cmt_alice']);
    ownerEditRecord(db, src, { project: 'Beta' });
    expect(listCommitments(db, { kind: 'commitment', project: 'Beta' }, 'owner').map((c) => c.id)).toEqual(['cmt_alice']);
    expect(listCommitments(db, { kind: 'commitment', project: 'Alpha' }, 'owner')).toEqual([]);
    // A name with an accented capital matches however it is written.
    db.prepare("INSERT INTO commitments (id, kind, text, who, quote, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_el', 'commitment', 'Send it', 'ÉLODIE', 'q', ?, 'open', 0, 'fe', ?, ?)").run(src, now, now);
    db.prepare("INSERT INTO entities (id, kind, name, note, owner_set, created_at, updated_at) VALUES ('ent_el', 'person', 'Élodie', NULL, 0, ?, ?)").run(now, now);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, result_record_id, quote, created_at, name) VALUES ('ent_el', ?, ?, 'Élodie', ?, 'Élodie')").run(src, src, now);
    expect(listCommitments(db, { kind: 'commitment', status: 'all', person: { id: 'ent_el', names: ['Élodie'] } }, 'owner').map((c) => c.id)).toEqual(['cmt_el']);
  });
});