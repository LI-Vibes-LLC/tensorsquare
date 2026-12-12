import { describe, expect, it } from 'vitest';
import { validateCommitments } from '../src/commitments.js';
import { validatePeople } from '../src/people.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, type RecordRow } from '../src/records.js';
import { createProfile, getItem, recordDrafts, recordPosted, resolveAmbiguous, setAccess } from '../src/voice.js';
import { makeDeps } from './helpers.js';

function voice() {
  const { db } = makeDeps();
  const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
  const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
  setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
  return { db, bot, tom };
}

describe('QC336-1: voice items made from a draft are checked with the draft', () => {
  it('a rejection whose note completes a credential with the draft is refused, and the draft stays open', () => {
    const { db, bot, tom } = voice();
    const d = recordDrafts(db, bot, tom, { drafts: [{ draft_key: 'D1', channel: 'x-post', text: 'Shipping today. DB_PASSWORD =' }] })[0]!.item_id!;
    const out = recordPosted(db, bot, tom, { rejected: [{ draft_key: 'D1', note: '"TestOnly42!AB"' }] });
    expect(out.rejected[0]).toMatchObject({ status: 'error' });
    expect(getItem(db, d).status).toBe('open');
    expect(db.prepare("SELECT COUNT(*) AS n FROM voice_items WHERE kind = 'rejection'").get()).toEqual({ n: 0 });
  });

  it('a post paired to a draft by its key is checked with it', () => {
    const { db, bot, tom } = voice();
    const d = recordDrafts(db, bot, tom, { drafts: [{ draft_key: 'D2', channel: 'x-post', text: 'Shipping today. DB_PASSWORD =' }] })[0]!.item_id!;
    const out = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', draft_key: 'D2', text: '"TestOnly42!AB"' }] });
    expect(out.items[0]).toMatchObject({ status: 'error' });
    expect(getItem(db, d).status).toBe('open');
  });

  it("the owner's matching of an unsettled post to a draft is checked too", () => {
    const { db, bot, tom } = voice();
    const d = recordDrafts(db, bot, tom, { drafts: [{ draft_key: 'D3', channel: 'x-post', text: 'Notes for later. DB_PASSWORD =' }] })[0]!.item_id!;
    const post = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: '"TestOnly42!AB"' }] }).items[0]!.item_id!;
    db.prepare("UPDATE voice_items SET status = 'ambiguous', kind = 'original' WHERE id = ?").run(post);
    expect(() => resolveAmbiguous(db, post, d)).toThrow(/credential|contain/);
    expect(getItem(db, d).status).toBe('open');
    expect(getItem(db, post).kind).toBe('original');
  });

  it('ordinary rejections and pairs are recorded', () => {
    const { db, bot, tom } = voice();
    recordDrafts(db, bot, tom, { drafts: [{ draft_key: 'D4', channel: 'x-post', text: 'Shipping the quiet version today.' }, { draft_key: 'D5', channel: 'x-post', text: 'Another idea.' }] });
    const out = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', draft_key: 'D4', text: 'Shipping the quiet version.' }], rejected: [{ draft_key: 'D5', note: 'Off topic.' }] });
    expect(out.items[0]).toMatchObject({ status: 'recorded', kind: 'pair' });
    expect(out.rejected[0]).toMatchObject({ status: 'recorded', kind: 'rejection' });
  });
});

describe('QC336-2: submitted items and people are checked field by field', () => {
  const source = () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Ana said: "TestOnly42!AB" and we kept the price.', originKind: 'source' });
    return new Map<string, RecordRow>([[id, getRecord(db, id)!]]);
  };

  it('a decision whose text and quote form a credential, with another field between them, is refused', () => {
    const records = source();
    const out = validateCommitments([{ kind: 'decision', text: 'DB_PASSWORD =', who: 'Ana', quote: '"TestOnly42!AB"' }], records);
    expect(out.errors.join(' ')).toMatch(/credential|password|secret/i);
  });

  it('a person whose name and quote form one is refused', () => {
    const records = source();
    const out = validatePeople([{ kind: 'person', name: 'DB_PASSWORD =', role: 'Engineer', quote: '"TestOnly42!AB"' }], records);
    expect(out.errors.join(' ')).toMatch(/credential|password|secret/i);
  });

  it('ordinary items pass', () => {
    const records = source();
    expect(validateCommitments([{ kind: 'decision', text: 'Keep the price', who: 'Ana', quote: 'we kept the price' }], records).errors).toEqual([]);
  });
});
