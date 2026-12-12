import { describe, expect, it } from 'vitest';
import { presetPolicy } from '../src/agents.js';
import { createPrincipal, getPrincipal, setPrincipalPolicy } from '../src/principals.js';
import { ingestSourceItem } from '../src/records.js';
import { checkWatches, createWatch, listWatches, markWatchSeen, WatchError } from '../src/watches.js';
import { makeDeps } from './helpers.js';

describe('watched questions', () => {
  it('finds new matching records, queues one answer per batch, and shows readers only what they may read', async () => {
    const { db } = makeDeps();
    const before = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'old', type: 'note', title: 'Acme renewal kickoff', bodyMd: 'The Acme renewal started.' }).recordId;
    db.prepare("UPDATE records SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(before);
    const w = createWatch(db, { question: 'Acme renewal' });
    expect(() => createWatch(db, { question: 'x' })).toThrow(WatchError);
    const a = ingestSourceItem(db, { source: 'claude-code', sourceRef: 'a', type: 'note', title: 'Acme renewal pricing', bodyMd: 'Acme renewal at 12k.' }).recordId;
    const s = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's', type: 'note', title: 'Acme renewal margins', bodyMd: 'Acme renewal margins are private.', tags: ['sensitive'] }).recordId;
    ingestSourceItem(db, { source: 'claude-code', sourceRef: 'n', type: 'note', title: 'Unrelated', bodyMd: 'Lunch plans.' });
    expect(await checkWatches(db)).toBe(1);
    const answers = db.prepare("SELECT input_record_ids, params FROM work_items WHERE task = 'answer'").all() as { input_record_ids: string; params: string }[];
    expect(answers).toHaveLength(1);
    expect((JSON.parse(answers[0]!.input_record_ids) as string[]).sort()).toEqual([a, s].sort());
    expect(JSON.parse(answers[0]!.params)).toMatchObject({ watch_id: w.id, question: expect.stringContaining('Acme renewal') });
    expect(await checkWatches(db)).toBe(0); // nothing new since
    const view = listWatches(db)[0]!;
    expect(view.hits.map((h) => h.record_id).sort()).toEqual([a, s].sort());
    expect(view).toMatchObject({ unseen: 2, pending_answer: true });
    // Bots never see the owner's questions (round 60); an app sees only hits it may read.
    const created = createPrincipal(db, { kind: 'agent', name: 'Wren' });
    setPrincipalPolicy(db, created.id, null, JSON.stringify(presetPolicy('personal', 'Wren inbox', true, ['sensitive'])));
    db.prepare("UPDATE records SET review_state = 'confirmed'").run();
    expect(listWatches(db, getPrincipal(db, created.id)!)).toEqual([]);
    markWatchSeen(db, w.id);
    expect(listWatches(db)[0]!.unseen).toBe(0);
  });
});
