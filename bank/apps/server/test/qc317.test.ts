import { describe, expect, it } from 'vitest';
import { backfillEscapedNoteCites, backfillEscapedReferences } from '../src/db/migrations.js';
import { DIGEST_TASK, scheduleDigests } from '../src/digests.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord } from '../src/records.js';
import { CONFLICTS_TASK, REVIEW_LIMITS, scheduleConflictChecks } from '../src/review.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const submit = (task: string, workId: string, cite: string) => {
    const pb = loadPlaybook(PLAYBOOKS_DIR, task);
    return submitResult(db, pb, chatgpt, { work_id: workId, playbook_version: pb.version, model: 'gpt-6.1-sol', title: `Result: ${task}`, summary_md: `## Outcome\nWhat it says. [${cite}]` }) as { status: string; record_id: string };
  };
  const pending = (task: string) => db.prepare("SELECT id, params, input_record_ids FROM work_items WHERE task = ? AND status = 'pending' ORDER BY created_at, rowid").all(task) as { id: string; params: string; input_record_ids: string }[];
  const vectored = (id: string) => db.prepare("INSERT OR REPLACE INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'v', 'test', 1, '2999-01-01T00:00:00.000Z')").run(id);
  const neighbours = (a: string, b: string, sim = 0.8) => {
    db.prepare('INSERT OR REPLACE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?), (?, ?, ?)').run(a, b, sim, b, a, sim);
    vectored(a);
    vectored(b);
  };
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  const due = () => (db.prepare('SELECT record_id FROM conflict_due ORDER BY record_id').all() as { record_id: string }[]).map((r) => r.record_id);
  return { db, submit, pending, neighbours, vectored, note, due };
}

const MISSING = 'rec_0123456789abcdefghjkmnpqrs';
const long = (tag: string) => `${tag}\n\n${'A long working session, message after message. '.repeat(Math.ceil((REVIEW_LIMITS.readChars + 2000) / 47))}`;

describe('QC317-1: references to missing records, backfilled', () => {
  it("make any live record incomplete, and stay in people notes' and commitments' cites", () => {
    const { db, note } = setup();
    const n = note('Private excerpt', `As quoted from rec&#95;${MISSING.slice(4)}: the terms.`);
    db.prepare("DELETE FROM lineage_pending WHERE record_id = ?").run(n); // as stored before the reading that finds it
    backfillEscapedReferences(db, { everything: true });
    expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ? AND sha256 = ?").get(n, MISSING)).toEqual({ reason: 'unresolved' });
    db.prepare("INSERT INTO entities (id, kind, name, note, note_cites, created_at, updated_at) VALUES ('ent_q', 'person', 'Ana', ?, '[]', 'x', 'x')").run(`Met via rec&#95;${MISSING.slice(4)}.`);
    backfillEscapedNoteCites(db);
    expect(JSON.parse((db.prepare("SELECT note_cites FROM entities WHERE id = 'ent_q'").get() as { note_cites: string }).note_cites)).toEqual([MISSING]);
  });
});

describe('QC317-2: a dependency found later on a stale record', () => {
  it('carries the staleness to what depends on the record that names it', () => {
    const { db, submit, pending } = setup();
    const t = insertRecord(db, { kind: 'derived', type: 'summary', title: 'Summary', source: 'chatgpt', bodyMd: 'Launch in May.', originKind: 'ai' });
    const s = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: `${'A long working session, message after message. '.repeat(160)}`, originKind: 'source' });
    scheduleDigests(db);
    const digest = submit(DIGEST_TASK, pending(DIGEST_TASK)[0]!.id, s);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(t);
    expect(getRecord(db, digest.record_id)!.stale).toBe(0);
    // A rescan now reads that the session cites the stale summary.
    db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at) VALUES ('edg_q317', ?, ?, 'cites', 'x')").run(s, t);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
    expect(getRecord(db, s)!.stale).toBe(0); // a source is never stale itself
  });
});

describe('QC317-3/4: contradiction checks and digests', () => {
  it("a record whose long neighbour has no digest yet stays due, and is checked once the digest is there", () => {
    const { db, note, neighbours, vectored, pending, due } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const big = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: long('Launch.'), originKind: 'source' });
    neighbours(a, big);
    expect(scheduleConflictChecks(db)).toEqual([]);
    expect(due()).toEqual([a]);
    db.prepare("UPDATE records SET updated_at = '2020-01-01T00:00:00.000Z'").run(); // long out of the window
    const dg = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest: long session', source: 'chatgpt', bodyMd: 'Launch moved to June.', originKind: 'ai' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(big, dg);
    vectored(dg);
    expect(scheduleConflictChecks(db)).toHaveLength(1);
    expect(JSON.parse(pending(CONFLICTS_TASK)[0]!.input_record_ids)).toEqual([a, dg]);
    expect(due()).toEqual([]);
  });

  it('a check given a digest that goes stale is withdrawn, its record due; stale digests are not neighbours', () => {
    const { db, note, neighbours, vectored, pending, due } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const big = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: long('Launch.'), originKind: 'source' });
    const dg = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest: long session', source: 'chatgpt', bodyMd: 'Launch moved to June.', originKind: 'ai' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(big, dg);
    const who = (db.prepare("SELECT id FROM principals WHERE kind = 'chatgpt'").get() as { id: string }).id;
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES ('enr_q', ?, 'digest', 1, 'x', 'm', ?, 'wrk_x', 'x')").run(dg, who);
    neighbours(a, big);
    vectored(dg);
    expect(scheduleConflictChecks(db)).toHaveLength(1);
    const [w] = pending(CONFLICTS_TASK);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(dg);
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'conflicts'), 1).items).toEqual([]);
    expect(db.prepare('SELECT status FROM work_items WHERE id = ?').get(w!.id)).toEqual({ status: 'cancelled' });
    expect(due()).toEqual([a]);
    expect(pending(CONFLICTS_TASK)).toEqual([]); // nothing compared against the stale digest
  });
});
