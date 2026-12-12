import { describe, expect, it } from 'vitest';
import { latestBriefings } from '../src/briefings.js';
import { updateEntity } from '../src/people.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { findSecretsAcross, TooManyToCheck } from '../src/secrets.js';
import { newId, nowIso } from '../src/util.js';
import { createProfile, decideGuide, getGuide, recordPosted, setAccess } from '../src/voice.js';
import { makeDeps } from './helpers.js';

describe('QC342-1: a confirmed guide is checked with the exemplar reasons it keeps', () => {
  it("an edit to the guide's text completing a credential with a reason refuses the confirmation", () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const post = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping the quiet version today.' }] }).items[0]!.item_id!;
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, items_considered, created_at) VALUES ('vg_y', ?, 1, 'proposed', '# Guide', '[]', ?, '[]', ?)").run(
      tom.id,
      JSON.stringify([{ item_id: post, reason: '"TestOnly42!AB"' }]),
      nowIso(),
    );
    expect(() => decideGuide(db, 'vg_y', 'confirm', { guide_md: 'DB_PASSWORD =' })).toThrow(/credential|contain/);
    expect(getGuide(db, 'vg_y').status).toBe('proposed');
    // As proposed, it is fine.
    expect(decideGuide(db, 'vg_y', 'confirm').status).toBe('confirmed');
  });
});

describe('QC342-2: an edit compares only what it adds, and every comparison is bounded', () => {
  it('an entry with many kept names is edited quickly; a new name completing one with a kept name is still refused', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'Ana spoke.', originKind: 'source' });
    const id = newId('ent');
    const now = nowIso();
    const names = Array.from({ length: 2000 }, (_, i) => `Ana variant ${i}`);
    db.prepare("INSERT INTO entities (id, kind, name, note_names, created_at, updated_at) VALUES (?, 'person', 'Ana', ?, ?, ?)").run(id, JSON.stringify([...names, '"TestOnly42!AB"']), now, now);
    db.prepare("INSERT INTO entity_mentions (entity_id, record_id, quote, created_at, name) VALUES (?, ?, 'Ana', ?, 'Ana')").run(id, rec, now);
    const t = Date.now();
    expect(updateEntity(db, id, { note: 'Runs the Dublin office.' })).toMatchObject({ note: 'Runs the Dublin office.' });
    expect(Date.now() - t).toBeLessThan(3000);
    expect(() => updateEntity(db, id, { name: 'DB_PASSWORD =' })).toThrow(/would contain/);
  });

  it('findSecretsAcross refuses what is too large and stops at the first found', () => {
    expect(() => findSecretsAcross(Array.from({ length: 1000 }, (_, i) => `field ${i}`))).toThrow(TooManyToCheck);
    expect(findSecretsAcross(['DB_PASSWORD =', 'x', '"TestOnly42!AB"']).length).toBeGreaterThan(0);
  });
});

describe('QC342-3: Today leaves out rejected briefings', () => {
  it('the latest briefing and weekly review the owner rejected are not shown', () => {
    const { db } = makeDeps();
    const older = insertRecord(db, { kind: 'derived', type: 'briefing', title: 'Monday', source: 'chatgpt', bodyMd: 'Older.', originKind: 'ai' });
    db.prepare("UPDATE records SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(older);
    const latest = insertRecord(db, { kind: 'derived', type: 'briefing', title: 'Tuesday', source: 'chatgpt', bodyMd: 'Latest.', originKind: 'ai' });
    const weekly = insertRecord(db, { kind: 'derived', type: 'weekly-review', title: 'Week', source: 'chatgpt', bodyMd: 'Week.', originKind: 'ai' });
    expect(latestBriefings(db)).toMatchObject({ morning: { id: latest }, weekly: { id: weekly } });
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id IN (?, ?)").run(latest, weekly);
    expect(latestBriefings(db)).toMatchObject({ morning: { id: older }, weekly: null });
  });
});
