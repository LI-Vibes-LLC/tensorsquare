import { describe, expect, it } from 'vitest';
import { COMMIT_LIMITS, COMMIT_TASK, scheduleCommitments } from '../src/commitments.js';
import { MIGRATIONS } from '../src/db/migrations.js';
import { createPrincipal } from '../src/principals.js';
import { insertRecord } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC156', () => {
  it('migration 96 drops proposals about deleted records, whatever their payload names', () => {
    const { db } = makeDeps();
    const app = createPrincipal(db, { kind: 'assistant', name: 'Codex' });
    const gone = insertRecord(db, { kind: 'source', type: 'note', title: 'Gone', source: 'manual', bodyMd: 'x', originKind: 'owner' });
    const kept = insertRecord(db, { kind: 'source', type: 'note', title: 'Kept', source: 'manual', bodyMd: 'y', originKind: 'owner' });
    const ins = db.prepare("INSERT INTO metadata_proposals (id, record_id, principal_id, payload, status, created_at) VALUES (?, ?, ?, ?, 'pending', 'x')");
    ins.run('prp_gone', gone, app.id, JSON.stringify({ note: 'Its pay band is high.' }));
    ins.run('prp_kept', kept, app.id, JSON.stringify({ tags: ['x'] }));
    db.prepare("UPDATE records SET lifecycle_state = 'deleted' WHERE id = ?").run(gone);
    db.exec(MIGRATIONS.find((m) => m.version === 96)!.sql);
    expect(db.prepare('SELECT id FROM metadata_proposals').all()).toEqual([{ id: 'prp_kept' }]);
  });

  it("long records whose digests were rejected don't take the run's places", () => {
    const { db } = makeDeps();
    const long = 'Long session text. '.repeat(Math.ceil(COMMIT_LIMITS.maxRecordChars / 19) + 10);
    const older = insertRecord(db, { kind: 'source', type: 'note', title: 'Older', source: 'manual', bodyMd: 'We agreed Ana sends the contract by Friday. '.repeat(6), originKind: 'owner', reviewState: 'confirmed' });
    db.prepare("UPDATE records SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(older);
    for (let i = 0; i < COMMIT_LIMITS.perRun; i++) {
      const src = insertRecord(db, { kind: 'source', type: 'conversation', title: `Long ${i}`, source: 'manual', bodyMd: long, originKind: 'owner', reviewState: 'confirmed' });
      const dig = insertRecord(db, { kind: 'derived', type: 'digest', title: `Digest ${i}`, source: 'chatgpt', bodyMd: `Digest [${src}]`, originKind: 'ai', reviewState: 'rejected' });
      db.prepare("INSERT INTO digests (record_id, digest_record_id, basis, updated_at) VALUES (?, ?, 'b', 'x')").run(src, dig);
    }
    scheduleCommitments(db);
    const queued = db.prepare("SELECT json_extract(params, '$.record_id') AS r FROM work_items WHERE task = ? AND status = 'pending'").all(COMMIT_TASK) as { r: string }[];
    expect(queued.map((q) => q.r)).toEqual([older]);
  });
});
