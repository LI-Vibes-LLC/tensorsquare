import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { conflictCheckDue, CONFLICTS_TASK, REVIEW_LIMITS, scheduleConflictChecks } from '../src/review.js';
import { submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const vectored = (id: string) => db.prepare("INSERT OR REPLACE INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'v', 'test', 1, '2999-01-01T00:00:00.000Z')").run(id);
  const neighbours = (a: string, b: string, sim = 0.8) => {
    db.prepare('INSERT OR REPLACE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?), (?, ?, ?)').run(a, b, sim, b, a, sim);
    vectored(a);
    vectored(b);
  };
  const note = (title: string, body: string) => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project: 'Orbit' });
  const pending = () => db.prepare("SELECT id, input_record_ids FROM work_items WHERE task = ? AND status = 'pending'").all(CONFLICTS_TASK) as { id: string; input_record_ids: string }[];
  const due = () => (db.prepare('SELECT record_id FROM conflict_due').all() as { record_id: string }[]).map((r) => r.record_id);
  return { db, chatgpt, neighbours, vectored, note, pending, due };
}

const long = `Long.\n\n${'A long working session, message after message. '.repeat(Math.ceil((REVIEW_LIMITS.readChars + 2000) / 47))}`;

describe('QC318', () => {
  it("an accepted check queued while a neighbour's digest was awaited leaves its record due", () => {
    const { db, chatgpt, neighbours, note, pending, due } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const b = note('Launch plan', 'Launch is in June.');
    const big = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: long, originKind: 'source' });
    neighbours(a, b, 0.9);
    neighbours(a, big, 0.8);
    db.prepare("UPDATE records SET updated_at = '2020-01-01T00:00:00.000Z'").run();
    conflictCheckDue(db, a);
    expect(scheduleConflictChecks(db)).toHaveLength(1);
    const [w] = pending();
    expect(JSON.parse(w!.input_record_ids)).toEqual([a, b]);
    expect(due()).toEqual([a]);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'conflicts');
    expect(submitResult(db, pb, chatgpt, { work_id: w!.id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'No contradictions: launch', summary_md: `None. [${a}]` }).status).toBe('accepted');
    expect(due()).toEqual([a]);
    expect(scheduleConflictChecks(db)).toEqual([]); // nothing new to compare yet
    expect(due()).toEqual([a]);
  });

  it("a digest that is no longer its record's digest (restored from the archive) is neither checked nor compared", () => {
    const { db, chatgpt, neighbours, note, due } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const big = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: long, originKind: 'source' });
    const old = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest: long session (old)', source: 'chatgpt', bodyMd: 'Launch in June.', originKind: 'ai' });
    const cur = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest: long session', source: 'chatgpt', bodyMd: 'Launch moved to July.', originKind: 'ai' });
    db.prepare("INSERT INTO enrichments (id, record_id, task, playbook_version, playbook_sha256, model_reported, principal_id, work_item_id, created_at) VALUES ('enr_old', ?, 'digest', 1, 'x', 'm', ?, 'wrk_x', 'x')").run(old, chatgpt.id);
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(big, cur);
    neighbours(a, old, 0.95);
    neighbours(old, big, 0.9);
    expect(scheduleConflictChecks(db)).toEqual([]); // a's only neighbour is the obsolete digest; the digest itself isn't a candidate
    expect(due()).toEqual([]);
  });
});
