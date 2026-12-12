import { describe, expect, it } from 'vitest';
import { BRIEFING_TASK, scheduleBriefings } from '../src/briefings.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC150', () => {
  it("a long record's unusable digest gives way to the record in the briefing", () => {
    const { db } = makeDeps();
    const day = (d: number) => new Date(`2026-10-${d}T11:00:00Z`);
    const src = insertRecord(db, { kind: 'source', type: 'note', title: 'Long notes', source: 'manual', bodyMd: 'Long. '.repeat(4000), originKind: 'owner', reviewState: 'confirmed' });
    const dig = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `Short [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, dig);
    const inputsOn = (d: number): string[] => {
      db.prepare("UPDATE records SET updated_at = ? WHERE id = ?").run(`2026-10-${d}T08:00:00.000Z`, src);
      scheduleBriefings(db, day(d));
      const row = db.prepare("SELECT input_record_ids FROM work_items WHERE task = ? AND json_extract(params, '$.date') = ? AND json_extract(params, '$.kind') = 'morning'").get(BRIEFING_TASK, `2026-10-${d}`) as { input_record_ids: string };
      return JSON.parse(row.input_record_ids) as string[];
    };
    expect(inputsOn(20)).toEqual([dig]);
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(dig);
    expect(inputsOn(21)).toEqual([src]);
    db.prepare("UPDATE records SET review_state = 'confirmed', lifecycle_state = 'deleted' WHERE id = ?").run(dig);
    expect(inputsOn(22)).toEqual([src]);
  });
});
