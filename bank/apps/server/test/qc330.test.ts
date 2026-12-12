import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, ownerEditRecord } from '../src/records.js';
import { redactTitleAndBody } from '../src/secrets.js';
import { clearMemo, exportMemo, memoized, pinMemo, setRetainAll, unpinMemo } from '../src/textmemo.js';
import { createWorkItem, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe('QC330', () => {
  it('a credential split between title and text is found however far apart its parts are', () => {
    const r = redactTitleAndBody('DB_PASSWORD =', `${' '.repeat(65_536)}"TestOnly42!AB"\n\nMore.`);
    expect(`${r.title.text}\n${r.body.text}`).not.toContain('TestOnly42!AB');
  });

  it('a work result whose title and text together hold a credential is refused', () => {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const a = insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'manual', bodyMd: 'Some notes.', originKind: 'owner' });
    const w = createWorkItem(db, 'summarize', [a], false, { question: 'x' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'summarize');
    const out = submitResult(db, pb, chatgpt, { work_id: w, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'DB_PASSWORD =', summary_md: `"TestOnly42!AB" [${a}]` });
    expect(out.status).toBe('rejected');
  });

  it('an owner edit to one field is checked with the other as it stands', () => {
    const { db } = makeDeps();
    const id = insertRecord(db, { kind: 'source', type: 'note', title: 'DB_PASSWORD =', source: 'manual', bodyMd: 'Nothing yet.', originKind: 'owner' });
    expect(() => ownerEditRecord(db, id, { bodyMd: '"TestOnly42!AB"' })).toThrow(/credential|password|secret/i);
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Notes', source: 'manual', bodyMd: '"TestOnly42!AB"', originKind: 'owner' });
    expect(() => ownerEditRecord(db, other, { title: 'DB_PASSWORD =' })).toThrow(/credential|password|secret/i);
  });

  it("a batch's small texts are kept while gathered and found while held", () => {
    clearMemo();
    setRetainAll(true);
    memoized('k', 'a small text', () => 1);
    expect(exportMemo().map(([k]) => k)).toContain(`k:${createHash('sha256').update('a small text').digest('hex')}`);
    setRetainAll(false);
    const entries = exportMemo();
    clearMemo();
    let computed = 0;
    expect(memoized('k', 'a small text', () => (computed++, 2))).toBe(2); // nothing held: computed, not kept
    const pin = pinMemo(entries);
    expect(memoized('k', 'a small text', () => (computed++, 3))).toBe(1); // held for the batch
    unpinMemo(pin);
    expect(computed).toBe(1);
    clearMemo();
  });
});
