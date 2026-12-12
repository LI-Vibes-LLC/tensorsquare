import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { requeueUnderNewRules, trustFingerprints } from '../src/db/migrations.js';
import { requestDeletion } from '../src/deletion.js';
import { DIGEST_TASK, BRIEF_TASK, scheduleBriefs, scheduleDigests, digestBasis, partBasis } from '../src/digests.js';
import { opsAlerts, runIntegrityCheck } from '../src/ops.js';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, insertRecord, setReviewState } from '../src/records.js';
import { REVIEW_LIMITS, scheduleConflictChecks, CONFLICTS_TASK } from '../src/review.js';
import { createWorkItem, fingerprintV4, nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

// Build 1: the keyword index, confirmation, contradiction checks and digest parts.

function setup() {
  const { db, config } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const submit = (task: string, workId: string, cite: string, title = `Result: ${task}`) => {
    const pb = loadPlaybook(PLAYBOOKS_DIR, task);
    return submitResult(db, pb, chatgpt, { work_id: workId, playbook_version: pb.version, model: 'gpt-6.1-sol', title, summary_md: `## Outcome\nWhat it says. [${cite}]` }) as { status: string; record_id: string };
  };
  const pending = (task: string) => db.prepare("SELECT id, params, input_record_ids FROM work_items WHERE task = ? AND status = 'pending' ORDER BY created_at, rowid").all(task) as { id: string; params: string; input_record_ids: string }[];
  const vectored = (id: string) => db.prepare("INSERT OR REPLACE INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'v', 'test', 1, '2999-01-01T00:00:00.000Z')").run(id);
  const neighbours = (a: string, b: string, sim = 0.8) => {
    db.prepare('INSERT OR REPLACE INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?), (?, ?, ?)').run(a, b, sim, b, a, sim);
    vectored(a);
    vectored(b);
  };
  const note = (title: string, body: string, project: string | null = 'Orbit') => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', project });
  return { db, config, chatgpt, submit, pending, neighbours, vectored, note };
}

const session = (tag: string, chars: number) => `${tag}\n\n${'A long working session, message after message. '.repeat(Math.ceil(chars / 47))}`;

const ftsWhole = (db: ReturnType<typeof setup>['db']) => {
  try {
    db.exec("INSERT INTO search_fts (search_fts) VALUES ('integrity-check')");
    return true;
  } catch {
    return false;
  }
};

/**
 * A long session's index entry replaced twice per transaction, a few times, its words shifting (some versions with a
 * frequent word, some without): with FTS5 secure-delete on, this left words behind. Stops when the index
 * fails its check (a later round can hide it); returns whether it did.
 */
function churn(db: ReturnType<typeof setup>['db'], note: ReturnType<typeof setup>['note']): boolean {
  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
  const words = ['alpha', 'beta', 'gamma', 'delta', 'result', 'found', 'session', 'token', 'value', 'record'];
  const text = (n: number, often: number) => Array.from({ length: n }, () => (rnd() < often ? 'nomatch' : `${words[Math.floor(rnd() * words.length)]}${Math.floor(rnd() * 50)}`)).join(' ');
  for (let i = 0; i < 20; i++) note(`Other ${i}`, text(200, 0.01), null);
  const id = note('Session', text(20_000, 0.02), null);
  const docNo = (db.prepare('SELECT doc_no FROM search_docs WHERE record_id = ?').get(id) as { doc_no: number }).doc_no;
  for (let k = 0; k < 8; k++) {
    const body = text(20_000, k % 3 === 0 ? 0 : 0.02);
    db.transaction(() => {
      for (const title of ['Session', 'Session (tagged)']) {
        db.prepare('DELETE FROM search_fts WHERE rowid = ?').run(docNo);
        db.prepare('INSERT INTO search_fts (rowid, title, headings, tags, body) VALUES (?, ?, ?, ?, ?)').run(docNo, title, '', '', body);
      }
    })();
    if (!ftsWhole(db)) return true;
  }
  return false;
}

describe('Build 1: keyword index', () => {
  it('plain deletes (no FTS5 secure-delete); a deletion request drops the words from the index data at once', () => {
    const { db, note } = setup();
    expect(db.prepare("SELECT v FROM search_fts_config WHERE k = 'secure-delete'").get()).toEqual({ v: 0 });
    const word = 'qzvbrnmxkplorth';
    const id = note('Private', `The ${word} plan.`);
    note('Other', 'Something else.');
    const inData = () => (db.prepare('SELECT COUNT(*) AS n FROM search_fts_data WHERE instr(block, CAST(? AS BLOB)) > 0').get(word) as { n: number }).n;
    expect(inData()).toBeGreaterThan(0);
    requestDeletion(db, [id]);
    expect(inData()).toBe(0);
  });

  it('a long record replaced twice in one transaction leaves the index whole (it broke it under secure-delete)', () => {
    const { db, note } = setup();
    expect(churn(db, note)).toBe(false);
    expect(ftsWhole(db)).toBe(true);
  });

  it('the daily check rebuilds a damaged keyword index, passes, and says so until a clean check', () => {
    const { db, config, note } = setup();
    // The fault as it was: secure-delete on, a long record replaced twice in a transaction.
    db.exec("INSERT INTO search_fts (search_fts, rank) VALUES ('secure-delete', 1)");
    expect(churn(db, note)).toBe(true);
    expect(ftsWhole(db)).toBe(false);
    const out = runIntegrityCheck(db, { artifactsDir: '/nonexistent' });
    expect(out.ok).toBe(true);
    expect(out.repaired).toEqual([expect.stringMatching(/^keyword index rebuilt/)]);
    expect(opsAlerts(db, config).find((a) => /repaired/.test(a.title))).toMatchObject({ level: 'warn' });
    expect(runIntegrityCheck(db, { artifactsDir: '/nonexistent' }).repaired).toEqual([]);
    expect(opsAlerts(db, config).find((a) => /repaired/.test(a.title))).toBeUndefined();
  });
});

describe('Build 1: confirming a record changes nothing written from it', () => {
  it("a digest and a brief stay current, and pending work isn't replaced; disputing still replaces it", () => {
    const { db, submit, pending, note } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: session('Text.', 7000), originKind: 'source', project: 'Orbit' });
    const pricing = note('Pricing', 'Pricing stays at 12k for the quarter.');
    scheduleDigests(db);
    const [d] = pending(DIGEST_TASK);
    const digest = submit(DIGEST_TASK, d!.id, rec);
    expect(digest.status).toBe('accepted');
    expect(scheduleBriefs(db)).toHaveLength(1);
    const [b] = pending(BRIEF_TASK);
    setReviewState(db, rec, 'confirmed');
    setReviewState(db, pricing, 'confirmed'); // a brief input itself
    expect(getRecord(db, digest.record_id)!.stale).toBe(0);
    // The brief queued before the confirmation is still the one handed out, and accepted current.
    expect(nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'brief'), 1).items[0]!.work_id).toBe(b!.id);
    const brief = submit(BRIEF_TASK, b!.id, digest.record_id, 'Brief: Orbit');
    expect(brief.status).toBe('accepted');
    expect(getRecord(db, brief.record_id)!.stale).toBe(0);
    const later = Date.now() + 2 * 24 * 3600_000;
    expect(scheduleDigests(db, later)).toEqual([]);
    expect(scheduleBriefs(db, later)).toEqual([]);
    setReviewState(db, rec, 'disputed');
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
  });

  it('migration 160 moves a confirmation-only change on: bases to v5, the result current again', () => {
    const { db, submit, pending } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: session('Text.', 7000), originKind: 'source' });
    scheduleDigests(db);
    const [d] = pending(DIGEST_TASK);
    const digest = submit(DIGEST_TASK, d!.id, rec);
    // As before the upgrade: stored as version 4 while unreviewed, then confirmed (the old trigger made it stale).
    const r = getRecord(db, rec)!;
    const v4 = fingerprintV4({ ...r, review_state: 'unreviewed' });
    db.prepare('UPDATE digests SET basis = ? WHERE record_id = ?').run(v4, rec);
    db.prepare('UPDATE work_items SET params = json_set(params, ?, ?, ?, 4) WHERE id = ?').run(`$.input_fp.${rec}`, v4, '$.fp_v', d!.id);
    db.prepare("UPDATE records SET review_state = 'confirmed' WHERE id = ?").run(rec);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(digest.record_id);
    trustFingerprints(db);
    expect((db.prepare('SELECT basis FROM digests WHERE record_id = ?').get(rec) as { basis: string }).basis).toBe(digestBasis(getRecord(db, rec)!));
    expect(getRecord(db, digest.record_id)!.stale).toBe(0);
    expect(scheduleDigests(db, Date.now() + 2 * 24 * 3600_000)).toEqual([]);
  });

  it('migration 160 moves digest parts written before parts were told the date, as migration 121 dated them', () => {
    const { db, submit, pending } = setup();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Old session', source: 'codex', bodyMd: `${half('One')}\n\n${half('Two')}`, originKind: 'source' });
    scheduleDigests(db);
    const [p1] = pending(DIGEST_TASK);
    expect(submit(DIGEST_TASK, p1!.id, rec).status).toBe('accepted');
    // As before 26 Oct: its work item wasn't told the date, review state or type, and migration 121 dated its basis from the
    // record (unreviewed then; confirmed since).
    const r = getRecord(db, rec)!;
    const row = db.prepare('SELECT slice_sha FROM digest_parts WHERE record_id = ? AND part_index = 0').get(rec) as { slice_sha: string };
    const slice = row.slice_sha.split(':')[0]!;
    const h16 = (v: unknown[]) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
    db.prepare('UPDATE digest_parts SET slice_sha = ? WHERE record_id = ? AND part_index = 0').run(`${slice}:d:${h16([r.title, r.project, 'unreviewed', r.type, r.source_created_at])}`, rec);
    db.prepare("UPDATE work_items SET params = json_remove(params, '$.occurred_at', '$.review_state', '$.type') WHERE id = ?").run(p1!.id);
    db.prepare("UPDATE records SET review_state = 'confirmed' WHERE id = ?").run(rec);
    trustFingerprints(db);
    expect((db.prepare('SELECT slice_sha FROM digest_parts WHERE record_id = ? AND part_index = 0').get(rec) as { slice_sha: string }).slice_sha).toBe(partBasis(slice, r.source_created_at));
    // A part from a basis it can't reproduce (another title, not the record's or its item's) is left, and written again.
    db.prepare('UPDATE digest_parts SET slice_sha = ? WHERE record_id = ? AND part_index = 0').run(`${slice}:d:${h16(['Some other title', r.project, 'unreviewed', r.type, r.source_created_at])}`, rec);
    trustFingerprints(db);
    expect((db.prepare('SELECT slice_sha FROM digest_parts WHERE record_id = ? AND part_index = 0').get(rec) as { slice_sha: string }).slice_sha).toContain(':d:');
  });

  it("migration 160 leaves a result stale when its record's text changed too", () => {
    const { db, submit, pending } = setup();
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Session', source: 'claude-code', bodyMd: session('Text.', 7000), originKind: 'source' });
    scheduleDigests(db);
    const [d] = pending(DIGEST_TASK);
    const digest = submit(DIGEST_TASK, d!.id, rec);
    db.prepare('UPDATE work_items SET params = json_set(params, ?, ?, ?, 4) WHERE id = ?').run(`$.input_fp.${rec}`, fingerprintV4({ ...getRecord(db, rec)!, body_sha256: 'older' }), '$.fp_v', d!.id);
    db.prepare('UPDATE records SET stale = 1 WHERE id = ?').run(digest.record_id);
    trustFingerprints(db);
    expect(getRecord(db, digest.record_id)!.stale).toBe(1);
  });
});

describe('Build 1: contradiction checks', () => {
  it("a long record isn't checked itself; as a neighbour it is read through its digest", () => {
    const { db, note, neighbours, vectored, pending } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const long = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long session', source: 'claude-code', bodyMd: session('Launch.', REVIEW_LIMITS.readChars + 2000), originKind: 'source', project: 'Orbit' });
    const dg = insertRecord(db, { kind: 'derived', type: 'digest', title: 'Digest: long session', source: 'chatgpt', bodyMd: `Launch moved to June. [${long}]`, originKind: 'ai', project: 'Orbit' });
    db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', '2026-10-28T00:00:00.000Z')").run(long, dg);
    neighbours(a, long);
    vectored(dg);
    expect(scheduleConflictChecks(db)).toHaveLength(1); // a's check; the long record's own isn't queued
    const [w] = pending(CONFLICTS_TASK);
    expect(JSON.parse(w!.input_record_ids)).toEqual([a, dg]);
    expect(JSON.parse(w!.params).record_id).toBe(a);
    const item = nextWork(db, loadPlaybook(PLAYBOOKS_DIR, 'conflicts'), 1).items[0]!;
    expect(item.records.every((r) => !r.truncated)).toBe(true);
    expect(item.params).not.toHaveProperty('pair_fp');
  });

  it("records compared in one check aren't checked again against each other; a change brings them back", () => {
    const { db, note, neighbours, submit, pending } = setup();
    const [a, b, c] = [note('Launch date', 'Launch is in May.'), note('Launch plan', 'Launch is in June.'), note('Launch timing', 'Launch in spring.')];
    neighbours(a, b);
    neighbours(a, c);
    neighbours(b, c);
    expect(scheduleConflictChecks(db)).toHaveLength(1); // a with b and c: b's and c's checks would compare the same three
    const [w] = pending(CONFLICTS_TASK);
    expect(submit(CONFLICTS_TASK, w!.id, a, 'No contradictions: launch').status).toBe('accepted');
    expect(scheduleConflictChecks(db)).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM conflict_pairs').get()).toEqual({ n: 3 });
    db.prepare("UPDATE records SET title = 'Launch plan (June)' WHERE id = ?").run(b);
    expect(scheduleConflictChecks(db).length).toBeGreaterThanOrEqual(1);
  });

  it("another check's report is never a neighbour", () => {
    const { db, note, neighbours, pending } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const report = insertRecord(db, { kind: 'derived', type: 'conflict-report', title: 'Contradictions: launch', source: 'chatgpt', bodyMd: `May vs June [${a}]`, originKind: 'ai' });
    const b = note('Launch plan', 'Launch is in June.');
    neighbours(a, report, 0.95);
    neighbours(a, b);
    scheduleConflictChecks(db);
    for (const w of pending(CONFLICTS_TASK)) expect(JSON.parse(w.input_record_ids)).not.toContain(report);
  });
});

describe('Build 1: the queue under the new rules (migration 161)', () => {
  it('withdraws a check given a record too long to read, and a repeat of a current brief; returns what was set aside', () => {
    const { db, note, submit, pending } = setup();
    const a = note('Launch date', 'Launch is in May.');
    const long = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'claude-code', bodyMd: session('x', 20_000), originKind: 'source' });
    const check = createWorkItem(db, CONFLICTS_TASK, [a, long], false, { record_id: a, basis: 'd:x' });
    note('Pricing', 'Pricing stays at 12k for the quarter.');
    scheduleBriefs(db);
    const [b] = pending(BRIEF_TASK);
    submit(BRIEF_TASK, b!.id, a, 'Brief: Orbit');
    const repeat = createWorkItem(db, BRIEF_TASK, JSON.parse(b!.input_record_ids), false, JSON.parse(b!.params));
    const commit = createWorkItem(db, 'commitments', [a], false, { record_id: a, basis: 'v2:x' });
    db.prepare("UPDATE work_items SET held_until = '2999-01-01T00:00:00.000Z', hold_count = 2, held_by = 'prn_x', hold_reason = 'May have been done since.' WHERE id = ?").run(commit);
    requeueUnderNewRules(db);
    const row = (id: string) => db.prepare('SELECT status, cancel_reason, held_until, hold_count, hold_reason FROM work_items WHERE id = ?').get(id);
    expect(row(check)).toMatchObject({ status: 'cancelled', cancel_reason: 'too_long' });
    expect(row(repeat)).toMatchObject({ status: 'cancelled', cancel_reason: 'duplicate' });
    expect(row(commit)).toEqual({ status: 'pending', cancel_reason: null, held_until: null, hold_count: 0, hold_reason: null });
  });

  it('withdraws a check whose records another pending check compares, and keeps the wider one', () => {
    const { db, note } = setup();
    const [a, b, c] = [note('A', 'Launch is in May.'), note('B', 'Launch is in June.'), note('C', 'Launch in spring.')];
    const wide = createWorkItem(db, CONFLICTS_TASK, [b, a, c], false, { record_id: b, basis: 'd:x' });
    const narrow = createWorkItem(db, CONFLICTS_TASK, [a, b], false, { record_id: a, basis: 'd:y' });
    requeueUnderNewRules(db);
    const row = (id: string) => db.prepare('SELECT status, cancel_reason, params FROM work_items WHERE id = ?').get(id) as { status: string; cancel_reason: string | null; params: string };
    expect(row(narrow)).toMatchObject({ status: 'cancelled', cancel_reason: 'duplicate' });
    expect(row(wide).status).toBe('pending');
    expect(Object.keys(JSON.parse(row(wide).params).pair_fp).sort()).toEqual([a, b, c].sort());
  });
});
