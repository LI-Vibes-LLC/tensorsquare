import { describe, expect, it } from 'vitest';
import { DIGEST_LIMITS, DIGEST_TASK, scheduleDigests } from '../src/digests.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord, setReviewState } from '../src/records.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

describe("QC345-4: a digest's combination step and its record's confirmation", () => {
  function setup() {
    const { db } = makeDeps();
    const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
    const pb = loadPlaybook(PLAYBOOKS_DIR, DIGEST_TASK);
    const pending = () => db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending' ORDER BY created_at, rowid").all(DIGEST_TASK) as { id: string; params: string }[];
    const status = (id: string) => (db.prepare('SELECT status FROM work_items WHERE id = ?').get(id) as { status: string }).status;
    const submit = (workId: string, cite: string) =>
      submitResult(db, pb, chatgpt, { work_id: workId, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Digest', summary_md: `## Outcome\nWhat it says. [${cite}]` });
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: `${half('Part one.')}\n\n${half('Part two.')}`, originKind: 'source' });
    expect(`${half('a')}${half('b')}`.length).toBeGreaterThan(DIGEST_LIMITS.partChars);
    return { db, pb, pending, status, submit, rec };
  }

  it('queued for a confirmed record whose confirmation is withdrawn: replaced, and a result for it refused', () => {
    const { db, pb, pending, status, submit, rec } = setup();
    setReviewState(db, rec, 'confirmed');
    scheduleDigests(db);
    for (const p of pending()) expect(submit(p.id, rec).status).toBe('accepted');
    const [combine] = pending();
    expect(JSON.parse(combine!.params)).toMatchObject({ mode: 'combine', review_state: 'confirmed' });
    setReviewState(db, rec, 'unreviewed');
    expect(submit(combine!.id, rec)).toMatchObject({ status: 'rejected' });
    expect(status(combine!.id)).toBe('cancelled');
    const items = nextWork(db, pb, 5, {}).items;
    expect(items.map((i) => i.work_id)).not.toContain(combine!.id);
    expect(items.every((i) => (i.params as { review_state?: string }).review_state === 'unreviewed')).toBe(true);
  });

  it('confirming the record after the combination step was queued changes nothing', () => {
    const { db, pb, pending, submit, rec } = setup();
    scheduleDigests(db);
    for (const p of pending()) expect(submit(p.id, rec).status).toBe('accepted');
    const [combine] = pending();
    setReviewState(db, rec, 'confirmed');
    expect(nextWork(db, pb, 5, {}).items.map((i) => i.work_id)).toEqual([combine!.id]);
  });
});
