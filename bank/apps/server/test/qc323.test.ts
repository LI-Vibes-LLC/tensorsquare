import { describe, expect, it } from 'vitest';
import { requestDeletion } from '../src/deletion.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { createWorkItem, holdWork } from '../src/work.js';
import { reportRun, workYield } from '../src/yield.js';
import { makeDeps } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  return { db, chatgpt, note };
}

describe('QC323', () => {
  it("a run note keeps the run's records, and is refused once one of them has been deleted", () => {
    const { db, chatgpt, note } = setup();
    const a = note('Secret plan', 'Ana will send the plan by Friday.');
    const w = createWorkItem(db, 'commitments', [a], false, { record_id: a, basis: 'x' });
    expect(holdWork(db, chatgpt, w, 'The record is cut short.').status).toBe('held');
    expect(reportRun(db, chatgpt.id, 'Set aside one reading.')).toEqual({ status: 'saved' });
    expect(JSON.parse((db.prepare('SELECT deps FROM worker_notes').get() as { deps: string }).deps)).toEqual([a]);
    requestDeletion(db, [a]);
    expect(reportRun(db, chatgpt.id, 'Set aside "Secret plan": cut short.')).toMatchObject({ status: 'rejected', error: expect.stringMatching(/deleted/) });
    expect(db.prepare('SELECT COUNT(*) AS n FROM worker_notes').get()).toEqual({ n: 1 });
  });

  it('withdrawn work is counted when it was withdrawn; the empty share is of results whose outcome is known', () => {
    const { db, note } = setup();
    const a = note('A', 'x');
    const old = createWorkItem(db, 'conflicts', [a], false, {});
    db.prepare("UPDATE work_items SET status = 'cancelled', cancel_reason = 'input_changed' WHERE id = ?").run(old);
    expect((db.prepare('SELECT cancelled_at FROM work_items WHERE id = ?').get(old) as { cancelled_at: string | null }).cancelled_at).toBeTruthy();
    // Withdrawn 40 days ago, touched today (a retried submission, a cleanup): not in this month's count.
    db.prepare("UPDATE work_items SET cancelled_at = ?, updated_at = ? WHERE id = ?").run(new Date(Date.now() - 40 * 86400_000).toISOString(), new Date().toISOString(), old);
    expect(workYield(db, 30).tasks.find((t) => t.task === 'conflicts')?.cancelled ?? 0).toBe(0);
    const done = (empty: number | null) => {
      const w = createWorkItem(db, 'commitments', [a], false, {});
      db.prepare("UPDATE work_items SET status = 'done', result_empty = ?, completed_at = ? WHERE id = ?").run(empty, new Date().toISOString(), w);
    };
    for (let i = 0; i < 5; i++) done(null); // older readings: outcome unknown
    done(1);
    done(1);
    const y = workYield(db).tasks.find((t) => t.task === 'commitments')!;
    expect(y).toMatchObject({ done: 7, judged: 2, empty: 2 });
  });
});
