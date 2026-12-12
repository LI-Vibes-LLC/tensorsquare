import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { removeRepo, saveRepo, saveToken } from '../src/github.js';
import { ingestSourceItem, insertRecord, markLineageIncomplete, ownerEditRecord, recordIdsIn } from '../src/records.js';
import { makeDeps } from './helpers.js';

describe('QC round 91', () => {
  it('finds an id after a nested JSON escape', () => {
    const id = 'rec_01k8z3abcdefghjkmnpqrstvwx';
    expect(recordIdsIn(`{"args":"{\\"text\\":\\"plan\\\\n${id}\\"}"}`)).toEqual([id]);
  });

  it('a held observation keeps what it names as dependencies before a legacy reason is cleared', () => {
    const { db } = makeDeps();
    const secret = insertRecord(db, { kind: 'source', type: 'note', title: 'Finance', source: 'manual', bodyMd: 'Private numbers.', originKind: 'owner', reviewState: 'confirmed' });
    const id = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: 'Copied: private numbers.' }).recordId;
    ownerEditRecord(db, id, { title: 'Renamed by the owner' });
    markLineageIncomplete(db, id, 'legacy');
    const out = ingestSourceItem(db, { source: 'claude-code', sourceRef: 's1', type: 'conversation', title: 'S', bodyMd: `Copied: private numbers.\n> TensorBank records: [${secret}]` });
    expect(out.status).toBe('held');
    expect(db.prepare("SELECT 1 FROM edges WHERE src_id = ? AND dst_id = ? AND rel = 'cites'").get(id, secret)).toBeTruthy();
    // The record shows the owner's edit of an earlier version, whose provenance this observation doesn't recover: it stays
    // held (QC192), with the dependencies it named added.
    expect(db.prepare("SELECT reason FROM lineage_pending WHERE record_id = ?").get(id)).toEqual({ reason: 'legacy' });
  });

  it('a repository’s project change re-reads it; removing it forgets what its rule left out', async () => {
    const { db } = makeDeps();
    const impl = (async () => Response.json({ login: 'tom' })) as unknown as typeof fetch;
    await saveToken(db, randomBytes(32), `github_pat_${'A1b2C3d4E5'.repeat(6)}`, impl);
    saveRepo(db, 'acme/app', {});
    db.prepare("UPDATE github_repos SET cursor = '2026-10-05T10:00:00Z'").run();
    db.prepare("INSERT INTO github_skipped (repo, number, updated_at) VALUES ('acme/app', 1, '2026-10-01T00:00:00Z')").run();
    saveRepo(db, 'acme/app', { project: 'Allowed' });
    expect(db.prepare("SELECT cursor, generation FROM github_repos WHERE repo = 'acme/app'").get()).toEqual({ cursor: null, generation: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM github_skipped').get()).toEqual({ n: 0 });
    db.prepare("INSERT INTO github_skipped (repo, number, updated_at) VALUES ('acme/app', 1, '2026-10-01T00:00:00Z')").run();
    removeRepo(db, 'acme/app');
    expect(db.prepare('SELECT COUNT(*) AS n FROM github_skipped').get()).toEqual({ n: 0 });
  });
});
