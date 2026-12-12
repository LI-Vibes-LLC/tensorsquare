import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { planDigest, scheduleBriefs } from '../src/digests.js';
import { getRecord, insertRecord } from '../src/records.js';
import { createWorkItem } from '../src/work.js';
import { makeDeps } from './helpers.js';

describe('QC153', () => {
  it("purging a record scrubs the copies of its title and text from work", () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q153-'));
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'Zebracorp acquisition', source: 'manual', bodyMd: 'Long. '.repeat(100), originKind: 'owner', reviewState: 'confirmed', project: 'Secret deal' });
    const [dw] = planDigest(db, getRecord(db, id)!, Date.now(), true);
    const bw = createWorkItem(db, 'briefing', [id], false, { kind: 'morning', key: 'k', commitments: [{ text: 'Sign Zebracorp', who: 'Ana', record_id: id }] });
    requestDeletion(db, [id]);
    purgeDeletions(db, config);
    const params = (w: string) => (db.prepare('SELECT params FROM work_items WHERE id = ?').get(w) as { params: string }).params;
    expect(params(dw!)).not.toMatch(/Zebracorp|Secret deal/);
    expect(JSON.parse(params(dw!))).toMatchObject({ record_id: id, title: 'Deleted record', project: null });
    expect(params(bw)).not.toMatch(/Zebracorp|Ana/);
  });

  it('a brief that lost an input no longer blocks its replacement', () => {
    const { db } = makeDeps();
    const ids = ['Plan', 'Pricing', 'Launch'].map((t) => insertRecord(db, { kind: 'source', type: 'note', title: t, source: 'manual', bodyMd: `${t}.`, originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' }));
    const [first] = scheduleBriefs(db);
    expect(first).toBeTruthy();
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(ids[0]);
    const [second] = scheduleBriefs(db);
    expect(second).toBeTruthy();
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(first)).toEqual({ status: 'cancelled' });
    expect((JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(second) as { input_record_ids: string }).input_record_ids) as string[]).sort()).toEqual(ids.slice(1).sort());
  });
});
