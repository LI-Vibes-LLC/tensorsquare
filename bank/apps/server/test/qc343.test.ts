import { describe, expect, it } from 'vitest';
import { afterBriefing, latestBriefings } from '../src/briefings.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { nowIso } from '../src/util.js';
import { applyDistill, createProfile, decideGuide, getGuide, recordPosted, setAccess } from '../src/voice.js';
import { makeDeps } from './helpers.js';

describe("QC343-1: a guide's changelog is checked with the guide", () => {
  it('an edited confirmation completing a credential with the changelog is refused', () => {
    const { db } = makeDeps();
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    db.prepare("INSERT INTO voice_guides (id, profile_id, version, status, guide_md, rules, exemplars, changelog_md, items_considered, created_at) VALUES ('vg_z', ?, 1, 'proposed', '# Guide', '[]', '[]', ?, '[]', ?)").run(
      tom.id,
      '"TestOnly42!AB"',
      nowIso(),
    );
    expect(() => decideGuide(db, 'vg_z', 'confirm', { guide_md: 'DB_PASSWORD =' })).toThrow(/credential|contain/);
    expect(getGuide(db, 'vg_z').status).toBe('proposed');
  });

  it('a proposal whose text and changelog form one is refused, and stores nothing', () => {
    const { db } = makeDeps();
    const bot = createPrincipal(db, { kind: 'agent', name: 'Fenna' });
    const tom = createProfile(db, { name: 'Tom', channels: ['x-post'] });
    setAccess(db, tom.id, [{ principal_id: bot.id, role: 'writer' }]);
    const item = recordPosted(db, bot, tom, { items: [{ channel: 'x-post', text: 'Shipping the quiet version today.' }] }).items[0]!.item_id!;
    const params = { profile_id: tom.id, base_version: 0, items: [{ item_id: item }] };
    const meta = (summary: string) => ({ work_id: 'wrk_vd', model: 'gpt-6.1-sol', summary_md: summary, principal_id: bot.id });
    expect(() => applyDistill(db, params, { guide_md: 'DB_PASSWORD =', rules: [], exemplars: [] }, meta('"TestOnly42!AB"'))).toThrow(/credential|contain/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM voice_guides').get()).toEqual({ n: 0 });
    // An ordinary proposal is stored.
    expect(applyDistill(db, params, { guide_md: '# How Tom writes', rules: [], exemplars: [] }, meta('First guide.')).version).toBe(1);
  });
});

describe('QC343-2: rejecting the latest briefing shows the one before', () => {
  it('two briefings completed in turn, the newer rejected: the older (superseded) is shown', () => {
    const { db } = makeDeps();
    const brief = (day: string) => {
      const id = insertRecord(db, { kind: 'derived', type: 'briefing', title: `Briefing ${day}`, source: 'chatgpt', bodyMd: `For ${day}.`, originKind: 'ai' });
      db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, result_record_id, created_at, updated_at) VALUES (?, 'briefing', 'done', '[]', 0, ?, ?, ?, ?)").run(
        `wrk_${day}`,
        JSON.stringify({ kind: 'morning', key: day }),
        id,
        nowIso(),
        nowIso(),
      );
      afterBriefing(db, { kind: 'morning', key: day }, id);
      return id;
    };
    const mon = brief('2026-10-26');
    const tue = brief('2026-10-27');
    expect(latestBriefings(db).morning).toMatchObject({ id: tue });
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(tue);
    expect(latestBriefings(db).morning).toMatchObject({ id: mon });
  });

  it("an older day's briefing finished late never outranks the newer day's", () => {
    const { db } = makeDeps();
    const make = (day: string) => {
      const id = insertRecord(db, { kind: 'derived', type: 'briefing', title: `Briefing ${day}`, source: 'chatgpt', bodyMd: `For ${day}.`, originKind: 'ai' });
      db.prepare("INSERT INTO work_items (id, task, status, input_record_ids, is_fixture, params, result_record_id, created_at, updated_at) VALUES (?, 'briefing', 'done', '[]', 0, ?, ?, ?, ?)").run(
        `wrk_${day}`,
        JSON.stringify({ kind: 'morning', key: day }),
        id,
        nowIso(),
        nowIso(),
      );
      afterBriefing(db, { kind: 'morning', key: day }, id);
      return id;
    };
    const tue = make('2026-10-27');
    const mon = make('2026-10-26'); // finished after Tuesday's: stored superseded
    const wed = make('2026-10-28');
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(wed);
    expect(latestBriefings(db).morning).toMatchObject({ id: tue });
    expect(mon).toBeTruthy();
  });
});
