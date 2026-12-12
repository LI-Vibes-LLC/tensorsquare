import { describe, expect, it } from 'vitest';
import { updateCommitment } from '../src/commitments.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { findSecrets, findSecretsAcross } from '../src/secrets.js';
import { createProfile, getItem, recordPosted, setAccess, updateItem } from '../src/voice.js';
import { makeDeps } from './helpers.js';

describe('findSecretsAcross', () => {
  it('finds a credential split between any two fields, in either order', () => {
    expect(findSecrets('Ana\n"TestOnly42!AB"')).toEqual([]);
    expect(findSecretsAcross(['DB_PASSWORD =', 'Ana', '"TestOnly42!AB"']).length).toBeGreaterThan(0);
    expect(findSecretsAcross(['"TestOnly42!AB"', 'Ana', 'DB_PASSWORD =']).length).toBeGreaterThan(0);
    expect(findSecretsAcross(['Ana', null, undefined, ''])).toEqual([]);
  });
});

describe('QC335-1: a commitment edit is checked with the reason and quote it keeps', () => {
  function item(why: string | null, quote: string) {
    const { db } = makeDeps();
    const src = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Worked.', originKind: 'source' });
    db.prepare("INSERT INTO commitments (id, kind, text, quote, why, source_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_q', 'decision', 'Keep it', ?, ?, ?, 'open', 0, 'f', 'x', 'x')").run(quote, why, src);
    return db;
  }

  it('a text edit completing one with the quote is refused', () => {
    const db = item(null, '"TestOnly42!AB"');
    expect(() => updateCommitment(db, 'cmt_q', { text: 'DB_PASSWORD =' })).toThrow(/would contain/);
    expect((db.prepare("SELECT text FROM commitments WHERE id = 'cmt_q'").get() as { text: string }).text).toBe('Keep it');
  });

  it('a who edit completing one with the reason is refused', () => {
    const db = item('"TestOnly42!AB"', 'Keep it.');
    expect(() => updateCommitment(db, 'cmt_q', { who: 'DB_PASSWORD =' })).toThrow(/would contain/);
  });

  it('an ordinary edit is saved', () => {
    const db = item('Volume held.', 'Keep it.');
    expect(updateCommitment(db, 'cmt_q', { text: 'Keep the price', who: 'Ana' })).toMatchObject({ text: 'Keep the price', who: 'Ana' });
  });
});

describe('QC335-2: a voice note is checked with the post it belongs to', () => {
  it('a note completing a credential with the post is refused; an ordinary note is saved', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const id = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping today. DB_PASSWORD =' }] }).items[0]!.item_id!;
    expect(() => updateItem(db, id, { note: '"TestOnly42!AB"' })).toThrow(/credential|contain/);
    expect(getItem(db, id).note).toBeNull();
    expect(updateItem(db, id, { note: 'Short on purpose.' }).note).toBe('Short on purpose.');
  });
});
