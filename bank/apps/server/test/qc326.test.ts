import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sweepPrewarmScratch } from '../src/prewarm.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { scrubCopies } from '../src/voice.js';
import { createWorkItem, holdWork } from '../src/work.js';
import { reportRun } from '../src/yield.js';
import { makeDeps } from './helpers.js';

describe('QC326', () => {
  it("a worker's note beginning like TensorBank's placeholder is still cleared with deleted voice material", () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    db.prepare("INSERT INTO worker_notes (principal_id, summary, at) VALUES (?, 'Removed with the earlier draft: Big news for our customers.', 'x')").run(chatgpt.id);
    scrubCopies(db, 'vpr_x', 'vit_x');
    expect((db.prepare('SELECT summary FROM worker_notes').get() as { summary: string }).summary).toBe('Removed with deleted voice material.');
  });

  it('a long run is followed back to its start however many events it holds; a deletion during it refuses the note', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'A', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const w = createWorkItem(db, 'summarize', [a], false, { question: 'x' });
    const now = Date.now();
    const ins = db.prepare('INSERT INTO work_holds (work_item_id, task, principal_id, code, at) VALUES (?, ?, ?, ?, ?)');
    // 2,500 events a minute apart (a run of about 42 hours, no half-hour gap), newest just now.
    db.transaction(() => {
      for (let i = 0; i < 2500; i++) ins.run(w, 'summarize', chatgpt.id, 'other', new Date(now - i * 60_000).toISOString());
    })();
    // A deletion near the run's beginning, long before its newest events.
    db.prepare("INSERT INTO deletions (record_id, requested_at, status) VALUES ('rec_gone', ?, 'done')").run(new Date(now - 2490 * 60_000).toISOString());
    expect(reportRun(db, chatgpt.id, 'A long run.')).toMatchObject({ status: 'rejected', error: expect.stringMatching(/deleted/) });
    db.prepare('DELETE FROM deletions').run();
    expect(reportRun(db, chatgpt.id, 'A long run.')).toEqual({ status: 'saved' });
    expect(holdWork).toBeTypeOf('function');
  });

  it('what an earlier batch checker left under the data directory is removed at start', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc326-'));
    fs.mkdirSync(path.join(dir, 'prewarm', 'batch-1', 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'prewarm', 'batch-1', 'artifacts', 'x'), 'private');
    sweepPrewarmScratch(dir);
    expect(fs.existsSync(path.join(dir, 'prewarm'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
