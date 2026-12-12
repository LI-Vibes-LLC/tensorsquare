import { describe, expect, it } from 'vitest';
import { requeueUnderNewRules, restaleCombinedDigests, trustFingerprints } from '../src/db/migrations.js';
import { DIGEST_TASK, scheduleDigests } from '../src/digests.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord } from '../src/records.js';
import { conflictCheckDue, CONFLICTS_TASK, scheduleConflictChecks } from '../src/review.js';
import { callsUncitedTool, recordIdsIn } from '../src/textrefs.js';
import { createWorkItem, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const submit = (task: string, workId: string, cite: string, title = `Result: ${task}`) => {
    const pb = loadPlaybook(PLAYBOOKS_DIR, task);
    return submitResult(db, pb, chatgpt, { work_id: workId, playbook_version: pb.version, model: 'gpt-6.1-sol', title, summary_md: `## Outcome\nWhat it says. [${cite}]` }) as { status: string; record_id: string };
  };
  const pending = (task: string) => db.prepare("SELECT id, params, input_record_ids FROM work_items WHERE task = ? AND status = 'pending' ORDER BY created_at, rowid").all(task) as { id: string; params: string; input_record_ids: string }[];
  const neighbours = (a: string, b: string, sim = 0.8) => {
    db.prepare('INSERT OR REPLACE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?), (?, ?, ?)').run(a, b, sim, b, a, sim);
    for (const id of [a, b]) db.prepare("INSERT OR REPLACE INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'v', 'test', 1, '2999-01-01T00:00:00.000Z')").run(id);
  };
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  return { db, submit, pending, neighbours, note };
}

const ID = 'rec_0123456789abcdefghjkmnpqrs';

describe('QC316-1: a NUL splitting an entity or escape', () => {
  it('is read through, at any decoding level', () => {
    expect(callsUncitedTool('{"name":"tensorbank&\\u0000#95;people"}')).toBe(true);
    expect(callsUncitedTool('{"m":"{\\"name\\":\\"tensorbank&\\\\u0000#95;watches\\"}"}')).toBe(true);
    expect(recordIdsIn(`{"x":"rec&\\u0000#95;${ID.slice(4)}"}`)).toContain(ID);
    expect(recordIdsIn(`see rec\\\u0000_${ID.slice(4)}`)).toContain(ID);
    expect(callsUncitedTool('{"name":"tensorbank_search"}')).toBe(false);
  });
});

describe('QC316-2/3: migration 160 keeps what is really stale', () => {
  it("a result whose source cites a record stale from its own inputs stays stale", () => {
    const { db, submit, pending } = setup();
    const cited = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: 'Launch in May.', originKind: 'ai' });
    const body = `Notes citing [${cited}].\n\n${'A long working session, message after message. '.repeat(160)}`;
    const s = insertRecord(db, { kind: 'source', type: 'note', title: 'Session notes', source: 'manual', bodyMd: body, originKind: 'owner' });
    db.prepare("INSERT OR IGNORE INTO edges (id, src_id, dst_id, rel, created_at) VALUES ('edg_qc316', ?, ?, 'cites', '2026-10-28T00:00:00.000Z')").run(s, cited);
    scheduleDigests(db);
    const digest = submit(DIGEST_TASK, pending(DIGEST_TASK)[0]!.id, s);
    expect(digest.status).toBe('accepted');
    // The cited summary goes stale (its own input changed), and the digest with it, as the triggers do.
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(cited);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
    trustFingerprints(db);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
  });

  it('a combined digest whose record was renamed stays stale; its parts are current again', () => {
    const { db, submit, pending } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Acme session', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source' });
    scheduleDigests(db);
    for (const p of pending(DIGEST_TASK)) expect(submit(DIGEST_TASK, p.id, rec).status).toBe('accepted');
    const [combine] = pending(DIGEST_TASK);
    const parts = JSON.parse(combine!.input_record_ids) as string[];
    const digest = submit(DIGEST_TASK, combine!.id, parts[0]!);
    expect(digest.status).toBe('accepted');
    db.prepare("UPDATE records SET title = 'Globex session' WHERE id = ?").run(rec);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
    trustFingerprints(db);
    expect(parts.map((p) => getRecord(db, p)!.stale)).toEqual([0, 0]);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
    // As migration 160 could leave it (cleared from its parts): migration 162 makes it stale again.
    db.prepare('UPDATE records SET stale = 0 WHERE id = ?').run(digest.record_id);
    expect(restaleCombinedDigests(db)).toBe(1);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
  });
});

describe('QC316-4: withdrawn contradiction checks', () => {
  it("a check with a rejected record doesn't cover a smaller one", () => {
    const { db, note } = setup();
    const [a, b, c] = [note('A', 'Launch is in May.'), note('B', 'Launch is in June.'), note('C', 'Launch in spring.')];
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(c);
    createWorkItem(db, CONFLICTS_TASK, [b, a, c], false, { record_id: b, basis: 'd:x' });
    const narrow = createWorkItem(db, CONFLICTS_TASK, [a, b], false, { record_id: a, basis: 'd:y' });
    requeueUnderNewRules(db);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(narrow)).toEqual({ status: 'pending' });
  });

  it('a record due again is checked however long ago it changed; a replaced check makes its record due', () => {
    const { db, note, neighbours, pending } = setup();
    const [a, b] = [note('Launch date', 'Launch is in May.'), note('Launch plan', 'Launch is in June.')];
    neighbours(a, b);
    db.prepare("UPDATE records SET updated_at = '2020-01-01T00:00:00.000Z'").run();
    expect(scheduleConflictChecks(db)).toEqual([]); // outside the window of recent changes
    conflictCheckDue(db, a);
    expect(scheduleConflictChecks(db)).toHaveLength(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM conflict_due').get()).toEqual({ n: 0 });
    // Its neighbour's title changes (no new updated_at): the queued check is replaced, still for a.
    const [first] = pending(CONFLICTS_TASK);
    db.prepare("UPDATE records SET title = 'Launch plan (June)' WHERE id = ?").run(b);
    scheduleConflictChecks(db);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(first!.id)).toEqual({ status: 'cancelled' });
    const next = pending(CONFLICTS_TASK);
    expect(next).toHaveLength(1);
    expect(JSON.parse(next[0]!.params).record_id).toBe(a);
  });
});
