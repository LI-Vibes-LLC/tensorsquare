import { describe, expect, it } from 'vitest';
import { updateCommitment } from '../src/commitments.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createProfile, deleteItem, getProfile, recordPosted, setAccess, voiceContext, withoutQuoted } from '../src/voice.js';
import { newId, nowIso } from '../src/util.js';
import { makeDeps } from './helpers.js';

describe('QC348-1: a deleted Voice item leaves the guides that quote it', () => {
  it("its words go from every guide version and from a queued distillation's copy; ids stay", () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const secretPost = 'Closing the Brightwater acquisition on Friday, keep it quiet until then';
    const kept = 'Shipping the new onboarding flow today, feedback welcome';
    const [gone, stays] = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: secretPost }, { channel: 'x-post', text: kept }] }).items.map((i) => i.item_id!);
    const quote = `He writes short, direct updates ("${secretPost}") and plain launches ("${kept}").`;
    const rules = JSON.stringify([{ id: 'R01', text: `Short status lines, as in "closing the Brightwater acquisition on Friday".`, kind: 'do', status: 'confirmed', evidence: [gone] }]);
    const exemplars = JSON.stringify([{ item_id: gone, reason: `"${secretPost}" is the house style.` }]);
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, changelog_md, items_considered, created_at) VALUES ('vg_q', ?, 1, 'confirmed', ?, ?, ?, ?, '[]', ?)").run(
      tom.id,
      quote,
      rules,
      exemplars,
      `Learned from "${secretPost}".`,
      nowIso(),
    );
    const wid = newId('wrk');
    db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, created_at, updated_at) VALUES (?, 'voice-distill', 'done', '[]', 0, ?, ?, ?)").run(
      wid,
      JSON.stringify({ profile_id: tom.id, current_guide_md: quote, current_rules: JSON.parse(rules), items: [] }),
      nowIso(),
      nowIso(),
    );
    deleteItem(db, gone!);
    const g = db.prepare("SELECT guide_md, rules, exemplars, changelog_md FROM voice_guides WHERE id = 'vg_q'").get() as Record<string, string>;
    const all = JSON.stringify(g) + (db.prepare('SELECT params FROM work_items WHERE id = ?').get(wid) as { params: string }).params;
    expect(all).not.toMatch(/Brightwater/i);
    expect(g.guide_md).toContain(kept); // another item's words stay
    expect(g.guide_md).toContain('[removed: deleted voice item]');
    expect(g.rules).toContain(gone!); // the id stays as a tombstone
    const ctx = JSON.stringify(voiceContext(db, getProfile(db, tom.id)));
    expect(ctx).not.toMatch(/Brightwater/i);
    expect(stays).toBeTruthy();
  });

  it('only runs of six words (or a short item whole) count, whatever the case, spacing and punctuation', () => {
    expect(withoutQuoted('Uses "let\'s go" openers.', ['let\'s go team, big launch day today everyone'])).toBe('Uses "let\'s go" openers.');
    expect(withoutQuoted('As in: BIG launch  day today, everyone!', ['big launch day today everyone'])).toBe('As in: [removed: deleted voice item]');
    expect(withoutQuoted('ok', ['ok'])).toBe('ok');
  });
});

describe('QC348-3: an invalid due date is refused, never stored as none', () => {
  it('keeps the deadline it had; an explicit null removes it', () => {
    const { db } = makeDeps();
    const id = newId('cmt');
    const now = nowIso();
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Call', source: 'manual', bodyMd: 'I will send the deck.', originKind: 'owner' });
    db.prepare(
      "INSERT INTO commitments (id, kind, text, quote, source_record_id, status, owner_set, fingerprint, due_date, created_at, updated_at) VALUES (?, 'commitment', 'Send the deck', 'I will send the deck.', ?, 'open', 0, 'f', '2026-11-05', ?, ?)",
    ).run(id, src, now, now);
    expect(() => updateCommitment(db, id, { due_date: '2026-02-30' }, now)).toThrow(/real date/);
    expect(() => updateCommitment(db, id, { due_date: '2150-01-01' }, now)).toThrow(/real date/);
    expect((db.prepare('SELECT due_date FROM commitments WHERE id = ?').get(id) as { due_date: string }).due_date).toBe('2026-11-05');
    const out = updateCommitment(db, id, { due_date: null }, now);
    expect(out !== 'changed' && out?.due_date).toBeNull();
  });
});
