import { describe, expect, it } from 'vitest';
import { DIGEST_LIMITS, DIGEST_TASK, partBasis, planDigest } from '../src/digests.js';
import { addEdge, getRecord, insertRecord, ownerEditRecord, upstreamOutOfDate } from '../src/records.js';
import { reindexAll } from '../src/search/indexer.js';
import { pendingCount } from '../src/vectors/store.js';
import { makeDeps } from './helpers.js';

describe('QC358-2: a stale digest part that cites another record', () => {
  it('is written again, not made current by its slice holding', () => {
    const { db } = makeDeps();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'claude-code', bodyMd: `${half('One.')}\n\n${half('Two.')}`, originKind: 'source' });
    const other = insertRecord(db, { kind: 'source', type: 'note', title: 'Cited', source: 'manual', bodyMd: 'A fact.', originKind: 'owner' });
    const full = getRecord(db, rec)!;
    expect(full.body_md.length).toBeGreaterThan(DIGEST_LIMITS.partChars);
    // The parts as planDigest splits the record now (it queues them), then cancelled: they are written below.
    planDigest(db, full, Date.now(), true);
    const planned = (db.prepare("SELECT params FROM work_items WHERE task = ? AND status = 'pending'").all(DIGEST_TASK) as { params: string }[]).map(
      (w) => JSON.parse(w.params) as { part: number; slice_sha: string; occurred_at: unknown },
    );
    expect(planned.map((p) => p.part)).toEqual([1, 2]);
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = ?").run(DIGEST_TASK);
    // Part 1 written from its slice alone; part 2 also cites another record. Both stale since.
    const written = planned.map((p) => {
      const id = insertRecord(db, { kind: 'derived', type: 'digest', title: `Part ${p.part}`, source: 'tensorbank', bodyMd: `Part ${p.part}.`, originKind: 'ai' });
      addEdge(db, id, rec, 'derived_from', { origin: 'system' });
      if (p.part === 2) addEdge(db, id, other, 'cites', { origin: 'system' });
      db.prepare('INSERT INTO digest_parts (record_id, part_index, slice_sha, part_record_id, updated_at) VALUES (?, ?, ?, ?, ?)').run(rec, p.part - 1, partBasis(p.slice_sha, p.occurred_at ?? null), id, 'x');
      return id;
    });
    db.prepare('UPDATE records SET stale = 1 WHERE id IN (?, ?)').run(written[0], written[1]);
    const queued = planDigest(db, full, Date.now(), true);
    expect(getRecord(db, written[0]!)!.stale).toBe(0); // its slice holds and it depends on nothing else: current again
    expect(getRecord(db, written[1]!)!.stale).toBe(1); // it cites another record: written again
    const parts = (db.prepare('SELECT params FROM work_items WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(queued)) as { params: string }[]).map(
      (w) => (JSON.parse(w.params) as { part?: number }).part,
    );
    expect(parts).toEqual([2]);
  });
});
describe('QC359-2: staleness that came through the record itself', () => {
  it('a stale part whose record cites a record changed since is written again', () => {
    const { db } = makeDeps();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const rec = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'claude-code', bodyMd: `${half('One.')}\n\n${half('Two.')}`, originKind: 'source' });
    const cited = insertRecord(db, { kind: 'source', type: 'note', title: 'Cited', source: 'manual', bodyMd: 'A fact.', originKind: 'owner' });
    addEdge(db, rec, cited, 'cites', { origin: 'system' }); // the transcript cites it, not the parts
    const full = getRecord(db, rec)!;
    planDigest(db, full, Date.now(), true);
    const planned = (db.prepare("SELECT params FROM work_items WHERE task = ? AND status = 'pending'").all(DIGEST_TASK) as { params: string }[]).map(
      (w) => JSON.parse(w.params) as { part: number; slice_sha: string; occurred_at: unknown },
    );
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = ?").run(DIGEST_TASK);
    const written = planned.map((p) => {
      const id = insertRecord(db, { kind: 'derived', type: 'digest', title: `Part ${p.part}`, source: 'tensorbank', bodyMd: `Part ${p.part}.`, originKind: 'ai' });
      addEdge(db, id, rec, 'derived_from', { origin: 'system' });
      db.prepare('INSERT INTO digest_parts (record_id, part_index, slice_sha, part_record_id, updated_at) VALUES (?, ?, ?, ?, ?)').run(rec, p.part - 1, partBasis(p.slice_sha, p.occurred_at ?? null), id, 'x');
      return id;
    });
    // The cited record changed after the parts were written, which made them stale through the transcript.
    db.prepare("UPDATE records SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(cited);
    db.prepare('UPDATE records SET stale = 1 WHERE id IN (?, ?)').run(written[0], written[1]);
    const queued = planDigest(db, full, Date.now(), true);
    expect(written.map((id) => getRecord(db, id)!.stale)).toEqual([1, 1]);
    expect((db.prepare('SELECT params FROM work_items WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(queued)) as { params: string }[]).length).toBe(2);
  });
});

describe('QC360-2: staleness that came down a chain of source records', () => {
  it('a part whose record cites a source that cites a source edited since is written again', () => {
    const { db } = makeDeps();
    const half = (tag: string) => `${tag}\n\n${'Line of the session transcript, with some detail in it. '.repeat(1100)}`;
    const a = insertRecord(db, { kind: 'source', type: 'conversation', title: 'Long', source: 'claude-code', bodyMd: `${half('One.')}\n\n${half('Two.')}`, originKind: 'source' });
    const b = insertRecord(db, { kind: 'source', type: 'note', title: 'B', source: 'manual', bodyMd: 'B cites C.', originKind: 'owner' });
    const c = insertRecord(db, { kind: 'source', type: 'note', title: 'C', source: 'manual', bodyMd: 'A fact.', originKind: 'owner' });
    addEdge(db, a, b, 'cites', { origin: 'system' });
    addEdge(db, b, c, 'cites', { origin: 'system' });
    const full = getRecord(db, a)!;
    planDigest(db, full, Date.now(), true);
    const planned = (db.prepare("SELECT params FROM work_items WHERE task = ? AND status = 'pending'").all(DIGEST_TASK) as { params: string }[]).map(
      (w) => JSON.parse(w.params) as { part: number; slice_sha: string; occurred_at: unknown },
    );
    db.prepare("UPDATE work_items SET status = 'cancelled' WHERE task = ?").run(DIGEST_TASK);
    const written = planned.map((p) => {
      const id = insertRecord(db, { kind: 'derived', type: 'digest', title: `Part ${p.part}`, source: 'tensorbank', bodyMd: `Part ${p.part}.`, originKind: 'ai' });
      addEdge(db, id, a, 'derived_from', { origin: 'system' });
      db.prepare('INSERT INTO digest_parts (record_id, part_index, slice_sha, part_record_id, updated_at) VALUES (?, ?, ?, ?, ?)').run(a, p.part - 1, partBasis(p.slice_sha, p.occurred_at ?? null), id, 'x');
      return id;
    });
    // C is edited (after the parts were written): the triggers mark the parts stale through A and B.
    db.prepare("UPDATE records SET created_at = '2000-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(written[0], written[1]);
    ownerEditRecord(db, c, { bodyMd: 'A corrected fact.', note: 'edit' });
    // The dependency triggers did it, through A and B (nothing set by hand).
    expect(written.map((id) => getRecord(db, id)!.stale)).toEqual([1, 1]);
    const queued = planDigest(db, full, Date.now(), true);
    expect(written.map((id) => getRecord(db, id)!.stale)).toEqual([1, 1]);
    expect(queued.length).toBe(2);
  });
});
describe('QC361-1: a chain longer than any fixed depth', () => {
  it('upstreamOutOfDate follows 30 source records, and ends on a cycle', () => {
    const { db } = makeDeps();
    const chain = Array.from({ length: 31 }, (_, i) => insertRecord(db, { kind: 'source', type: 'note', title: `S${i}`, source: 'manual', bodyMd: `Source ${i}.`, originKind: 'owner' }));
    for (let i = 0; i < 30; i++) addEdge(db, chain[i]!, chain[i + 1]!, 'cites', { origin: 'system' });
    const part = insertRecord(db, { kind: 'derived', type: 'digest', title: 'P', source: 'tensorbank', bodyMd: 'P.', originKind: 'ai' });
    addEdge(db, part, chain[0]!, 'derived_from', { origin: 'system' });
    expect(upstreamOutOfDate(db, [part], { since: '2999-01-01T00:00:00.000Z', exclude: [chain[0]!] })).toBe(false);
    db.prepare("UPDATE records SET updated_at = '3000-01-01T00:00:00.000Z' WHERE id = ?").run(chain[30]);
    expect(upstreamOutOfDate(db, [part], { since: '2999-01-01T00:00:00.000Z', exclude: [chain[0]!] })).toBe(true);
    // A cycle back to the start: still ends.
    db.prepare("INSERT INTO edges (id, src_id, dst_id, rel, created_at, origin) VALUES ('edg_cycle', ?, ?, 'cites', 'x', 'system')").run(chain[30], chain[0]);
    expect(upstreamOutOfDate(db, [part], { since: '3001-01-01T00:00:00.000Z' })).toBe(false);
  });
});
describe('QC358-3: a full rebuild moves every stamp past its old one', () => {
  it('vectors built from the old stamp are out of date after reindexAll, whatever the clock', () => {
    const { db } = makeDeps();
    const rec = insertRecord(db, { kind: 'source', type: 'note', title: 'N', source: 'manual', bodyMd: 'Text.', originKind: 'owner' });
    // Vectors built at a stamp later than the clock now reads (it was put back since).
    db.prepare("UPDATE search_docs SET indexed_at = '2999-01-01T00:00:00.000Z' WHERE record_id = ?").run(rec);
    db.prepare("INSERT INTO vector_state (record_id, indexed_sha256, model, chunks, indexed_at) VALUES (?, 'k', 'm', 1, '2999-01-01T00:00:00.000Z')").run(rec);
    expect(pendingCount(db, 'm')).toBe(0);
    reindexAll(db);
    const stamp = (db.prepare('SELECT indexed_at FROM search_docs WHERE record_id = ?').get(rec) as { indexed_at: string }).indexed_at;
    expect(stamp > '2999-01-01T00:00:00.000Z').toBe(true);
    expect(pendingCount(db, 'm')).toBe(1);
  });
});
