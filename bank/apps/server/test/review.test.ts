import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadPlaybook } from '../src/playbooks.js';
import { createPrincipal } from '../src/principals.js';
import { getRecord, getTags, insertRecord } from '../src/records.js';
import { mergeInto, reviewCounts, reviewQueue, scheduleConflictChecks } from '../src/review.js';
import { saveMemory } from '../src/memory.js';
import { nextWork, submitResult } from '../src/work.js';
import { makeDeps, PLAYBOOKS_DIR } from './helpers.js';

function setup() {
  const { db } = makeDeps();
  const chatgpt = createPrincipal(db, { kind: 'chatgpt', name: 'ChatGPT' });
  const bot = createPrincipal(db, { kind: 'agent', name: 'Scout' });
  const owner = (title: string, body: string, project = 'Orbit') => insertRecord(db, { kind: 'source', type: 'note', title, source: 'manual', bodyMd: body, originKind: 'owner', reviewState: 'confirmed', project });
  // Meaning vectors current for a record's text (as the vector worker leaves them).
  const vectored = (id: string) => {
    db.prepare("INSERT OR REPLACE INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'v', 'test', 1, '2999-01-01T00:00:00.000Z')").run(id);
  };
  const neighbours = (a: string, b: string, sim: number) => {
    db.prepare('INSERT INTO record_neighbors (record_id, neighbor_id, sim) VALUES (?, ?, ?), (?, ?, ?)').run(a, b, sim, b, a, sim);
    vectored(a);
    vectored(b);
  };
  return { db, chatgpt, bot, owner, neighbours, vectored };
}

describe('review queue', () => {
  it('sorts unconfirmed records into lanes, with likely duplicates beside them', () => {
    const { db, chatgpt, bot, owner, neighbours } = setup();
    const confirmed = owner('Launch date', 'Launch is in May.');
    const lead = (saveMemory(db, bot, { title: 'A lead', content_md: 'Lead details.', tags: ['leads'] }) as { record_id: string }).record_id;
    const memo = (saveMemory(db, chatgpt, { title: 'Launch date', content_md: 'Launch moved to June.' }) as { record_id: string }).record_id;
    neighbours(lead, confirmed, 0.95);
    expect(reviewCounts(db)).toMatchObject({ bots: 1, ai: 1, conflicts: 0 });
    const bots = reviewQueue(db, 'bots');
    expect(bots.items[0]).toMatchObject({ id: lead, tags: expect.arrayContaining(['leads']) });
    expect(bots.items[0]!.duplicates).toEqual([{ id: confirmed, revision_id: expect.any(String), title: 'Launch date', sim: 0.95, review_state: 'confirmed' }]);
    expect(reviewQueue(db, 'ai').items[0]!.duplicates.map((d) => d.id)).toEqual([confirmed]); // same title
    expect(memo).toBeTruthy();
  });

  it('merging folds a duplicate into the record it repeats: superseded, tags carried, nothing deleted', () => {
    const { db, bot, owner } = setup();
    const keep = owner('Launch date', 'Launch is in May.');
    const dup = (saveMemory(db, bot, { title: 'Launch date (bot)', content_md: 'May launch.', tags: ['launch'] }) as { record_id: string }).record_id;
    mergeInto(db, dup, keep);
    expect(getRecord(db, dup)!.lifecycle_state).toBe('superseded');
    expect(getTags(db, keep).map((t) => t.tag)).toContain('launch');
    expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'supersedes'").get(keep, dup)).toBeTruthy();
    expect(reviewCounts(db).bots).toBe(0);
    expect(() => mergeInto(db, keep, keep)).toThrow(/itself/);
  });

  it('merged tags are searchable at once; merging back the other way is refused', () => {
    const { db, bot, owner } = setup();
    const a = owner('Launch date', 'Launch is in May.');
    const b = (saveMemory(db, bot, { title: 'Launch date again', content_md: 'May launch.', tags: ['zephyrtag'] }) as { record_id: string }).record_id;
    mergeInto(db, b, a);
    const hits = db.prepare("SELECT d.record_id FROM search_fts f JOIN search_docs d ON d.doc_no = f.rowid WHERE search_fts MATCH 'zephyrtag'").all() as { record_id: string }[];
    expect(hits.map((h) => h.record_id)).toContain(a);
    // A stale suggestion (b listed a as its duplicate, and a listed b): b is no longer active.
    expect(() => mergeInto(db, a, b)).toThrow(/no longer active/);
    expect(() => mergeInto(db, b, a)).toThrow(/already merged/);
    expect(getRecord(db, a)!.lifecycle_state).toBe('active');
    // A cycle through records restored by hand is refused too (a already replaces b).
    db.prepare("UPDATE records SET lifecycle_state = 'active' WHERE id = ?").run(b);
    expect(() => mergeInto(db, a, b)).toThrow(/replaces/);
  });
});

describe('contradiction checks', () => {
  it('checks recently changed records against close neighbours once per version; empty reports are archived', () => {
    const { db, chatgpt, owner, neighbours } = setup();
    const a = owner('Launch date', 'Launch is in May.');
    const b = owner('Launch plan', 'Launch is in June.');
    const lone = owner('Unrelated', 'Something else.');
    neighbours(a, b, 0.8);
    const queued = scheduleConflictChecks(db);
    expect(queued.length).toBe(1); // a with its close neighbour b (b's own check would compare the same two); lone has none
    expect(scheduleConflictChecks(db)).toEqual([]); // already queued
    expect(lone).toBeTruthy();
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'conflicts');
    const item = nextWork(db, pb, 1).items[0]!;
    expect(item.records.map((r) => r.record_id).sort()).toEqual([a, b].sort());
    const found = submitResult(db, pb, chatgpt, { work_id: item.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'Contradictions: launch date', summary_md: `- May [${a}] vs June [${b}]` }) as { record_id: string };
    expect(getRecord(db, found.record_id)).toMatchObject({ type: 'conflict-report', lifecycle_state: 'active' });
    expect(reviewQueue(db, 'conflicts').items[0]!.cites.map((c) => c.id).sort()).toEqual([a, b].sort());
    expect(scheduleConflictChecks(db)).toEqual([]); // b was compared with a in a's check: both checked against what they have now
    // A changed record is checked again, once its vectors (and so its neighbours) are current.
    db.prepare("UPDATE records SET body_md = 'Launch is in July.', body_sha256 = 'changed' WHERE id = ?").run(a);
    db.prepare("UPDATE search_docs SET indexed_sha256 = 'changed', indexed_at = '2998-01-01T00:00:00.000Z' WHERE record_id = ?").run(a);
    db.prepare("UPDATE vector_state SET indexed_at = '2997-01-01T00:00:00.000Z' WHERE record_id = ?").run(a);
    expect(scheduleConflictChecks(db)).toEqual([]); // waiting for its vectors
    db.prepare("UPDATE vector_state SET indexed_at = '2999-01-01T00:00:00.000Z' WHERE record_id = ?").run(a);
    expect(scheduleConflictChecks(db)).toHaveLength(1); // a and b compared again (one check: a's and b's would be the same)
    const next = nextWork(db, pb, 1).items[0]!;
    const none = submitResult(db, pb, chatgpt, { work_id: next.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'No contradictions: launch plan', summary_md: `No contradictions found. [${next.records[0]!.record_id}]` }) as { record_id: string };
    expect(getRecord(db, none.record_id)!.lifecycle_state).toBe('archived');
    expect(scheduleConflictChecks(db)).toEqual([]);
  });

  it('a changed title gets a record checked again', () => {
    const { db, chatgpt, owner, neighbours } = setup();
    const a = owner('Launch: May', 'The launch.');
    const b = owner('Launch plan', 'The launch plan.');
    neighbours(a, b, 0.8);
    scheduleConflictChecks(db);
    const pb = loadPlaybook(PLAYBOOKS_DIR, 'conflicts');
    for (let item = nextWork(db, pb, 1).items[0]; item; item = nextWork(db, pb, 1).items[0]) {
      submitResult(db, pb, chatgpt, { work_id: item.work_id, playbook_version: pb.version, model: 'gpt-6.1-sol', title: 'No contradictions', summary_md: `None. [${item.records[0]!.record_id}]` });
    }
    expect(scheduleConflictChecks(db)).toEqual([]);
    db.prepare("UPDATE records SET title = 'Launch: June' WHERE id = ?").run(a);
    expect(scheduleConflictChecks(db).length).toBeGreaterThanOrEqual(1);
  });

  it('a new neighbour gets a record checked again; nothing counts as checked until a report is accepted', () => {
    const { db, owner, neighbours } = setup();
    const a = owner('Launch date', 'Launch is in May.');
    const b = owner('Launch plan', 'Launch is in June.');
    neighbours(a, b, 0.8);
    const first = scheduleConflictChecks(db);
    expect(first).toHaveLength(1); // one check compares a and b
    // The work is withdrawn (cancelled): not remembered as checked, so it is queued again.
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = 'conflicts'").run();
    expect(scheduleConflictChecks(db)).toHaveLength(1);
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = 'conflicts'").run();
    // A rejected neighbour is not compared against.
    db.prepare("UPDATE records SET review_state = 'rejected' WHERE id = ?").run(b);
    expect(scheduleConflictChecks(db)).toEqual([]);
    const c = owner('Launch timing', 'Launch is in August.');
    neighbours(a, c, 0.85);
    const again = scheduleConflictChecks(db);
    expect(again.length).toBeGreaterThanOrEqual(1);
    const inputs = JSON.parse((db.prepare('SELECT input_record_ids FROM work_items WHERE id = ?').get(again[0]) as { input_record_ids: string }).input_record_ids) as string[];
    expect(inputs).not.toContain(b);
  });
});

describe('QC200 contradiction checks and dates', () => {
  it('an undated basis still holding moves to the dated form; a changed date is checked again', () => {
    const { db, owner, neighbours } = setup();
    const a = owner('Launch date', 'Launch is in May.');
    const b = owner('Launch plan', 'Launch is in June.');
    neighbours(a, b, 0.8);
    const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
    const undated = (id: string) => {
      const r = getRecord(db, id)!;
      return sha([r.title, r.body_sha256, r.project, r.type]);
    };
    // As checked before dates were read.
    for (const [x, y] of [[a, b], [b, a]] as const) {
      db.prepare("INSERT INTO conflict_checks (record_id, basis, checked_at) VALUES (?, ?, 'x')").run(x, sha([undated(x), [[y, undated(y)]]]));
    }
    expect(scheduleConflictChecks(db)).toEqual([]);
    expect((db.prepare('SELECT basis FROM conflict_checks WHERE record_id = ?').get(a) as { basis: string }).basis).toMatch(/^d:/);
    db.prepare("UPDATE records SET source_created_at = '2026-01-05T09:00:00.000Z', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").run(a);
    expect(scheduleConflictChecks(db).length).toBeGreaterThanOrEqual(1);
  });
});