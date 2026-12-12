import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dropUnusedArtifact, purgeDeletedArtifacts, storeArtifact } from '../src/artifacts.js';
import { getRecord, ingestSourceItem, ownerEditRecord } from '../src/records.js';
import { searchRecords } from '../src/search/search.js';
import { makeDeps } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe('QC113', () => {
  it('an identical source resend after an owner edit leaves every revision time as it was', () => {
    const { db } = makeDeps();
    const id = ingestSourceItem(db, { source: 'codex', sourceRef: 'r', type: 'conversation', title: 'Launch', bodyMd: 'Launch plan.', sourceCreatedAt: ago(25), sourceModifiedAt: ago(25) }).recordId;
    ownerEditRecord(db, id, { bodyMd: 'Launch plan, my words.' });
    ingestSourceItem(db, { source: 'codex', sourceRef: 'r', type: 'conversation', title: 'Launch', bodyMd: 'Launch plan.', sourceCreatedAt: ago(25), sourceModifiedAt: ago(5) });
    const first = db.prepare("SELECT source_modified_at FROM revisions WHERE record_id = ? AND seq = 1").get(id) as { source_modified_at: string };
    expect(Date.parse(first.source_modified_at)).toBeLessThan(Date.now() - 20 * 86_400_000);
    expect(searchRecords(db, { q: 'launch', asOf: ago(15).slice(0, 10) }).total).toBe(1);
    // Older uploads are still refused by the newest reported time.
    const older = ingestSourceItem(db, { source: 'codex', sourceRef: 'r', type: 'conversation', title: 'Launch', bodyMd: 'Different.', sourceModifiedAt: ago(10) }) as { stale?: boolean };
    expect(older.stale).toBe(true);
    expect(getRecord(db, id)!.body_md).toBe('Launch plan, my words.');
  });

  it('an original whose transaction rolled back is queued and removed', () => {
    const { db, config } = makeDeps();
    config.artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-qc113-'));
    dirs.push(config.artifactsDir);
    let storage = '';
    let sha = '';
    expect(() =>
      db.transaction(() => {
        const a = storeArtifact(db, config.artifactsDir, Buffer.from('orphan bytes'), { mime: 'text/plain' });
        storage = a.storage;
        sha = a.sha256;
        throw new Error('record failed');
      })(),
    ).toThrow(/record failed/);
    expect(fs.existsSync(path.join(config.artifactsDir, storage))).toBe(true);
    dropUnusedArtifact(db, sha);
    purgeDeletedArtifacts(db, config.artifactsDir);
    expect(fs.existsSync(path.join(config.artifactsDir, storage))).toBe(false);
  });
});