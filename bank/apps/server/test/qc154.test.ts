import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { queueIndex, saveProfile, scheduleIndexes } from '../src/botindex.js';
import { purgeDeletions, requestDeletion } from '../src/deletion.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

function setup() {
  const { db, config } = makeDeps();
  config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-q154-'));
  const p = createPrincipal(db, { kind: 'agent', name: 'Fenna', team: null });
  setPrincipalPolicy(db, p.id, null, JSON.stringify(presetPolicy('outreach', 'Fenna inbox', true)));
  saveProfile(db, p.id, { platform: 'grok-bot', purpose: 'Outreach', index_brief: 'Launches.' });
  const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}: details.`, originKind: 'owner', project: 'Lantern', tags: ['public'] });
  return { db, config, bot: getPrincipal(db, p.id)!, note };
}

describe('QC154', () => {
  it("purging a record scrubs the bot index catalogs that showed it", () => {
    const { db, config, bot, note } = setup();
    const a = note('Zebracorp launch');
    note('Pricing');
    const work = queueIndex(db, bot, 'first index')!;
    expect((db.prepare('SELECT params FROM work_items WHERE id = ?').get(work) as { params: string }).params).toContain('Zebracorp');
    requestDeletion(db, [a]);
    purgeDeletions(db, config);
    expect((db.prepare('SELECT params FROM work_items WHERE id = ?').get(work) as { params: string }).params).not.toContain('Zebracorp');
  });

  it('an index request that lost its inputs no longer blocks a new one', () => {
    const { db, bot, note } = setup();
    const a = note('Launch plan');
    const first = queueIndex(db, bot, 'first index')!;
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(a);
    const b = note('Pricing');
    scheduleIndexes(db);
    const queued = (db.prepare("SELECT id FROM work_items WHERE task = 'bot-index' AND status = 'pending'").all() as { id: string }[]).map((r) => r.id);
    expect(queued).toHaveLength(1);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(first)).toEqual({ status: 'cancelled' });
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(queued[0]) as { input_record_ids: string }).input_record_ids)).toEqual([b]);
    // The owner's Rebuild gets a current request too, not a withdrawn one.
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(b);
    const c = note('Roadmap');
    const rebuilt = queueIndex(db, bot, 'rebuild')!;
    expect(rebuilt).not.toBe(queued[0]);
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(rebuilt) as { input_record_ids: string }).input_record_ids)).toEqual([c]);
  });
});
