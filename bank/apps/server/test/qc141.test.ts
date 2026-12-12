import { describe, expect, it } from 'vitest';
import { afterBriefing } from '../src/briefings.js';
import { getRecord, insertRecord } from '../src/records.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps } from './helpers.js';

describe('QC141', () => {
  it("an older day's briefing finished late doesn't replace a newer one", () => {
    const { db } = makeDeps();
    const input = insertRecord(db, { kind: 'source', type: 'note', title: 'Input', source: 'manual', bodyMd: 'Input.', originKind: 'owner' });
    const brief = (day: string) => {
      const w = createWorkItem(db, 'briefing', [input], false, { kind: 'morning', key: day, date: day });
      const id = insertRecord(db, { kind: 'derived', type: 'briefing', title: `Briefing ${day}`, source: 'ai', bodyMd: `Briefing for ${day}.`, originKind: 'ai' });
      db.prepare("UPDATE work_items SET status = 'done', result_record_id = ? WHERE id = ?").run(id, w);
      afterBriefing(db, { kind: 'morning', key: day, date: day }, id);
      return id;
    };
    const tuesday = brief('2026-10-27');
    const monday = brief('2026-10-26'); // finished after Tuesday's
    expect(getRecord(db, tuesday)!.lifecycle_state).toBe('active');
    expect(getRecord(db, monday)!.lifecycle_state).toBe('superseded');
  });
});