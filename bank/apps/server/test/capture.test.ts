import { describe, expect, it } from 'vitest';
import { capture, normalizeUrl } from '../src/capture.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { readable } from '../src/memory.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { getRecord, insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('fast capture (H)', () => {
  it('keeps a page as a source record with its address and capture time; the same page again is the same record', () => {
    const { db } = makeDeps();
    expect(normalizeUrl('https://user:pw@Example.com/a?utm_source=x&id=3#top')).toBe('https://example.com/a?id=3');
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    const a = capture(db, { kind: 'page', title: 'Launch post', url: 'https://example.com/launch?utm_medium=email', text: 'The launch is in March.' });
    expect(a.status).toBe('created');
    const r = getRecord(db, a.record_id)!;
    expect(r).toMatchObject({ kind: 'source', source: 'capture', type: 'webpage', source_ref: 'url:https://example.com/launch' });
    expect(r.observed_at).toBeTruthy();
    expect(capture(db, { kind: 'page', title: 'Launch post', url: 'https://example.com/launch', text: 'The launch is in March.' })).toMatchObject({ status: 'unchanged', record_id: a.record_id });
    expect(capture(db, { kind: 'page', title: 'Launch post', url: 'https://example.com/launch#x', text: 'The launch is in April.' })).toMatchObject({ status: 'updated', record_id: a.record_id });
  });

  it('a conversation or meeting keeps when it happened; text already in the bank isn’t saved twice unless asked', () => {
    const { db } = makeDeps();
    const m = capture(db, { kind: 'meeting', title: 'Supplier call', text: 'Ana will send the quote by Friday.', occurred_at: '2026-10-30' });
    expect(getRecord(db, m.record_id)!.source_created_at).toBe('2026-10-30T12:00:00.000Z');
    insertRecord(db, { kind: 'source', type: 'note', title: 'Mine', source: 'manual', bodyMd: 'A note I already have.', originKind: 'owner', reviewState: 'confirmed' });
    expect(capture(db, { kind: 'document', title: 'Paste', text: 'A note I already have.' }).status).toBe('duplicate');
    expect(capture(db, { kind: 'document', title: 'Paste', text: 'A note I already have.', keep_duplicate: true }).status).toBe('created');
    expect(() => capture(db, { kind: 'meeting', title: 'Later', text: 'x', occurred_at: '2999-01-01' })).toThrow(/future/);
    expect(() => capture(db, { kind: 'page', title: 'No address', text: 'x' })).toThrow(/address/);
  });

  it('a capture the owner deleted isn’t brought back by capturing it again; credentials are redacted', () => {
    const { db, config } = makeDeps();
    const a = capture(db, { kind: 'page', title: 'P', url: 'https://example.com/p', text: 'Page text.' });
    requestDeletion(db, [a.record_id]);
    purgeDeletions(db, { artifactsDir: config.artifactsDir, backupsDir: config.backupsDir });
    expect(() => capture(db, { kind: 'page', title: 'P', url: 'https://example.com/p', text: 'Page text.' })).toThrow(/deleted/);
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    const s = capture(db, { kind: 'document', title: 'Config', text: `token ${key} here` });
    expect(getRecord(db, s.record_id)!.body_md).not.toContain(key);
  });
});

describe('QC398', () => {
  it('QC398-1: a credential in the address or project is refused', () => {
    const { db } = makeDeps();
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    expect(() => capture(db, { kind: 'page', title: 'P', url: `https://example.com/p?access_token=${key}`, text: 'Page.' })).toThrow(/credential/);
    expect(() => capture(db, { kind: 'document', title: 'P', text: 'Doc.', project: `token ${key}` })).toThrow(/credential/);
  });

  it('QC398-2: a long run of spaces is cleaned at once', () => {
    const { db } = makeDeps();
    const t = Date.now();
    capture(db, { kind: 'document', title: 'Spaces', text: `text${' '.repeat(200_000)}x` });
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('QC398-3: the Sources screen’s rules for captures apply', () => {
    const { db } = makeDeps();
    db.prepare("INSERT INTO source_rules (source, mode, updated_at) VALUES ('capture', 'off', ?)").run(new Date().toISOString());
    expect(() => capture(db, { kind: 'document', title: 'Doc', text: 'Doc.' })).toThrow(/turned off/);
  });

  it('QC398-8 and 11: an app’s route fragment keeps pages apart; tomorrow is refused', () => {
    const { db } = makeDeps();
    expect(normalizeUrl('https://example.test/app#/documents/one')).toBe('https://example.test/app#/documents/one');
    expect(normalizeUrl('https://example.test/app#section-2')).toBe('https://example.test/app');
    const tomorrow = new Date(Date.now() + 86400_000).toISOString().slice(0, 10);
    expect(() => capture(db, { kind: 'meeting', title: 'M', text: 'Notes.', occurred_at: tomorrow })).toThrow(/future/);
    expect(() => capture(db, { kind: 'meeting', title: 'M', text: 'Notes.', occurred_at: new Date(Date.now() + 3600_000).toISOString() })).toThrow(/future/);
  });
});

describe('QC399', () => {
  it('QC399-1: every tag given is kept, a privacy tag included', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    setPrincipalPolicy(db, bot.id, null, JSON.stringify({ read: { everything: true, team: false, allow: [], deny: [] }, write: { project: 'Inbox', perHour: 60 } }));
    const out = capture(db, { kind: 'document', title: 'Private', text: 'Private notes.', tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'owner-only'] });
    expect((db.prepare("SELECT 1 FROM record_tags WHERE record_id = ? AND tag = 'owner-only'").get(out.record_id))).toBeTruthy();
    expect(readable(db, getPrincipal(db, bot.id)!, out.record_id)).toBe(false);
  });

  it('QC399-2: an escaped credential beside a malformed escape is refused', () => {
    const { db } = makeDeps();
    const tail = 'a1B2c3D4e5'.repeat(4).slice(0, 36);
    expect(() => capture(db, { kind: 'page', title: 'P', url: `https://example.test/%67hp_${tail}/%FF`, text: 'Page.' })).toThrow(/credential/);
    // An ordinary percent in an address is fine.
    expect(capture(db, { kind: 'page', title: 'Sale', url: 'https://example.test/sale?off=100%25', text: 'Sale page.' }).status).toBe('created');
  });

  it('QC399-4: a project aliased to none is admitted as none, not as the default', () => {
    const { db } = makeDeps();
    db.prepare("INSERT INTO project_aliases (alias_folded, alias, canonical, created_at) VALUES ('old stuff', 'Old stuff', NULL, ?)").run(new Date().toISOString());
    db.prepare("INSERT INTO source_rules (source, mode, include, exclude, default_project, tags, privacy, review, min_chars, updated_at) VALUES ('capture', 'collect', '[\"Work\"]', '[]', 'Work', '[]', 'normal', 'unreviewed', 0, ?)").run(new Date().toISOString());
    expect(() => capture(db, { kind: 'document', title: 'Doc', text: 'Doc text.', project: 'Old stuff' })).toThrow(/not one this source collects/);
  });

  it('QC399-7: a date that isn’t on the calendar is refused', () => {
    const { db } = makeDeps();
    expect(() => capture(db, { kind: 'meeting', title: 'M', text: 'Notes.', occurred_at: '2025-02-31' })).toThrow(/calendar/);
    expect(capture(db, { kind: 'meeting', title: 'M', text: 'Notes 2.', occurred_at: '2024-02-29' }).status).toBe('created');
  });
});
