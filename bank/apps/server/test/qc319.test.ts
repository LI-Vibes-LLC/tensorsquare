import { describe, expect, it } from 'vitest';
import { MIGRATIONS } from '../src/db/migrations.js';
import { DIGEST_TASK, scheduleDigests } from '../src/digests.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, setReviewState } from '../src/records.js';
import { createWorkItem, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const status = (id: string) => (db.prepare('SELECT status FROM work_items WHERE id = ?').get(id) as { status: string }).status;
  return { db, chatgpt, status };
}

describe('QC319-3: withdrawing a confirmation is a change', () => {
  it('pending work given a confirmed record is replaced when the confirmation is cleared, not when it is given', () => {
    const { db, status } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner', reviewState: 'confirmed' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Plan', source: 'manual', bodyMd: 'The plan.', originKind: 'owner' });
    const ask = createWorkItem(db, 'answer', [rec, other], false, { question: 'When is the launch?' });
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(ask) as { params: string }).params).confirmed_inputs).toEqual([rec]);
    setReviewState(db, other, 'confirmed'); // a confirmation given: nothing to redo
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'answer');
    expect(nextWork(db, pb, 1, { workId: ask }).items[0]!.work_id).toBe(ask);
    expect(nextWork(db, pb, 1, { workId: ask }).items[0]!.params).not.toHaveProperty('confirmed_inputs');
    setReviewState(db, rec, 'unreviewed'); // withdrawn: the answer would state it as settled
    const items = nextWork(db, pb, 1, { workId: ask }).items;
    expect(status(ask)).toBe('cancelled');
    expect(items[0]!.work_id).not.toBe(ask);
  });

  it('a stored result goes stale when a confirmation it was written with is withdrawn', () => {
    const { db, chatgpt } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: 'A long working session, message after message. '.repeat(160), originKind: 'source', reviewState: 'confirmed' });
    scheduleDigests(db);
    const w = db.prepare("SELECT id FROM work_items WHERE task = ? AND status = 'pending'").get(DIGEST_TASK) as { id: string };
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'digest');
    const out = submitResult(db, pb, chatgpt, { work_id: w.id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Digest: session', summary_md: `## Outcome\nDone. [${rec}]` }) as { record_id: string };
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
    setReviewState(db, rec, 'unreviewed');
    expect(getRecord(db, out.record_id)!.stale).toBe(1);
  });

  it('migration 164 tells work queued before which of its inputs are confirmed', () => {
    const { db } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner', reviewState: 'confirmed' });
    const ask = createWorkItem(db, 'answer', [rec], false, { question: 'When?' });
    db.prepare("UPDATE work_items SET params = json_remove(params, '$.confirmed_inputs') WHERE id = ?").run(ask);
    db.exec(MIGRATIONS.find((m) => m.version === 164)!.sql);
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(ask) as { params: string }).params).confirmed_inputs).toEqual([rec]);
  });
});
