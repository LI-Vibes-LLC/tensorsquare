import { describe, expect, it } from 'vitest';
import { createPrincipal, getPrincipal } from '../src/principals.js';
import { insertRecord, setReviewState } from '../src/records.js';
import { createWorkItem, pendingCount } from '../src/work.js';
import { makeDeps } from './helpers.js';

describe('QC140', () => {
  it("a watch answer that would be withdrawn isn't counted, for any connection", () => {
    const { db } = makeDeps();
    const app = getPrincipal(db, createPrincipal(db, { kind: 'assistant', name: 'Codex' }).id)!;
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Acme', source: 'manual', bodyMd: 'Acme renewal.', originKind: 'owner' });
    db.prepare("INSERT INTO watches (id, question, active, created_at) VALUES ('wch_1', 'Acme', 1, 'x')").run(); // the watch it answers (a stopped one's answers are withdrawn)
    createWorkItem(db, 'answer', [rec], false, { question: 'What is new? Acme', watch_id: 'wch_1' });
    expect(pendingCount(db, 'answer', app)).toBe(1);
    setReviewState(db, rec, 'rejected');
    expect(pendingCount(db, 'answer', app)).toBe(0);
    expect(pendingCount(db, 'answer')).toBe(0);
  });
});