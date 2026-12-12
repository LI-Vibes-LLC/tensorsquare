import { describe, expect, it } from 'vitest';
import { COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { BRIEF_TASK, DIGEST_LIMITS, DIGEST_TASK, scheduleBriefs, scheduleDigests } from '../src/digests.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, ownerEditRecord, setReviewState } from '../src/records.js';
import { createWorkItem, currentWorkId, nextWork, submitResult } from '../src/work.js';
import { BRIEFING_TASK, scheduleBriefings } from '../src/briefings.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

// Pending work whose inputs changed since it was queued (text, title, review standing, project or type) is withdrawn and
// replaced, never handed out or accepted as it was: no worker finishes obsolete work just so a fresh item gets queued.

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const pending = (task: string) => db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending' ORDER BY created_at, rowid").all(task) as { id: string; params: string }[];
  const status = (id: string) => (db.prepare('SELECT status FROM work_items WHERE id = ?').get(id) as { status: string }).status;
  const submit = (task: string, workId: string, recordId: string, extra: Record<string, unknown> = {}) => {
    const pb = loadPlaybook(PLAYBOOKS_DIR, task);
    return submitResult(db, pb, chatgpt, { work_id: workId, playbook_version: pb.version, model: 'gpt-6.1-sol', title: `Result: ${task}`, summary_md: `## Outcome\nWhat it says. [${recordId}]`, ...extra });
  };
  const next = (task: string, workId?: string) => nextWork(db, loadPlaybook(PLAYBOOKS_DIR, task), 5, workId ? { workId } : {}).items;
  return { db, chatgpt, pending, status, submit, next };
}

const longBody = (tag: string, chars = DIGEST_LIMITS.minChars + 500) => `${tag}\n\n${'A long working session, message after message. '.repeat(Math.ceil(chars / 47))}`;

describe('pending work whose inputs changed', () => {
  it('a digest queued before its record changed is replaced, not handed out; the replacement completes with no repeat', () => {
    const { db, pending, status, submit, next } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: longBody('Version one.'), originKind: 'source' });
    expect(scheduleDigests(db)).toHaveLength(1);
    const [old] = pending(DIGEST_TASK);
    ownerEditRecord(db, rec, { bodyMd: longBody('Version two.'), note: 'edit' });
    const items = next(DIGEST_TASK);
    expect(items).toHaveLength(1);
    expect(items[0]!.work_id).not.toBe(old!.id);
    expect(items[0]!.records[0]!.body).toContain('Version two.');
    expect(status(old!.id)).toBe('cancelled');
    // Completing the current digest: stored current, and the schedule has nothing more to do for the record.
    const out = submit(DIGEST_TASK, items[0]!.work_id, rec) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
    expect(scheduleDigests(db, Date.now() + 2 * DIGEST_LIMITS.minRebuildMs)).toEqual([]);
    expect(next(DIGEST_TASK)).toEqual([]);
  });

  it('a review-state change replaces it too; a worker holding the old item is refused and pointed at the new one', () => {
    const { db, pending, status, submit, next } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: longBody('Text.'), originKind: 'source' });
    scheduleDigests(db);
    const held = next(DIGEST_TASK)[0]!.work_id; // fetched, being written
    // (Confirming it would change nothing written from it: QC316 tests.)
    setReviewState(db, rec, 'disputed');
    expect(submit(DIGEST_TASK, held, rec)).toMatchObject({ status: 'rejected', errors: [expect.stringMatching(/withdrawn and queued afresh/)] });
    expect(status(held)).toBe('cancelled');
    const [fresh] = pending(DIGEST_TASK);
    expect(fresh!.id).not.toBe(held);
    expect(submit(DIGEST_TASK, held, rec)).toMatchObject({ status: 'rejected', errors: ['This work item was cancelled.'] });
    const out = submit(DIGEST_TASK, fresh!.id, rec) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
    expect(scheduleDigests(db, Date.now() + 2 * DIGEST_LIMITS.minRebuildMs)).toEqual([]);
  });

  it("a long record's digest replans only the parts whose slice changed, then combines once", () => {
    const { db, pending, submit, next } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    // The change is at the very end: only the last part's slice of the text differs.
    const body = (end: string) => `${half('Part one.')}\n\n${half('Part two.')}\n\nOutcome: ${end}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: body('first draft.'), originKind: 'source' });
    expect(body('x').length).toBeGreaterThan(DIGEST_LIMITS.partChars);
    scheduleDigests(db);
    const parts = pending(DIGEST_TASK).map((p) => ({ id: p.id, part: (JSON.parse(p.params) as { part: number }).part }));
    expect(parts.map((p) => p.part)).toEqual([1, 2]);
    expect(submit(DIGEST_TASK, parts[0]!.id, rec).status).toBe('accepted'); // part 1 written
    ownerEditRecord(db, rec, { bodyMd: body('corrected.'), note: 'edit' }); // only part 2's slice changes
    const items = next(DIGEST_TASK);
    expect(items.map((i) => (i.params as { part?: number; mode: string }).part ?? i.params!.mode)).toEqual([2]); // part 1 reused
    expect(items[0]!.records[0]!.body).toContain('Outcome: corrected.');
    expect(submit(DIGEST_TASK, items[0]!.work_id, rec).status).toBe('accepted');
    const combine = next(DIGEST_TASK);
    expect(combine.map((i) => i.params!.mode)).toEqual(['combine']);
    const out = submit(DIGEST_TASK, combine[0]!.work_id, combine[0]!.records[0]!.record_id) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
    expect(scheduleDigests(db, Date.now() + 2 * DIGEST_LIMITS.minRebuildMs)).toEqual([]);
    expect(next(DIGEST_TASK)).toEqual([]);
  });

  it('a session still growing keeps its earlier parts queued; only the last part is replaced, and written parts stay current', () => {
    const { db, pending, status, submit, next } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const body = (tail: string) => `${[1, 2, 3, 4].map((n) => half(`Section ${n}.`)).join('\n\n')}\n\n${tail}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Live session', source: 'codex', bodyMd: body('So far.'), originKind: 'source' });
    scheduleDigests(db);
    const byPart = () => new Map(pending(DIGEST_TASK).map((p) => [(JSON.parse(p.params) as { part: number }).part, p.id]));
    const before = byPart();
    expect(before.size).toBeGreaterThanOrEqual(3);
    const last = Math.max(...before.keys());
    ownerEditRecord(db, rec, { bodyMd: body('So far. And then the session went on.'), note: 'collected again' });
    scheduleDigests(db); // the schedule replaces what changed
    const after = byPart();
    for (const [part, id] of before) {
      if (part === last) {
        expect(status(id)).toBe('cancelled');
        expect(after.get(part)).not.toBe(id);
      } else expect(after.get(part)).toBe(id); // untouched: nobody writing it is interrupted
    }
    const first = next(DIGEST_TASK)[0]!;
    expect(first.work_id).toBe(before.get(1));
    const out = submit(DIGEST_TASK, first.work_id, rec) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0); // its slice is what it was written from
  });

  it('commitments and briefs are replaced from the records as they are now, by the schedule or when asked for', () => {
    const { db, pending, status, next } = setup();
    const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
    const words = 'We agreed that Ana sends the revised quote to Acme by Friday, and the team keeps the current price. '.repeat(3);
    const a = note('Call notes', words);
    note('Pricing', 'Pricing stays at 12k for the next quarter, as agreed with the account team.');
    scheduleCommitments(db);
    const oldCommit = pending(COMMIT_TASK).find((p) => (JSON.parse(p.params) as { record_id: string }).record_id === a)!;
    // The schedule itself withdraws and requeues it (no worker involved).
    ownerEditRecord(db, a, { bodyMd: `${words} Ana confirmed by email.`, note: 'edit' });
    scheduleCommitments(db);
    expect(status(oldCommit.id)).toBe('cancelled');
    const fresh = pending(COMMIT_TASK).find((p) => (JSON.parse(p.params) as { record_id: string }).record_id === a)!;
    expect(fresh.id).not.toBe(oldCommit.id);
    expect(JSON.parse(fresh.params).basis).not.toBe(JSON.parse(oldCommit.params).basis);
    // A brief: an input disputed after queuing; asking for brief work gives a replacement.
    expect(scheduleBriefs(db)).toHaveLength(1);
    const [oldBrief] = pending(BRIEF_TASK);
    setReviewState(db, a, 'disputed');
    const items = next(BRIEF_TASK);
    expect(items).toHaveLength(1);
    expect(items[0]!.work_id).not.toBe(oldBrief!.id);
    expect(status(oldBrief!.id)).toBe('cancelled');
  });

  it("the owner's question is replaced in its place; a worker holding the old one is refused, and two workers can't both answer", () => {
    const { db, submit, next, status } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner', reviewState: 'confirmed' });
    const ask = createWorkItem(db, 'answer', [rec], false, { question: 'When is the launch?' });
    const queuedAt = (db.prepare('SELECT created_at FROM work_items WHERE id = ?').get(ask) as { created_at: string }).created_at;
    next('answer', ask); // worker A fetches "May"
    ownerEditRecord(db, rec, { bodyMd: 'Launch moved to June.', note: 'edit' });
    // Worker B asks for the same question (by the old id, as a pasted prompt would): it gets the replacement, with June.
    const b = next('answer', ask);
    expect(b).toHaveLength(1);
    const replacement = b[0]!.work_id;
    expect(replacement).not.toBe(ask);
    expect(b[0]!.records[0]!.body).toBe('Launch moved to June.');
    expect(currentWorkId(db, ask)).toBe(replacement);
    expect(status(ask)).toBe('cancelled');
    expect(db.prepare('SELECT created_at, params FROM work_items WHERE id = ?').get(replacement)).toMatchObject({ created_at: queuedAt });
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(replacement) as { params: string }).params)).toMatchObject({ question: 'When is the launch?' });
    // Worker A's "May" answer, on the old id, is refused and pointed at the replacement.
    const mayAnswer = { title: 'When is the launch?', summary_md: `## Answer\nMay. [${rec}]` };
    expect(submit('answer', ask, rec, mayAnswer)).toMatchObject({ status: 'rejected', errors: [expect.stringContaining(`replaced by work item ${replacement}`)] });
    const out = submit('answer', replacement, rec, { title: 'When is the launch?', summary_md: `## Answer\nJune. [${rec}]` }) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
  });

  it('a worker holding a question whose evidence then changed is refused and told the new id', () => {
    const { db, submit, next } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner', reviewState: 'confirmed' });
    const ask = createWorkItem(db, 'answer', [rec], false, { question: 'When is the launch?' });
    next('answer', ask);
    ownerEditRecord(db, rec, { bodyMd: 'Launch moved to June.', note: 'edit' });
    const r = submit('answer', ask, rec, { title: 'q', summary_md: `## Answer\nMay. [${rec}]` });
    const by = currentWorkId(db, ask);
    expect(by).not.toBe(ask);
    expect(r).toMatchObject({ status: 'rejected', errors: [expect.stringContaining(`replaced by work item ${by}`)] });
  });

  it('a long transcript with emoji, unchanged, keeps its parts: nothing is replaced or refused', () => {
    const { db, pending, submit, next } = setup();
    const half = (tag: string) => `${tag} 🚀🙂\n\n${'Line of the session transcript, with some detail in it 😀. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Emoji session', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source' });
    scheduleDigests(db);
    const before = pending(DIGEST_TASK).map((p) => p.id);
    expect(before.length).toBeGreaterThanOrEqual(2);
    const first = next(DIGEST_TASK)[0]!;
    expect(first.work_id).toBe(before[0]);
    scheduleDigests(db);
    expect(pending(DIGEST_TASK).map((p) => p.id)).toEqual(before);
    const out = submit(DIGEST_TASK, first.work_id, rec) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
  });

  it("a digest's combination step is replaced when its record changes after the last part is written", () => {
    const { db, pending, status, submit, next } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const body = (end: string) => `${half('Part one.')}\n\n${half('Part two.')}\n\nOutcome: ${end}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: body('first.'), originKind: 'source' });
    scheduleDigests(db);
    for (const p of pending(DIGEST_TASK)) expect(submit(DIGEST_TASK, p.id, rec).status).toBe('accepted');
    const [combine] = pending(DIGEST_TASK);
    expect(JSON.parse(combine!.params).mode).toBe('combine');
    ownerEditRecord(db, rec, { bodyMd: body('second.'), note: 'edit' });
    const items = next(DIGEST_TASK);
    expect(items.map((i) => i.work_id)).not.toContain(combine!.id);
    expect(status(combine!.id)).toBe('cancelled');
    expect(items[0]!.params).toMatchObject({ mode: 'part' }); // the changed slice is written again first
  });

  it("a Monday weekly review whose input changes on Tuesday is rebuilt for that week, not lost", () => {
    const { db, pending, status } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Acme call', source: 'manual', bodyMd: 'Agreed the renewal at 12k.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET updated_at = '2026-10-26T08:00:00.000Z' WHERE id = ?").run(rec);
    expect(scheduleBriefings(db, new Date('2026-10-26T11:00:00Z'))).toHaveLength(2); // Monday: morning + weekly
    const weekly = pending(BRIEFING_TASK).find((p) => JSON.parse(p.params).kind === 'weekly')!;
    setReviewState(db, rec, 'disputed'); // Tuesday
    scheduleBriefings(db, new Date('2026-10-27T11:00:00Z'));
    expect(status(weekly.id)).toBe('cancelled');
    const again = pending(BRIEFING_TASK).filter((p) => JSON.parse(p.params).kind === 'weekly');
    expect(again).toHaveLength(1);
    expect(JSON.parse(again[0]!.params)).toMatchObject({ key: JSON.parse(weekly.params).key, since: JSON.parse(weekly.params).since });
  });
  it('a worker that pages through the queue never gets an item a replan withdrew (a transcript growing to more parts)', () => {
    const { db, pending, status } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Growing', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source' });
    scheduleDigests(db);
    expect(pending(DIGEST_TASK)).toHaveLength(2);
    ownerEditRecord(db, rec, { bodyMd: `${half('One')}\n\n${half('Two')}\n\n${half('Three')}`, note: 'collected again' });
    // exclude makes nextWork read a page of up to 200 items for a one-item batch.
    const items = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, DIGEST_TASK), 1, { exclude: () => false }).items;
    expect(items).toHaveLength(1);
    expect(status(items[0]!.work_id)).toBe('pending');
    expect(pending(DIGEST_TASK).length).toBeGreaterThanOrEqual(3);
  });

  it('a Monday weekly review that loses an input on Tuesday is rebuilt for that week from what is left', () => {
    const { db, pending, status } = setup();
    const note = (title: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: `${title}: agreed.`, originKind: 'owner', reviewState: 'confirmed' });
    const a = note('Acme call');
    const b = note('Globex call');
    db.prepare("UPDATE records SET updated_at = '2026-10-26T08:00:00.000Z' WHERE id IN (?, ?)").run(a, b);
    scheduleBriefings(db, new Date('2026-10-26T11:00:00Z'));
    const weekly = pending(BRIEFING_TASK).find((p) => JSON.parse(p.params).kind === 'weekly')!;
    setReviewState(db, a, 'rejected'); // Tuesday
    scheduleBriefings(db, new Date('2026-10-27T11:00:00Z'));
    expect(status(weekly.id)).toBe('cancelled');
    const again = pending(BRIEFING_TASK).filter((p) => JSON.parse(p.params).kind === 'weekly');
    expect(again).toHaveLength(1);
    expect(JSON.parse(again[0]!.params)).toMatchObject({ key: JSON.parse(weekly.params).key });
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(again[0]!.id) as { input_record_ids: string }).input_record_ids)).toEqual([b]);
  });

  it('a question replaced 25 times is still followed to its current item', () => {
    const { db, next } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch v0.', originKind: 'owner', reviewState: 'confirmed' });
    const ask = createWorkItem(db, 'answer', [rec], false, { question: 'When is the launch?' });
    let last = ask;
    for (let i = 1; i <= 25; i++) {
      ownerEditRecord(db, rec, { bodyMd: `Launch v${i}.`, note: 'edit' });
      last = next('answer', ask)[0]!.work_id;
    }
    expect(currentWorkId(db, ask)).toBe(last);
    expect(next('answer', ask).map((i) => [i.work_id, i.records[0]!.body])).toEqual([[last, 'Launch v25.']]);
  });

  it("a replaced topic summary, completed, leaves its topic current when its members didn't change again", () => {
    const { db, submit, next } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner', reviewState: 'confirmed' });
    const old = '2026-10-01T00:00:00.000Z';
    db.prepare("INSERT INTO nodes (id, title, kind, stale, created_at, updated_at) VALUES ('nod_t', 'Launch', 'topic', 0, ?, ?)").run(old, old);
    const w = createWorkItem(db, 'summarize', [rec], false, { node_id: 'nod_t', title: 'Launch' });
    db.prepare('UPDATE work_items SET created_at = ? WHERE id = ?').run('2026-10-02T00:00:00.000Z', w);
    ownerEditRecord(db, rec, { bodyMd: 'Launch moved to June.', note: 'edit' });
    db.prepare("UPDATE nodes SET stale = 1, updated_at = ? WHERE id = 'nod_t'").run(new Date().toISOString()); // a member changed
    const item = next('summarize', w)[0]!; // the replacement, given June
    expect(item.work_id).not.toBe(w);
    expect(submit('summarize', item.work_id, rec, { summary_md: `## Key points\n- June. [${rec}]` }).status).toBe('accepted');
    expect(db.prepare("SELECT stale FROM nodes WHERE id = 'nod_t'").get()).toEqual({ stale: 0 });
  });
  it('a briefing whose shown commitment is completed before it is written is rebuilt for its day', () => {
    const { db, pending, status, next } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Acme call', source: 'manual', bodyMd: 'Ana sends the quote.', originKind: 'owner', reviewState: 'confirmed' });
    const old = insertRecord(db, { kind: 'source', type: 'note', title: 'Older note', source: 'manual', bodyMd: 'Bo renews the domain by Wednesday.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET updated_at = '2026-10-27T08:00:00.000Z' WHERE id = ?").run(rec);
    db.prepare("UPDATE records SET updated_at = '2026-10-01T08:00:00.000Z' WHERE id = ?").run(old);
    const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: 'Commitments: older note', source: 'chatgpt', bodyMd: `Found one. [${old}]`, originKind: 'ai', reviewState: 'confirmed' });
    db.prepare("INSERT INTO commitments (id, kind, text, who, due_date, quote, source_record_id, result_record_id, status, owner_set, fingerprint, created_at, updated_at) VALUES ('cmt_d', 'commitment', 'Renew the domain', 'Bo', ?, 'Bo renews the domain', ?, ?, 'open', 0, 'f', 'x', 'x')").run('2026-10-28', old, reading);
    scheduleBriefings(db, new Date('2026-10-27T11:00:00Z'));
    const [briefing] = pending(BRIEFING_TASK);
    expect(JSON.parse(briefing!.params).commitments).toHaveLength(1);
    db.prepare("UPDATE commitments SET status = 'done', owner_set = 1 WHERE id = 'cmt_d'").run();
    const items = next(BRIEFING_TASK);
    expect(status(briefing!.id)).toBe('cancelled');
    expect(items).toHaveLength(1);
    expect(items[0]!.params).toMatchObject({ key: JSON.parse(briefing!.params).key, commitments: [] });
  });

  it("a corrected title leaves written parts as they are; the combining step is written for the new title", () => {
    const { db, pending, submit } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Acme session', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source' });
    scheduleDigests(db);
    const [p1] = pending(DIGEST_TASK);
    expect(submit(DIGEST_TASK, p1!.id, rec).status).toBe('accepted');
    ownerEditRecord(db, rec, { title: 'Globex session', note: 'right client' });
    scheduleDigests(db);
    // Part 1, written for "Acme session", is kept (its slice and date are the same); part 2 stays queued as it was.
    const parts = pending(DIGEST_TASK);
    expect(parts.map((p) => (JSON.parse(p.params) as { part: number }).part)).toEqual([2]);
    expect(submit(DIGEST_TASK, parts[0]!.id, rec).status).toBe('accepted');
    // Combining reads the parts and is told the record as it is now.
    const [combine] = pending(DIGEST_TASK).map((p) => JSON.parse(p.params) as { mode: string; title: string });
    expect(combine).toMatchObject({ mode: 'combine', title: 'Globex session' });
  });
  it("commitments of rejected records don't crowd a valid one out of the briefing", () => {
    const { db, pending } = setup();
    const today = insertRecord(db, { kind: 'source', type: 'note', title: 'Today', source: 'manual', bodyMd: 'Notes.', originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET updated_at = '2026-10-27T08:00:00.000Z' WHERE id = ?").run(today);
    const commit = (n: number, due: string, rejected: boolean) => {
      const src = insertRecord(db, { kind: 'source', type: 'note', title: `Source ${n}`, source: 'manual', bodyMd: `Thing ${n}.`, originKind: 'owner', reviewState: rejected ? 'rejected' : 'confirmed' });
      const reading = insertRecord(db, { kind: 'derived', type: 'commitments', title: `Reading ${n}`, source: 'chatgpt', bodyMd: `x [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
      db.prepare("UPDATE records SET updated_at = '2026-10-01T00:00:00.000Z' WHERE id IN (?, ?)").run(src, reading);
      db.prepare("INSERT INTO commitments (id, kind, text, quote, source_record_id, result_record_id, due_date, status, owner_set, fingerprint, created_at, updated_at) VALUES (?, 'commitment', ?, 'q', ?, ?, ?, 'open', 0, ?, 'x', 'x')").run(`cmt_${n}`, `Do thing ${n}`, src, reading, due, `f${n}`);
    };
    for (let n = 0; n < 45; n++) commit(n, '2026-10-26', true); // earlier due, sources rejected
    commit(99, '2026-10-28', false);
    scheduleBriefings(db, new Date('2026-10-27T11:00:00Z'));
    const [briefing] = pending(BRIEFING_TASK);
    expect((JSON.parse(briefing!.params) as { commitments: { text: string }[] }).commitments.map((c) => c.text)).toEqual(['Do thing 99']);
  });
  it('growing from two parts to three keeps the unchanged first part a worker is writing', () => {
    const { db, pending, status, submit, next } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Growing', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source' });
    scheduleDigests(db);
    const held = next(DIGEST_TASK)[0]!; // a worker is writing part 1
    expect(held.params).toMatchObject({ part: 1, parts: 2 });
    ownerEditRecord(db, rec, { bodyMd: `${half('One')}\n\n${half('Two')}\n\n${half('Three')}\n\n${half('Four')}`, note: 'collected again' });
    scheduleDigests(db);
    expect(status(held.work_id)).toBe('pending');
    expect(pending(DIGEST_TASK).length).toBeGreaterThanOrEqual(3);
    const out = submit(DIGEST_TASK, held.work_id, rec) as { status: string; record_id: string };
    expect(out.status).toBe('accepted');
    expect(getRecord(db, out.record_id)!.stale).toBe(0);
  });
  it('a briefing queued with a digest is rebuilt when that digest goes stale before it is written', () => {
    const { db, pending, status, next } = setup();
    const src = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'codex', bodyMd: 'Long. '.repeat(4000), originKind: 'source', reviewState: 'confirmed' });
    const dig = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest', source: 'chatgpt', bodyMd: `Short [${src}]`, originKind: 'ai', reviewState: 'confirmed' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, dig);
    // Written by the digest task, as TensorBank's own digests are (enrichments say so, whatever the type).
    const writer = createPrincipal(db, { kind: 'assistant', name: 'Digest writer' });
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES ('enr_d', ?, 'digest', 1, 'x', 'm', ?, 'wrk_d', 'x')").run(dig, writer.id);
    db.prepare("UPDATE records SET updated_at = '2026-10-27T08:00:00.000Z' WHERE id = ?").run(src);
    scheduleBriefings(db, new Date('2026-10-27T11:00:00Z'));
    const [briefing] = pending(BRIEFING_TASK);
    expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(briefing!.id) as { input_record_ids: string }).input_record_ids)).toEqual([dig]);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(dig); // its source changed
    const items = next(BRIEFING_TASK);
    expect(status(briefing!.id)).toBe('cancelled');
    expect(items).toHaveLength(1);
    expect(items[0]!.records.map((r) => r.record_id)).toEqual([src]); // the record itself, not its stale digest
  });
  it('a written digest part restored and retyped is not a brief input, so nothing is replaced in a loop', () => {
    const { db, submit, pending, next } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Orbit session', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source', project: 'Orbit' });
    insertRecord(db, { kind: 'source', type: 'note', title: 'Orbit plan', source: 'manual', bodyMd: 'Plan.', originKind: 'owner', reviewState: 'confirmed', project: 'Orbit' });
    scheduleDigests(db);
    const [p1] = pending(DIGEST_TASK);
    const part = (submit(DIGEST_TASK, p1!.id, rec) as { record_id: string }).record_id;
    db.prepare("UPDATE records SET lifecycle_state = 'active', project = 'Orbit' WHERE id = ?").run(part); // restored
    ownerEditRecord(db, part, { type: 'note', note: 'retyped' });
    scheduleBriefs(db, Date.now());
    for (const p of pending('brief')) expect(JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(p.id) as { input_record_ids: string }).input_record_ids)).not.toContain(part);
    next('brief');
    const cancelled = (db.prepare("SELECT COUNT(*) AS n FROM work_items WHERE task = 'brief' AND status = 'cancelled'").get() as { n: number }).n;
    expect(cancelled).toBe(0);
  });
});