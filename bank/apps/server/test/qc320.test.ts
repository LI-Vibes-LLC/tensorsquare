import { describe, expect, it } from 'vitest';
import { repairWithdrawnConfirmations } from '../src/db/migrations.js';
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
  const pending = (task: string) => db.prepare("SELECT id, params FROM work_items WHERE task = ? AND status = 'pending' ORDER BY created_at, rowid").all(task) as { id: string; params: string }[];
  return { db, chatgpt, status, pending };
}

const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;

describe('QC320', () => {
  it("a long record's queued parts are replaced when its confirmation is withdrawn, and handed out", () => {
    const { db, status, pending } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source', reviewState: 'confirmed' });
    scheduleDigests(db);
    const before = pending(DIGEST_TASK).map((p) => p.id);
    expect(before).toHaveLength(2);
    setReviewState(db, rec, 'unreviewed');
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'digest');
    const items = nextWork(db, pb, 1).items;
    expect(items).toHaveLength(1);
    expect(before).not.toContain(items[0]!.work_id);
    for (const id of before) expect(status(id)).toBe('cancelled');
    // Asked for by an old id: followed to its replacement, without looping.
    expect(nextWork(db, pb, 1, { workId: before[0]! }).items.map((i) => i.work_id)).not.toContain(before[0]);
  });

  it('a confirmation given after queueing and withdrawn after the work went out is a change', () => {
    const { db, chatgpt, status } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner' });
    const ask = createWorkItem(db, 'answer', [rec], false, { question: 'When is the launch?' });
    setReviewState(db, rec, 'confirmed');
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'answer');
    expect(nextWork(db, pb, 1, { workId: ask }).items[0]!.records[0]!.review_state).toBe('confirmed');
    setReviewState(db, rec, 'unreviewed');
    const out = submitResult(db, pb, chatgpt, { work_id: ask, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Answer: launch', summary_md: `In May. [${rec}]` });
    expect(out.status).toBe('rejected');
    expect(status(ask)).toBe('cancelled');
  });

  it('migration 165 makes stale what was written while a since-withdrawn confirmation stood, and tells queued work', () => {
    const { db } = setup();
    db.prepare("UPDATE schema_migrations SET applied_at = '2026-10-27T00:00:00.000Z' WHERE version = 160").run();
    const x = insertRecord(db, { kind: 'source', type: 'note', title: 'Launch', source: 'manual', bodyMd: 'Launch is in May.', originKind: 'owner' });
    const before = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Older summary', source: 'chatgpt', bodyMd: `May. [${x}]`, originKind: 'ai' });
    const r = insertRecord(db, { kind: 'derived', type: 'brief', title: 'Brief', source: 'chatgpt', bodyMd: `Launch in May. [${x}]`, originKind: 'ai' });
    for (const d of [before, r]) db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES (?, ?, ?, 'derived_from', 'x')").run(`edg_${d.slice(-6)}`, d, x);
    const ask = createWorkItem(db, 'answer', [x], false, { question: 'When?' });
    // As it was under migrations 160-163: confirmed, written from, then the confirmation withdrawn without anything going stale.
    db.prepare("UPDATE records SET review_state = 'unreviewed', verified_at = '2026-10-28T01:00:00.000Z' WHERE id = ?").run(x);
    db.prepare("INSERT INTO review_events (record_id, state, at) VALUES (?, 'confirmed', '2026-10-28T01:00:00.000Z'), (?, 'unreviewed', '2026-10-28T03:00:00.000Z')").run(x, x);
    db.prepare("UPDATE records SET created_at = '2026-10-28T00:30:00.000Z', stale = 0 WHERE id = ?").run(before);
    db.prepare("UPDATE records SET created_at = '2026-10-28T02:00:00.000Z', stale = 0 WHERE id = ?").run(r);
    db.prepare("UPDATE work_items SET created_at = '2026-10-28T02:30:00.000Z' WHERE id = ?").run(ask);
    expect(repairWithdrawnConfirmations(db)).toEqual({ stale: 1, work: 1 });
    expect(getRecord(db, r)!.stale).toBe(1);
    expect(getRecord(db, before)!.stale).toBe(0); // written before it was confirmed: it says "(unconfirmed)" already
    expect(JSON.parse((db.prepare('SELECT params FROM work_items WHERE id = ?').get(ask) as { params: string }).params).confirmed_inputs).toEqual([x]);
  });
});
